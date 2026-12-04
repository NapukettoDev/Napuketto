import { constants, type Stats } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { setTimeout } from "node:timers/promises";
import { getErrorCode, kernelError } from "@napuketto/kernel";

const BLOCK_SIZE = 64 * 1024;
const FOLLOW_INTERVAL_MS = 250;
const LF = 10;

/** 单行长度上限（64 KiB）：与 runtime/process/lines.ts 对齐，防止无换行超大日志耗尽内存。 */
export const MAX_LOG_LINE_LENGTH = 64 * 1024;
const TRUNCATED_SUFFIX = "…[truncated]";

type MatchLine = (line: string) => boolean;
type WriteLine = (line: string) => Promise<void>;

export interface LogTailOptions {
    limit: number;
    follow: boolean;
    signal: AbortSignal;
    matches: MatchLine;
    write: WriteLine;
    maxLineLength?: number;
}

async function openLog(path: string): Promise<FileHandle | undefined> {
    try {
        return await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    } catch (err) {
        if (getErrorCode(err) === "ENOENT") {
            return;
        }
        throw err;
    }
}

async function logStat(file: FileHandle, path: string): Promise<Stats> {
    const info = await file.stat();
    if (!info.isFile()) {
        throw kernelError(`日志路径必须指向普通文件：${path}`, "INVALID_PARAM");
    }
    return info;
}

interface ReverseLine {
    bytes: Buffer;
    start: number;
    complete: boolean;
    truncated: boolean;
}

/**
 * 反向扫描时的定长行头缓冲区：按从后往前的顺序追加前缀片段，始终只保留
 * 最靠近行首的 `maxBytes` 字节（超出部分从行尾丢弃），确保无换行大文件内存有界。
 */
class ReverseLineBuffer {
    #parts: Buffer[] = [];
    #bytes = 0;
    #truncated = false;
    readonly #maxBytes: number;

    constructor(maxBytes: number) {
        this.#maxBytes = maxBytes;
    }

    prepend(segment: Buffer): void {
        if (segment.length === 0) {
            return;
        }
        if (segment.length > this.#maxBytes) {
            this.#parts = [segment.subarray(0, this.#maxBytes)];
            this.#bytes = this.#maxBytes;
            this.#truncated = true;
            return;
        }
        this.#parts.push(segment);
        this.#bytes += segment.length;
        if (this.#bytes <= this.#maxBytes) {
            return;
        }
        this.#truncated = true;
        let overflow = this.#bytes - this.#maxBytes;
        let dropIndex = 0;
        while (overflow > 0 && dropIndex < this.#parts.length) {
            const tail = this.#parts[dropIndex];
            if (tail === undefined) {
                break;
            }
            if (tail.length <= overflow) {
                overflow -= tail.length;
                dropIndex += 1;
            } else {
                this.#parts[dropIndex] = tail.subarray(0, tail.length - overflow);
                overflow = 0;
            }
        }
        if (dropIndex > 0) {
            this.#parts.splice(0, dropIndex);
        }
        this.#bytes = this.#maxBytes;
    }

