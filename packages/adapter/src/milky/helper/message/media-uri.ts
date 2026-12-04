/**
 * 发送媒体 URI 解析（Milky OutgoingSegment uri → 本地路径）
 *
 * 规范支持 file:// / http(s):// / base64:// 三种（image/record/video 共用）：
 *  - file:// 和裸路径 → 核验授权后复制进动作缓存
 *  - base64:// → 经共享原语解码落盘 cacheDir/milky/
 *  - http(s):// → 按媒体出站策略下载落盘 cacheDir/milky/
 * 未配置 mediaDir 时远程 URI 报错（不发静默空消息）。
 */

import { kernelError } from "@napuketto/kernel";
import { inferExtension, type MediaOutboundPolicy } from "@napuketto/media";
import { isBase64MediaUri, writeBase64Media } from "../../../internal/domain/base64-media.js";
import { mediaDownloader } from "../../../internal/domain/media.js";
import type { MessageMediaBudget } from "../../../internal/domain/message-media-budget.js";
import { resolveLocalMedia } from "../../../internal/infra/local-media.js";
import { cacheMediaFile } from "../../../internal/infra/media-cache.js";

const HTTP_URL_RE = /^https?:\/\//i;

/** 解析远程媒体 URI 为本地绝对路径（base64:// / http(s)://；file:// 走同步面）。 */
export async function resolveMediaUri(
    uri: string,
    mediaDir: string | undefined,
    outboundPolicy?: MediaOutboundPolicy,
    signal?: AbortSignal,
    budget?: MessageMediaBudget,
): Promise<string> {
    if (mediaDir === undefined || mediaDir === "") {
        throw kernelError(
            "远程媒体发送需要配置 [accounts.milky] cacheDir（下载缓存目录）",
            "INVALID_PARAM",
        );
    }
    if (isBase64MediaUri(uri)) {
        return await writeBase64Media(uri, mediaDir, {
            signal,
            reserve: budget === undefined ? undefined : (bytes) => budget.addBytes(bytes),
        });
    }
    const path = await cacheMediaFile(mediaDir, inferExtension(null, uri), async (dest) => {
        await mediaDownloader(outboundPolicy)(uri, dest, { maxBytes: budget?.downloadMaxBytes });
    });
    return budget === undefined ? path : await budget.addFile(path);
}

/** 发送段与上传类动作共用相同的 URI 授权与下载规则。 */
export async function resolveUriToPath(
    uri: string,
    mediaDir: string | undefined,
    outboundPolicy?: MediaOutboundPolicy,
    localMediaRoots?: readonly string[],
    budget?: MessageMediaBudget,
): Promise<string> {
    if (HTTP_URL_RE.test(uri) || isBase64MediaUri(uri)) {
        return await resolveMediaUri(uri, mediaDir, outboundPolicy, undefined, budget);
    }
    return budget === undefined
        ? await resolveLocalMedia(uri, localMediaRoots)
        : await budget.resolveLocal(uri, localMediaRoots);
}
