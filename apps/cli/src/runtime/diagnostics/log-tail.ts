import { constants, type Stats } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { setTimeout } from "node:timers/promises";
import { getErrorCode, kernelError } from "@napuketto/kernel";

const BLOCK_SIZE = 64 * 1024;
const FOLLOW_INTERVAL_MS = 250;
const LF = 10;

type MatchLine = (line: string) => boolean;
type WriteLine = (line: string) => Promise<void>;

export interface LogTailOptions {
    limit: number;
    follow: boolean;
    signal: AbortSignal;
    matches: MatchLine;
    write: WriteLine;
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
}

/** Work backwards on bytes so newline detection and UTF-8 characters survive block boundaries. */
async function* reverseLines(
    file: FileHandle,
    size: number,
    signal: AbortSignal,
): AsyncGenerator<ReverseLine> {
    let head = size;
    let complete = false;
    let parts: Buffer[] = [];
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
            parts.push(block.subarray(newline + 1, end));
            if (newline === -1) {
                break;
            }
            const start = offset + newline + 1;
            if (complete || start < head) {
                yield { bytes: Buffer.concat(parts.reverse()), start, complete };
            }
            parts = [];
            complete = true;
            head = start - 1;
            end = newline;
        }
    }
    if ((size > 0 || complete) && !signal.aborted) {
        yield { bytes: Buffer.concat(parts.reverse()), start: 0, complete };
    }
}

async function readHistory(file: FileHandle, size: number, opts: LogTailOptions): Promise<number> {
    let offset = size;
    const history: string[] = [];
    if (opts.limit === 0 && !opts.follow) {
        return offset;
    }
    for await (const line of reverseLines(file, size, opts.signal)) {
        if (opts.follow && !line.complete) {
            offset = line.start;
        } else if (history.length < opts.limit) {
            const text = line.bytes.toString("utf8").replace(/\r$/, "");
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
    #info: Stats;
    #offset: number;
    readonly #opts: LogTailOptions;

    constructor(info: Stats, offset: number, opts: LogTailOptions) {
        this.#info = info;
        this.#offset = offset;
        this.#opts = opts;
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
        const lines = text.split("\n");
        if (lines.length === 1) {
            this.#partial += text;
            return;
        }
        lines[0] = this.#partial + lines[0];
        this.#partial = lines.pop() ?? "";
        for (const raw of lines) {
            if (this.#opts.signal.aborted) {
                return;
            }
            const line = raw.replace(/\r$/, "");
            if (this.#opts.matches(line)) {
                await this.#opts.write(line);
            }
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