    flush(): { bytes: Buffer; truncated: boolean } {
        const bytes = Buffer.concat(this.#parts.reverse());
        const truncated = this.#truncated;
        this.#parts = [];
        this.#bytes = 0;
        this.#truncated = false;
        return { bytes, truncated };
    }
}

/** Work backwards on bytes so newline detection and UTF-8 characters survive block boundaries. */
async function* reverseLines(
    file: FileHandle,
    size: number,
    signal: AbortSignal,
    maxLineBytes: number,
): AsyncGenerator<ReverseLine> {
    let head = size;
    let complete = false;
    const buffer = new ReverseLineBuffer(maxLineBytes);
    for (let offset = size; offset > 0 && !signal.aborted; ) {
        const length = Math.min(offset, BLOCK_SIZE);
        offset -= length;
        const block = Buffer.allocUnsafe(length);
        const { bytesRead } = await file.read(block, 0, length, offset);
        if (bytesRead !== length) {
            // A concurrent truncate invalidated this snapshot; follow will resample the file.
            return;
        }
        let end = length;
        while (end > 0) {
            const newline = block.lastIndexOf(LF, end - 1);
            buffer.prepend(block.subarray(newline + 1, end));
            if (newline === -1) {
                break;
            }
            const start = offset + newline + 1;
            const { bytes, truncated } = buffer.flush();
            if (complete || start < head) {
                yield { bytes, start, complete, truncated };
            }
            complete = true;
            head = start - 1;
            end = newline;
        }
    }
    if ((size > 0 || complete) && !signal.aborted) {
        const { bytes, truncated } = buffer.flush();
        yield { bytes, start: 0, complete, truncated };
    }
}

function decodeReverseLine(line: ReverseLine): string {
    const raw = line.truncated
        ? new StringDecoder("utf8").write(line.bytes)
        : line.bytes.toString("utf8");
    const text = raw.replace(/\r$/, "");
    return line.truncated ? `${text}${TRUNCATED_SUFFIX}` : text;
}

async function readHistory(file: FileHandle, size: number, opts: LogTailOptions): Promise<number> {
    let offset = size;
    const history: string[] = [];
    if (opts.limit === 0 && !opts.follow) {
        return offset;
    }
    const maxLineLength = opts.maxLineLength ?? MAX_LOG_LINE_LENGTH;
    for await (const line of reverseLines(file, size, opts.signal, maxLineLength)) {
        if (opts.follow && !line.complete) {
            offset = line.start;
        } else if (history.length < opts.limit) {
            const text = decodeReverseLine(line);
            if (opts.matches(text)) {
                history.push(text);
            }
        }
        if (history.length === opts.limit || opts.signal.aborted) {
            break;
        }
    }
    for (const line of history.reverse()) {
        if (opts.signal.aborted) {
            break;
        }
        await opts.write(line);
    }
    return offset;
}

class FollowLog {
    #decoder = new StringDecoder("utf8");
    #partial = "";
    #discarding = false;
    #info: Stats;
    #offset: number;
    readonly #maxLineLength: number;
    readonly #opts: LogTailOptions;

    constructor(info: Stats, offset: number, opts: LogTailOptions) {
        this.#info = info;
        this.#offset = offset;
        this.#opts = opts;
        this.#maxLineLength = opts.maxLineLength ?? MAX_LOG_LINE_LENGTH;
    }

    async read(file: FileHandle, info: Stats): Promise<void> {
        if (
            info.dev !== this.#info.dev ||
            info.ino !== this.#info.ino ||
            info.size < this.#offset
        ) {
            this.#offset = 0;
            this.#decoder = new StringDecoder("utf8");
            this.#partial = "";
            this.#discarding = false;
        }
        this.#info = info;
        const remaining = info.size - this.#offset;
        if (remaining === 0) {
            return;
        }
        const block = Buffer.allocUnsafe(Math.min(remaining, BLOCK_SIZE));
        while (this.#offset < info.size && !this.#opts.signal.aborted) {
            const length = Math.min(block.length, info.size - this.#offset);
            const { bytesRead } = await file.read(block, 0, length, this.#offset);
            if (bytesRead === 0) {
                break;
            }
            this.#offset += bytesRead;
            await this.#writeCompleteLines(this.#decoder.write(block.subarray(0, bytesRead)));
        }
    }

    async #writeCompleteLines(text: string): Promise<void> {
        let cursor = 0;
        while (cursor < text.length) {
            const newline = text.indexOf("\n", cursor);
            const end = newline === -1 ? text.length : newline;
            if (!this.#discarding) {
                const segment = text.slice(cursor, end);
                const remaining = this.#maxLineLength - this.#partial.length;
                if (segment.length <= remaining) {
                    this.#partial += segment;
                } else {
                    this.#partial += segment.slice(0, Math.max(remaining, 0));
                    this.#discarding = true;
                }
            }
            if (newline === -1) {
                return;
            }
            const raw = this.#partial.replace(/\r$/, "");
            const line = this.#discarding ? `${raw}${TRUNCATED_SUFFIX}` : raw;
            this.#partial = "";
            this.#discarding = false;
            if (this.#opts.signal.aborted) {
                return;
            }
            if (this.#opts.matches(line)) {
                await this.#opts.write(line);
            }
            cursor = newline + 1;
        }
    }
}

export async function tailLog(path: string, opts: LogTailOptions): Promise<boolean> {
    let follow: FollowLog;
    {
        await using file = await openLog(path);
        if (file === undefined) {
            return false;
        }
        const info = await logStat(file, path);
        const offset = await readHistory(file, info.size, opts);
        follow = new FollowLog(info, offset, opts);
    }
    while (opts.follow && !opts.signal.aborted) {
        await setTimeout(FOLLOW_INTERVAL_MS, undefined, { signal: opts.signal });
        await using file = await openLog(path);
        if (file !== undefined) {
            await follow.read(file, await logStat(file, path));
        }
    }
    return true;
}
