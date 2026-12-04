/**
 * `base64://` 媒体载荷落盘：各协议共用的校验、分块解码与魔数识别。
 *
 * 载荷来自调用方而非文件系统，因此不经本地媒体授权根；输出写入动作级受控缓存条目，
 * 由所在动作的缓存作用域在结束时回收。
 */
import { open, rename } from "node:fs/promises";
import { kernelError } from "@napuketto/kernel";
import { detectFileType } from "@napuketto/media";
import { cacheMediaFile } from "../infra/media-cache.js";

const BASE64_SCHEME = "base64://";
const MAX_DATA_BYTES = 30 * 1024 * 1024;
const MAX_BASE64_CHARS = Math.ceil(MAX_DATA_BYTES / 3) * 4;
const BASE64_CHUNK_CHARS = 64 * 1024;
const INVALID_BASE64_CHAR = /[^a-zA-Z0-9+/_-]/;
const DETECTED_EXTENSION_RE = /^[a-zA-Z0-9]+$/;

export interface Base64MediaOptions {
    /** 写盘前以精确解码字节数扣减调用方预算；抛错则不创建缓存条目。 */
    reserve?: ((bytes: number) => void) | undefined;
    signal?: AbortSignal | undefined;
}

export function isBase64MediaUri(uri: string): boolean {
    return uri.startsWith(BASE64_SCHEME);
}

/** 由编码长度推出解码字节数；长度、填充或上限不合法时在分配缓存前拒绝。 */
function measure(uri: string): { end: number; bytes: number } {
    const length = uri.length - BASE64_SCHEME.length;
    if (length > MAX_BASE64_CHARS) throw kernelError("base64:// 编码载荷超出限制", "INVALID_PARAM");
    const padding = uri.endsWith("==") ? 2 : uri.endsWith("=") ? 1 : 0;
    const chars = length - padding;
    const tail = chars % 4;
    if (chars < 2 || tail === 1 || (padding !== 0 && tail + padding !== 4)) {
        throw kernelError("base64:// 载荷长度或填充无效", "INVALID_PARAM");
    }
    const bytes = Math.floor((chars * 3) / 4);
    if (bytes > MAX_DATA_BYTES) throw kernelError("base64:// 解码媒体超出限制", "INVALID_PARAM");
    return { end: BASE64_SCHEME.length + chars, bytes };
}

/** 解码写入 `cacheDir` 下的受控条目，识别出类型时改用对应扩展名，否则保留 `.bin`。 */
export async function writeBase64Media(
    uri: string,
    cacheDir: string,
    options: Base64MediaOptions = {},
): Promise<string> {
    const { signal } = options;
    signal?.throwIfAborted();
    const { end, bytes } = measure(uri);
    options.reserve?.(bytes);
    return await cacheMediaFile(cacheDir, ".bin", async (raw) => {
        await writeChunks(raw, uri, end, bytes, signal);
        const type = await detectFileType(raw, { signal }).catch(() => undefined);
        signal?.throwIfAborted();
        // 识别失败保留 .bin，由 QQ 端按内容嗅探。
        if (type === undefined || !DETECTED_EXTENSION_RE.test(type.ext)) return raw;
        const final = `${raw.slice(0, -4)}.${type.ext}`;
        if (final !== raw) await rename(raw, final);
        return final;
    });
}

async function writeChunks(
    path: string,
    uri: string,
    end: number,
    expectedBytes: number,
    signal?: AbortSignal,
): Promise<void> {
    signal?.throwIfAborted();
    const handle = await open(path, "wx", 0o600);
    try {
        let written = 0;
        for (let offset = BASE64_SCHEME.length; offset < end; offset += BASE64_CHUNK_CHARS) {
            signal?.throwIfAborted();
            const chunk = uri.slice(offset, Math.min(offset + BASE64_CHUNK_CHARS, end));
            if (INVALID_BASE64_CHAR.test(chunk))
                throw kernelError("base64:// 载荷包含无效字符", "INVALID_PARAM");
            const bytes = Buffer.from(chunk, "base64");
            written += bytes.byteLength;
            if (written > MAX_DATA_BYTES)
                throw kernelError("base64:// 解码媒体超出限制", "INVALID_PARAM");
            await handle.writeFile(bytes);
        }
        if (written !== expectedBytes) throw kernelError("base64:// 解码长度无效", "INVALID_PARAM");
    } finally {
        await handle.close();
    }
}
