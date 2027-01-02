/** 图片和语音只能经当前账号的消息元素定位，再导出受控快照。 */
import { stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import {
    errorMessage,
    kernelError,
    type Peer,
    type PicElement,
    type RawElement,
    receivedImageUrl,
} from "@napuketto/kernel";
import { AUDIO_FORMATS, type AudioFormat, detectFileType, transcodeAudio } from "@napuketto/media";
import { z } from "zod";
import { cacheProtocolDownload } from "../../../internal/domain/media.js";
import { exportQqMedia } from "../../../internal/infra/local-media.js";
import { cacheMediaFile, MEDIA_TEMP_ROOT } from "../../../internal/infra/media-cache.js";
import type { OneBotApi } from "../../api/onebot-api.js";
import { type MediaKind, mediaKey, mediaKeys } from "../../helper/media-index.js";
import { resolveMsgIdAndPeer } from "../../helper/message-unique.js";
import { defineOb11Action, type Ob11Action } from "../base-action.js";

const getMediaSchema = z.object({
    file: z.string().min(1).optional(),
    message_id: z.union([z.number(), z.string()]).optional(),
});

const getRecordSchema = getMediaSchema.extend({
    out_format: z.string().toLowerCase().pipe(z.enum(AUDIO_FORMATS)).optional(),
});

type GetMediaPayload = z.infer<typeof getMediaSchema>;

const fetchPttTextSchema = z.object({
    message_id: z.union([z.number(), z.string()]),
});

export interface MediaInfoResult {
    file?: string;
    url?: string;
    file_size?: string;
    file_name?: string;
    base64?: string;
}

interface LocatedMedia {
    msgId: string;
    peer: Peer;
    element: RawElement;
    firstOfKind: boolean;
}

async function locateMedia(
    payload: GetMediaPayload,
    kind: MediaKind,
    api: OneBotApi,
): Promise<LocatedMedia> {
    const { file, message_id } = payload;
    if (file === undefined && message_id === undefined) {
        throw kernelError("需要 message_id 或 file", "INVALID_PARAM");
    }

    const match =
        message_id === undefined && file !== undefined
            ? api.messageUnique.mediaIndex.find(kind, file)
            : undefined;
    const legacyId = message_id ?? (file !== undefined && /^\d+$/.test(file) ? file : undefined);
    const message =
        match ??
        (legacyId === undefined ? undefined : resolveMsgIdAndPeer(legacyId, api.messageUnique));
    if (message === undefined) throw kernelError("找不到文件对应的媒体消息", "NOT_FOUND");

    const { msgId, peer } = message;
    const [msg] = await api.msgApi.fetchMsgsByMsgId(peer, [msgId]);
    const elements = msg?.elements.filter((item) =>
        kind === "image" ? item.picElement != null : item.pttElement != null,
    );
    const element = elements?.find((item) => {
        if (match === undefined || file === undefined) return true;
        if (match.elementId !== undefined) return item.elementId === match.elementId;
        return mediaKeys(kind, item).includes(mediaKey(file));
    });
    if (element === undefined) throw kernelError("消息中未找到对应媒体", "NOT_FOUND");
    return { msgId, peer, element, firstOfKind: element === elements?.[0] };
}

interface ImageDownload {
    signal: AbortSignal;
    result: Promise<string>;
}

async function downloadImage(
    url: string,
    api: OneBotApi,
    signal: AbortSignal,
    downloads: Map<string, ImageDownload>,
): Promise<string> {
    const outboundPolicy = api.getMediaOutboundPolicy?.() ?? "public-only";
    const key = JSON.stringify([outboundPolicy, url]);
    const existing = downloads.get(key);
    if (existing?.signal === signal) return await existing.result;
    const result = api.mediaCache.publishSharedReference(() =>
        cacheProtocolDownload(
            api.cacheDir ?? MEDIA_TEMP_ROOT,
            url,
            {
                outboundPolicy,
                signal,
                validate: async (path) => {
                    const type = await detectFileType(path, { signal });
                    if (!type.mime.startsWith("image/")) {
                        throw kernelError("下载内容不是图片", "NOT_FOUND");
                    }
                },
            },
            "reference",
        ),
    );
    const download = { signal, result };
    downloads.set(key, download);
    try {
        return await result;
    } finally {
        if (downloads.get(key) === download) downloads.delete(key);
    }
}

function imageMetaResult(pic: PicElement, url: string | undefined): MediaInfoResult {
    return {
        ...(pic.fileSize != null ? { file_size: pic.fileSize } : {}),
        ...(pic.fileName != null ? { file_name: pic.fileName } : {}),
        ...(url === undefined ? {} : { url }),
    };
}

async function exportLocalImage(
    pic: PicElement,
    api: OneBotApi,
    signal: AbortSignal,
    validateImage: boolean,
): Promise<string | undefined> {
    for (const source of [pic.sourcePath, pic.picPath]) {
        if (!source) continue;
        const local = await exportQqMedia(source, api.mediaBaseDir, api.cacheDir);
        assertImageQueryActive(signal);
        if (local === undefined) continue;
        if (validateImage) {
            let mime: string;
            try {
                mime = (await detectFileType(local, { signal })).mime;
            } catch {
                assertImageQueryActive(signal);
                throw kernelError("下载内容不是图片", "NOT_FOUND");
            }
            assertImageQueryActive(signal);
            if (!mime.startsWith("image/")) {
                throw kernelError("下载内容不是图片", "NOT_FOUND");
            }
        }
        return local;
    }
    return undefined;
}

async function downloadNativeImageFallback(
    msgId: string,
    elementId: string,
    peer: Peer,
    api: OneBotApi,
    signal: AbortSignal,
): Promise<MediaInfoResult> {
    if (elementId === "" || typeof api.msgApi.downloadImage !== "function") {
        throw kernelError("图片不可用，原生未提供可用文件或链接", "NOT_FOUND");
    }
    let downloaded: PicElement;
    try {
        downloaded = await api.msgApi.downloadImage(msgId, elementId, peer, { signal });
    } catch (err) {
        assertImageQueryActive(signal);
        api.logger?.warn({ msgId, error: errorMessage(err) }, "ob11: 入站图片原生下载失败");
        throw kernelError("图片不可用，原生未提供可用文件或链接", "NOT_FOUND");
    }
    assertImageQueryActive(signal);
    const local = await exportLocalImage(downloaded, api, signal, true);
    if (local === undefined) {
        throw kernelError("图片不可用，原生未提供可用文件或链接", "NOT_FOUND");
    }
    return { ...imageMetaResult(downloaded, receivedImageUrl(downloaded)), file: local };
}

async function getImage(
    payload: GetMediaPayload,
    api: OneBotApi,
    downloads: Map<string, ImageDownload>,
): Promise<MediaInfoResult> {
    const signal = api.mediaCache.downloadSignal;
    const { msgId, peer, element } = await locateMedia(payload, "image", api);
    const pic = element.picElement;
    if (pic == null) throw kernelError("消息不包含图片", "NOT_FOUND");

    const url = receivedImageUrl(pic);
    const result = imageMetaResult(pic, url);
    assertImageQueryActive(signal);
    const local = await exportLocalImage(pic, api, signal, false);
    if (local !== undefined) return { ...result, file: local };
    if (url === undefined) {
        return await downloadNativeImageFallback(msgId, element.elementId ?? "", peer, api, signal);
    }
    try {
        const file = await downloadImage(url, api, signal, downloads);
        assertImageQueryActive(signal);
        return { ...result, file };
    } catch {
        assertImageQueryActive(signal);
        // 下载链的网络错误可能包含授权 URL，动作和日志只返回固定提示。
        api.logger?.warn("ob11: 入站图片下载失败");
        throw kernelError("图片下载失败，链接可能已失效", "NOT_FOUND");
    }
}

function assertImageQueryActive(signal: AbortSignal): void {
    if (signal.aborted) throw kernelError("图片查询已取消", "INVALID_STATE");
}

async function downloadPttFallback(
    msgId: string,
    peer: Peer,
    api: OneBotApi,
): Promise<MediaInfoResult | undefined> {
    try {
        const downloaded = await api.msgApi.downloadPtt(msgId, peer);
        const info = await recordInfo(downloaded, api);
        return info.file === undefined ? undefined : info;
    } catch (err) {
        api.logger?.warn(
            { msgId, error: errorMessage(err) },
            "ob11: 语音原生下载失败，get_record 回退元数据",
        );
        return undefined;
    }
}

interface RecordSource {
    filePath?: string | null;
    fileSize?: string | null;
    fileName?: string | null;
}

async function recordInfo(ptt: RecordSource, api: OneBotApi): Promise<MediaInfoResult> {
    const local =
        ptt.filePath && (await exportQqMedia(ptt.filePath, api.mediaBaseDir, api.cacheDir));
    return {
        ...(ptt.fileSize != null ? { file_size: ptt.fileSize } : {}),
        ...(ptt.fileName != null ? { file_name: ptt.fileName } : {}),
        ...(local ? { file: local } : {}),
    };
}

async function formatRecord(
    info: MediaInfoResult,
    format: AudioFormat,
    api: OneBotApi,
): Promise<MediaInfoResult> {
    const source = info.file;
    if (source === undefined) throw kernelError("语音文件不可用", "NOT_FOUND");
    if (extname(source).toLowerCase() === `.${format}`) return info;
    let output: string;
    try {
        output = await cacheMediaFile(
            api.cacheDir || MEDIA_TEMP_ROOT,
            `.${format}`,
            (path) => transcodeAudio(source, path, format),
            "reference",
        );
    } catch (err) {
        throw kernelError(`语音转码失败: ${errorMessage(err)}`, "SEND_FAILED", { cause: err });
    }
    return {
        file: output,
        file_name: basename(output),
        file_size: String((await stat(output)).size),
    };
}

export function createMediaActions(api: OneBotApi): Ob11Action[] {
    const downloads = new Map<string, ImageDownload>();
    return [
        defineOb11Action({
            name: "get_image",
            schema: getMediaSchema,
            handle: (payload) => getImage(payload, api, downloads),
        }),
        defineOb11Action({
            name: "get_record",
            schema: getRecordSchema,
            handle: async (payload): Promise<MediaInfoResult> => {
                const { msgId, peer, element, firstOfKind } = await locateMedia(
                    payload,
                    "record",
                    api,
                );
                const ptt = element.pttElement;
                if (ptt == null) throw kernelError("消息不包含语音", "NOT_FOUND");

                let info = await recordInfo(ptt, api);
                // 原生下载以消息为单位。含多段语音时保留所选元素，避免下载并返回另一段。
                if (info.file === undefined && firstOfKind) {
                    info = (await downloadPttFallback(msgId, peer, api)) ?? info;
                }
                return payload.out_format === undefined
                    ? info
                    : await formatRecord(info, payload.out_format, api);
            },
        }),
        defineOb11Action({
            name: "fetch_ptt_text",
            schema: fetchPttTextSchema,
            handle: async (payload) => {
                const { msgId, peer } = resolveMsgIdAndPeer(payload.message_id, api.messageUnique);
                const text = await api.msgApi.fetchPttText(msgId, peer);
                return { text };
            },
        }),
    ];
}
