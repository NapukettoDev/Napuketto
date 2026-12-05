/**
 * 文件收发域动作
 *
 * - download_file：按媒体出站策略下载到 cacheDir 的独立缓存文件，返回 { file }。
 * - upload_group_file：确认群目录中的文件后返回文件 ID。
 * - upload_private_file：发出闪传分享卡片并返回文件集 ID。
 *
 * 输入只接受本地路径与 `file://` URI：远程 `http(s)://` / `base64://` 需要下载缓存与媒体
 * 依赖，当前未接（明确报错，不静默失败）。
 */

import { basename } from "node:path";
import { kernelError } from "@napuketto/kernel";
import { inferExtension } from "@napuketto/media";
import { z } from "zod";
import { downloadProtocolMedia } from "../../../internal/domain/media.js";
import { resolveLocalMedia } from "../../../internal/infra/local-media.js";
import { cacheMediaFile } from "../../../internal/infra/media-cache.js";
import type { OneBotApi } from "../../api/onebot-api.js";
import { defineOb11Action, type Ob11Action, resolveTargetPeer } from "../base-action.js";

const downloadFileSchema = z.object({
    url: z.string(),
    thread_count: z.number().optional(),
    headers: z.record(z.string(), z.string()).optional(),
});

const uploadGroupFileSchema = z.object({
    group_id: z.number(),
    file: z.string().min(1),
    name: z.string().optional(),
    folder: z.string().optional(),
});

const uploadPrivateFileSchema = z.object({
    user_id: z.number(),
    file: z.string().min(1),
    name: z.string().optional(),
});

/** 上传动作返回由投递通道确认的文件标识。 */
interface UploadFileResult {
    file_id: string;
}

/** 文件收发域动作工厂（download_file / upload_group_file / upload_private_file）。 */
export function createSystemFileActions(api: OneBotApi): Ob11Action[] {
    return [
        defineOb11Action({
            name: "download_file",
            schema: downloadFileSchema,
            handle: async (payload) => {
                const { cacheDir } = api;
                if (cacheDir === undefined || cacheDir === "") {
                    throw kernelError(
                        "download_file 未配置缓存目录（装配方未注入）",
                        "INVALID_STATE",
                    );
                }
                const filePath = await cacheMediaFile(
                    cacheDir,
                    inferExtension(null, payload.url),
                    async (path) => {
                        await downloadProtocolMedia(payload.url, path, {
                            outboundPolicy: api.getMediaOutboundPolicy?.(),
                            headers: payload.headers,
                        });
                    },
                    "reference",
                );
                return { file: filePath };
            },
        }),
        defineOb11Action({
            name: "upload_group_file",
            schema: uploadGroupFileSchema,
            handle: async (payload): Promise<UploadFileResult> => {
                const path = await resolveLocalMedia(payload.file, api.getLocalMediaRoots?.());
                const fileId = await api.richMediaApi.uploadGroupFile(
                    String(payload.group_id),
                    path,
                    payload.name ?? basename(path),
                    payload.folder,
                );
                return { file_id: fileId };
            },
        }),
        defineOb11Action({
            name: "upload_private_file",
            schema: uploadPrivateFileSchema,
            handle: async (payload): Promise<UploadFileResult> => {
                const path = await resolveLocalMedia(payload.file, api.getLocalMediaRoots?.());
                const peer = await resolveTargetPeer(
                    { user_id: payload.user_id },
                    api,
                    "upload_private_file 需要 user_id",
                );
                const uploaded = await api.flashTransferApi.sendFile(peer, [path], {
                    name: payload.name ?? basename(path),
                });
                return { file_id: uploaded.fileSetId };
            },
        }),
    ];
}
