/**
 * 语音发送时长探测：零依赖扫描 SILK v3 帧头（kernel 不依赖 `@napuketto/media`）。
 * 优先使用 canonical `durationMs`，缺失时按 SILK v3 每包 20ms 精确统计，避免高码率
 * 音频（如 48 kbps）用旧 3 KB/s 字节估算导致 QQ 语音条时长虚高、播放进度加速。
 */
import { type FileHandle, open } from "node:fs/promises";

const SILK_HEADER = Buffer.from("#!SILK_V3", "ascii");
const TENCENT_PREFIX = 0x02;
const SILK_FRAME_MS = 20;
const SILK_TERMINATOR = 0xffff;
const SILK_MAX_FRAME_BYTES = 0x7fff;
const MAX_SCAN_BYTES = 32 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

interface SilkScanState {
    /** 尚未跳过的当前帧负载字节数。 */
    remaining: number;
    /** 已扫描出的完整帧数（每帧 20ms）。 */
    frames: number;
    /** 是否已遇到标准 SILK 结束符 0xFFFF。 */
    ended: boolean;
    /** 跨块读取 2 字节小端长度字段时的低字节缓存。 */
    lengthLow: number | undefined;
}

/** 校验 SILK v3 文件头（标准 `#!SILK_V3` 或腾讯 `\x02#!SILK_V3`），返回头长或 0。 */
function matchSilkHeader(prefix: Uint8Array): number {
    const offset = prefix[0] === TENCENT_PREFIX ? 1 : 0;
    if (prefix.length < offset + SILK_HEADER.length) {
        return 0;
    }
    for (let i = 0; i < SILK_HEADER.length; i++) {
        if (prefix[offset + i] !== SILK_HEADER[i]) {
            return 0;
        }
    }
    return offset + SILK_HEADER.length;
}

/** 推进 SILK 帧扫描状态；遇到非法帧长度或结束符后冗余数据时返回 false。 */
function consumeSilkChunk(state: SilkScanState, chunk: Uint8Array, startOffset: number): boolean {
    let offset = startOffset;
    while (offset < chunk.length) {
        if (state.ended) {
            return false;
        }
        if (state.remaining > 0) {
            const skipped = Math.min(state.remaining, chunk.length - offset);
            state.remaining -= skipped;
            offset += skipped;
            continue;
        }
        const byte = chunk[offset++];
        if (byte === undefined) {
            return false;
        }
        if (state.lengthLow === undefined) {
            state.lengthLow = byte;
            continue;
        }
        const frameLen = state.lengthLow + byte * 256;
        state.lengthLow = undefined;
        if (frameLen === SILK_TERMINATOR) {
            state.ended = true;
            continue;
        }
        if (frameLen > SILK_MAX_FRAME_BYTES) {
            return false;
        }
        state.remaining = frameLen;
        state.frames += 1;
    }
    return true;
}

/** 结束扫描并校验状态完整性，返回总时长（毫秒）或 `undefined`。 */
function finishSilkScan(state: SilkScanState): number | undefined {
    if (state.remaining !== 0 || state.lengthLow !== undefined || state.frames === 0) {
        return undefined;
    }
    return state.frames * SILK_FRAME_MS;
}

/**
 * 同步解析内存分块中的 SILK v3 时长（毫秒）。
 * 非 SILK 格式、帧截断或超出 32 MiB 扫描上限时返回 `undefined`。
 */
export function parseSilkDurationMs(chunks: Iterable<Uint8Array>): number | undefined {
    const headerBuf = new Uint8Array(SILK_HEADER.length + 1);
    let headerFilled = 0;
    let headerLength = 0;
    let totalBytes = 0;
    const state: SilkScanState = {
        remaining: 0,
        frames: 0,
        ended: false,
        lengthLow: undefined,
    };

    for (const chunk of chunks) {
        if (chunk.length === 0) {
            continue;
        }
        totalBytes += chunk.length;
        if (totalBytes > MAX_SCAN_BYTES) {
            return undefined;
        }
        let offset = 0;
        if (headerLength === 0) {
            const take = Math.min(headerBuf.length - headerFilled, chunk.length);
            headerBuf.set(chunk.subarray(0, take), headerFilled);
            headerFilled += take;
            offset = take;
            const need =
                headerBuf[0] === TENCENT_PREFIX ? SILK_HEADER.length + 1 : SILK_HEADER.length;
            if (headerFilled < need) {
                continue;
            }
            headerLength = matchSilkHeader(headerBuf.subarray(0, headerFilled));
            if (headerLength === 0) {
                return undefined;
            }
            // 标准 9 字节头时若多拷了第 10 字节进 headerBuf，需先回补进帧扫描。
            if (headerFilled > headerLength) {
                if (!consumeSilkChunk(state, headerBuf.subarray(headerLength, headerFilled), 0)) {
                    return undefined;
                }
            }
        }
        if (offset < chunk.length && !consumeSilkChunk(state, chunk, offset)) {
            return undefined;
        }
    }

    if (headerLength === 0) {
        return undefined;
    }
    return finishSilkScan(state);
}

/**
 * 零依赖探测本地 SILK v3 文件精确时长（毫秒）。
 * 探测失败或非合法 SILK 时静默返回 `undefined`，由调用方回退字节估算，不阻断语音发送。
 */
export async function probeSilkDurationMs(filePath: string): Promise<number | undefined> {
    let handle: FileHandle | undefined;
    try {
        handle = await open(filePath, "r");
        const info = await handle.stat();
        if (!info.isFile() || info.size < SILK_HEADER.length || info.size > MAX_SCAN_BYTES) {
            return undefined;
        }

        const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, info.size));
        const { bytesRead: headRead } = await handle.read(chunk, 0, chunk.length, 0);
        if (headRead < SILK_HEADER.length) {
            return undefined;
        }
        const headerLength = matchSilkHeader(chunk.subarray(0, headRead));
        if (headerLength === 0) {
            return undefined;
        }

        const state: SilkScanState = {
            remaining: 0,
            frames: 0,
            ended: false,
            lengthLow: undefined,
        };
        if (!consumeSilkChunk(state, chunk.subarray(0, headRead), headerLength)) {
            return undefined;
        }

        let position = headRead;
        while (position < info.size) {
            const toRead = Math.min(chunk.length, info.size - position);
            const { bytesRead } = await handle.read(chunk, 0, toRead, position);
            if (bytesRead === 0) {
                return undefined;
            }
            position += bytesRead;
            if (!consumeSilkChunk(state, chunk.subarray(0, bytesRead), 0)) {
                return undefined;
            }
        }
        return finishSilkScan(state);
    } catch {
        // fail-soft：时长探测失败不阻断语音发送，由调用方回退估算。
        return undefined;
    } finally {
        await handle?.close();
    }
}
