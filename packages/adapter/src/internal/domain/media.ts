import { copyFile, open, rename, stat } from "node:fs/promises";
import { extname } from "node:path";
import type { CanonicalElement } from "@napuketto/kernel";
import { errorMessage, isKernelError, kernelError } from "@napuketto/kernel";
import {
    detectFileType,
    downloadPublicUrl,
    downloadUrl,
    encodePcmToSilk,
    getImageSize,
    getVideoInfo,
    MAX_AUDIO_INPUT_BYTES,
    type MediaOutboundPolicy,
    MediaSizeLimitError,
    type SilkEncodeOptions,
} from "@napuketto/media";
import type { AdapterLoggerLike } from "../infra/log.js";
import { cacheMediaFile, MEDIA_TEMP_ROOT } from "../infra/media-cache.js";

interface ProtocolDownloadOptions {
    signal?: AbortSignal | undefined;
    outboundPolicy?: MediaOutboundPolicy | undefined;
    headers?: Record<string, string> | undefined;
    maxBytes?: number | undefined;
    errorLabel?: string;
    onExtension?: (extension: string) => void;
}

const MEDIA_EXTENSION_RE = /^\.[a-zA-Z0-9]+$/;

/** 协议动作默认走公网下载，兼容模式由受信任的装配方显式启用。 */
export function mediaDownloader(policy: MediaOutboundPolicy | undefined): typeof downloadUrl {
    return policy === "compat" ? downloadUrl : downloadPublicUrl;
}

/** 转换有上传语义的下载失败，保留既有 SEND_FAILED 信封。 */
export async function downloadProtocolMedia(
    url: string,
    filePath: string,
    options: ProtocolDownloadOptions = {},
): Promise<void> {
    try {
        await mediaDownloader(options.outboundPolicy)(url, filePath, {
            signal: options.signal,
            headers: options.headers,
            maxBytes: options.maxBytes,
            ...(options.onExtension === undefined ? {} : { onExtension: options.onExtension }),
        });
    } catch (err) {
        if (options.maxBytes !== undefined && err instanceof MediaSizeLimitError) throw err;
        throw kernelError(
            `${options.errorLabel ?? "下载失败"}: ${errorMessage(err)}`,
            "SEND_FAILED",
            {
                cause: err,
            },
        );
    }
}

/** 缓存下载使用最终响应的媒体后缀，原文件和重命名均在同一条目内。 */
export async function cacheProtocolDownload(
    root: string,
    url: string,
    options: Omit<ProtocolDownloadOptions, "onExtension"> & {
        validate?: (path: string) => Promise<void>;
    },
    lifetime?: "temporary" | "reference",
): Promise<string> {
    return await cacheMediaFile(
        root,
        ".bin",
        async (path) => {
            let extension = ".bin";
            await downloadProtocolMedia(url, path, {
                ...options,
                onExtension: (value) => {
                    extension = value;
                },
            });
            await options.validate?.(path);
            options.signal?.throwIfAborted();
            if (extension === ".bin") return path;
            const output = `${path.slice(0, -4)}${extension}`;
            await rename(path, output);
            return output;
        },
        lifetime,
    );
}

/** 读文件头 8 字节（判断 silk 魔数）。 */
async function readFileHead(path: string): Promise<string> {
    const handle = await open(path, "r");
    try {
        const buf = Buffer.alloc(10);
        await handle.read(buf, 0, buf.length, 0);
        return buf.toString("utf8");
    } finally {
        await handle.close();
    }
}

/**
 * 语音转码：非 silk 输入（任意音频格式，经 @napuketto/media 归一化）转 silk。
 * 已是 silk（#!SILK_V3 头）原样返回；转码失败原样返回（由 kernel 发送时兜底），
 * 可选 logger 记录降级上下文。
 */
export async function ensureSilk(
    path: string,
    logger?: AdapterLoggerLike,
    budget?: Pick<SilkEncodeOptions, "maxOutputBytes" | "onPcmWritten">,
): Promise<string> {
    try {
        const info = await stat(path);
        if (!info.isFile() || info.size > MAX_AUDIO_INPUT_BYTES) {
            throw kernelError("语音复制输入必须是 32MiB 以内的普通文件", "INVALID_PARAM");
        }
        const header = await readFileHead(path);
        if (header.startsWith("#!SILK") || header.startsWith("\u0002#!SILK")) {
            return path;
        }
        if (budget !== undefined) {
            return await cacheMediaFile(MEDIA_TEMP_ROOT, ".silk", async (outputPath) => {
                return await encodePcmToSilk(path, 0, { ...budget, outputPath });
            });
        }
        const ext = extname(path);
        return await cacheMediaFile(
            MEDIA_TEMP_ROOT,
            MEDIA_EXTENSION_RE.test(ext) ? ext : ".bin",
            async (copy) => {
                await copyFile(path, copy);
                return await encodePcmToSilk(copy);
            },
        );
    } catch (err) {
        if (
            err instanceof MediaSizeLimitError ||
            (isKernelError(err) && (err.code === "INVALID_PARAM" || err.code === "INVALID_STATE"))
        ) {
            throw err;
        }
        logger?.warn({ path, error: errorMessage(err) }, "语音 silk 转码失败，原样透传");
        return path;
    }
}

/** 图片元素（带可选 size / mime）。 */
type ImageElement = Extract<CanonicalElement, { type: "image" }>;

/** 清洗 canonical MIME：IPC / 第三方可能传非字符串脏值，统一按缺失处理。 */
function imageMime(value: unknown): string | undefined {
    return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** 是否需要补图片尺寸/MIME（任一缺失）。 */
function needsImageMeta(el: CanonicalElement): el is ImageElement {
    return el.type === "image" && (el.size === undefined || imageMime(el.mime) === undefined);
}

/**
 * 图片元素补「像素尺寸 + MIME」（QQ PIC 发送契约的 picWidth / picHeight / picType）。
 *
 * 为什么必须补：kernel 的 `prepareImageElement` 会把 canonical `size` / `mime`
 * 写进 picElement；缺失时它只能退到零依赖文件头解析。协议层先用
 * `@napuketto/media`（image-size / file-type，覆盖格式更全）补齐，kernel 不必
 * 依赖媒体库（解耦红线）。单项探测失败只 warn 并保留原元素——发送链不能因为
 * 元数据失败而中断，kernel 仍有零依赖兜底。
 */
export async function prepareImageElements(
    elements: readonly CanonicalElement[],
    logger?: AdapterLoggerLike,
): Promise<CanonicalElement[]> {
    if (!elements.some(needsImageMeta)) {
        return [...elements];
    }
    const out: CanonicalElement[] = [];
    for (const el of elements) {
        if (!needsImageMeta(el)) {
            out.push(el);
            continue;
        }
        try {
            const size = el.size ?? (await getImageSize(el.path));
            const mime = imageMime(el.mime) ?? (await detectFileType(el.path)).mime;
            out.push({ ...el, size, mime });
        } catch (err) {
            logger?.warn(
                { path: el.path, error: errorMessage(err) },
                "图片元数据探测失败，交由 kernel 零依赖兜底",
            );
            out.push(el);
        }
    }
    return out;
}

type VideoElement = Extract<CanonicalElement, { type: "video" }>;

/** 原生视频上传缺首帧时可能只返回 sendStatus=0。 */
export async function prepareVideoThumbnail(
    el: VideoElement,
    writeThumbnail: (input: string) => Promise<string>,
): Promise<VideoElement> {
    const info = await getVideoInfo(el.path);
    return {
        ...el,
        thumbPath: await writeThumbnail(el.path),
        width: el.width ?? info.width,
        height: el.height ?? info.height,
        durationSec: el.durationSec ?? Math.max(1, Math.round(info.durationMs / 1000)),
    };
}
