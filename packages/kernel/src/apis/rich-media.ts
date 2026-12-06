/**
 * RichMediaApi：富媒体语义化 API（ADR-009 统一错误语义）。
 * 覆盖 translate_en2zh 与群文件读写（列表 / 空间 / 建夹 / 删除 / 重命名 / 移动 / 转存）。
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { NTEventChannel } from "../infra/event-channel.js";
import { errorMessage, isKernelError, kernelError, raceWithTimeout } from "../infra/index.js";
import { hasStringProp, isRecord, requireKernelService } from "../infra/type-guards.js";
import { MsgBridge, type RichMediaEventChannel } from "../native/bridge/msg-bridge.js";
import type {
    GetFileListParam,
    GroupFileItemInfo,
    GroupFolderInfo,
    MsgListener,
    NodeIKernelRichMediaService,
    NodeIQQNTWrapperSession,
    SendMessageElement,
} from "../types/index.js";
import { ChatType, ElementType } from "../types/index.js";
import type {
    GroupFileUpdate,
    RichMediaUploadUpdate,
} from "../types/services/richmedia-service.js";
import { sanitizeMediaFileName } from "./msg/media-prep.js";
import { assertRegularFile } from "./regular-file.js";
import { checkLooseResult, unwrap, unwrapResult } from "./result.js";

/** 群文件业务类型（deleteGroupFile/moveGroupFile/renameGroupFile 用，说明书参考）。 */
const GROUP_FILE_BIZ_TYPE = 102;
/** 排序方式（按时间）。 */
const SORT_TYPE_TIME = 1;
/** 排序方向（倒序）。 */
const SORT_ORDER_DESC = 2;
/** 起始下标（根目录）。 */
const START_INDEX_ROOT = 0;
/** 不显示在线文档文件夹。 */
const HIDE_ONLINEDOC_FOLDER = 0;
/** 默认文件数量。 */
const DEFAULT_FILE_COUNT = 50;
/** 空间查询文件数量（单条即可）。 */
const SPACE_QUERY_FILE_COUNT = 1;
const ROOT_FOLDER = "/";
const GROUP_FILE_QUERY_TIMEOUT = 10_000;
const GROUP_FILE_UPLOAD_TIMEOUT = 300_000;

/** 群文件列表条目（fileInfo/folderInfo 取其一）。 */
export interface GroupFileListItem {
    fileInfo?: GroupFileItemInfo;
    folderInfo?: GroupFolderInfo;
}

/** 群文件系统信息。 */
export interface GroupFileSystemInfo {
    fileCount: number;
    limitCount: number;
    usedSpace: number;
    totalSpace: number;
}

/** 富媒体 API：从 session 拿 rich media service，包装成语义化方法。 */
export class RichMediaApi {
    private readonly service: NodeIKernelRichMediaService;
    private readonly events: RichMediaEventChannel;
    private readonly session: NodeIQQNTWrapperSession;
    private readonly runtimeEvents: RichMediaEventChannel | undefined;
    private localBridge: MsgBridge | undefined;
    private activeRequests = 0;

    constructor(session: NodeIQQNTWrapperSession, runtimeEvents?: RichMediaEventChannel) {
        this.session = session;
        this.runtimeEvents = runtimeEvents;
        this.service = requireKernelService(session.getRichMediaService(), "getRichMediaService", [
            "getGroupFileList",
        ]);
        this.events = runtimeEvents ?? new NTEventChannel("Msg");
    }

    private async withFileEvents<T>(action: () => Promise<T>): Promise<T> {
        if (this.runtimeEvents !== undefined) {
            return action();
        }
        if (this.localBridge === undefined) {
            const bridge = new MsgBridge(
                this.session,
                new NTEventChannel<MsgListener, "Msg">("Msg"),
                this.events,
            );
            bridge.register();
            this.localBridge = bridge;
        }
        this.activeRequests++;
        try {
            return await action();
        } finally {
            this.activeRequests--;
            if (this.activeRequests === 0) {
                const bridge = this.localBridge;
                this.localBridge = undefined;
                bridge.unregister();
            }
        }
    }

    /** 英文单词翻译（translate_en2zh）。 */
    async translateWords(words: string[]): Promise<string[]> {
        const raw = await this.service.translateEnWordToZn(words);
        unwrap("translateEnWordToZn", raw.result, raw.errMsg);
        return raw.words ?? [];
    }

    /** 群文件列表（get_group_root_files；parent 缺省根目录）。 */
    async getGroupFileList(
        groupCode: string,
        parentFolderId = "",
        fileCount = DEFAULT_FILE_COUNT,
    ): Promise<GroupFileListItem[]> {
        const page = await this.readGroupFilePage(
            groupCode,
            parentFolderId || ROOT_FOLDER,
            fileCount,
        );
        return page.item.flatMap(groupFileItemOf);
    }

    /** 群文件系统信息（get_group_file_system_info）。 */
    async getGroupFileSystemInfo(groupCode: string): Promise<GroupFileSystemInfo> {
        const [page, raw] = await Promise.all([
            this.readGroupFilePage(groupCode, ROOT_FOLDER, SPACE_QUERY_FILE_COUNT),
            this.service.getGroupSpace(groupCode),
        ]);
        unwrap("getGroupSpace", raw.result, raw.errMsg);
        const space = raw.groupSpaceResult;
        if (space === undefined) {
            throw kernelError("getGroupSpace 缺少群文件空间", "INVALID_STATE");
        }
        unwrap("getGroupSpace", space.retCode, space.retMsg || space.clientWording);
        return {
            fileCount: page.allFileCount,
            limitCount: 0,
            usedSpace: Number(space.usedSpace),
            totalSpace: Number(space.totalSpace),
        };
    }

    private readGroupFilePage(
        groupCode: string,
        folderId: string,
        fileCount: number,
    ): Promise<GroupFileUpdate> {
        const params: GetFileListParam = {
            folderId,
            sortType: SORT_TYPE_TIME,
            fileCount,
            startIndex: START_INDEX_ROOT,
            sortOrder: SORT_ORDER_DESC,
            showOnlinedocFolder: HIDE_ONLINEDOC_FOLDER,
        };
        return this.withFileEvents(async () => {
            const response = Promise.withResolvers<GroupFileUpdate>();
            let reqId: number | undefined;
            const early = new Map<number, GroupFileUpdate>();
            const off = this.events.on("Msg/onGroupFileInfoUpdate", (update) => {
                if (reqId === undefined) {
                    early.set(update.reqId, update);
                } else if (update.reqId === reqId) {
                    response.resolve(update);
                }
            });
            try {
                reqId = this.service.getGroupFileList(groupCode, params);
                if (!Number.isInteger(reqId) || reqId <= 0) {
                    throw kernelError("getGroupFileList 未返回有效请求 ID", "INVALID_STATE");
                }
                const immediate = early.get(reqId);
                early.clear();
                const page =
                    immediate ??
                    (await raceWithTimeout(response.promise, GROUP_FILE_QUERY_TIMEOUT, () => {
                        throw kernelError("等待群文件列表超时", "TIMEOUT");
                    }));
                unwrap("getGroupFileList", page.retCode, page.retMsg || page.clientWording);
                if (!Array.isArray(page.item)) {
                    throw kernelError("群文件列表回调缺少条目数组", "INVALID_STATE");
                }
                return page;
            } finally {
                off();
            }
        });
    }

    /** 上传文件并确认它出现在指定群目录。 */
    async uploadGroupFile(
        groupCode: string,
        filePath: string,
        fileName: string,
        folderId = ROOT_FOLDER,
    ): Promise<string> {
        await assertRegularFile(filePath, "群文件");
        const fileId = await this.transferGroupFile(
            groupCode,
            filePath,
            sanitizeMediaFileName(fileName),
        );
        await this.confirmGroupFile(groupCode, ROOT_FOLDER, fileId);
        if (folderId !== "" && folderId !== ROOT_FOLDER) {
            await this.moveGroupFile(groupCode, [fileId], folderId);
            await this.confirmGroupFile(groupCode, folderId, fileId);
        }
        return fileId;
    }

    /**
     * 通过 MsgService.sendMsg(ElementType.FILE) 将文件上传并提交入群根目录。
     * QQNT 9.9.37-54395 实测：onlyUploadFile 不会落入群目录，而 sendMsg 携带
     * fileMd5 / fileBizId=102 会触发 onRichMediaUploadComplete 并立即出现在群文件列表。
     */
    private transferGroupFile(
        groupCode: string,
        filePath: string,
        fileName: string,
    ): Promise<string> {
        return this.withFileEvents(async () => {
            const msgService = requireKernelService(this.session.getMsgService(), "getMsgService", [
                "sendMsg",
            ]);
            const [fileStat, fileMd5] = await Promise.all([
                stat(filePath),
                computeFileMd5(filePath),
            ]);
            const fileElem: SendMessageElement = {
                elementType: ElementType.FILE,
                elementId: "",
                fileElement: {
                    fileName,
                    filePath,
                    fileSize: String(fileStat.size),
                    fileMd5,
                    fileBizId: GROUP_FILE_BIZ_TYPE,
                    picHeight: 0,
                    picWidth: 0,
                    picThumbPath: new Map(),
                    file10MMd5: "",
                    fileSha: "",
                    fileSha3: "",
                    subElementType: 0,
                },
            };
            const response = Promise.withResolvers<RichMediaUploadUpdate>();
            const off = this.events.on("Msg/onRichMediaUploadComplete", (update) => {
                if (
                    update.chatType === ChatType.GROUP &&
                    update.peerUid === groupCode &&
                    matchesUploadedFile(update, fileName, filePath)
                ) {
                    response.resolve(update);
                }
            });
            try {
                const raw = await msgService.sendMsg(
                    "0",
                    { chatType: ChatType.GROUP, peerUid: groupCode, guildId: "" },
                    [fileElem],
                    new Map(),
                );
                unwrapResult("sendMsg", raw);
                const update = await raceWithTimeout(
                    response.promise,
                    GROUP_FILE_UPLOAD_TIMEOUT,
                    () => {
                        throw kernelError("等待群文件上传回执超时", "TIMEOUT");
                    },
                );
                return uploadedFileId(update);
            } catch (err) {
                if (isKernelError(err)) {
                    throw err;
                }
                throw kernelError(`群文件上传失败: ${errorMessage(err)}`, "SEND_FAILED");
            } finally {
                off();
            }
        });
    }

    private async confirmGroupFile(
        groupCode: string,
        folderId: string,
        fileId: string,
    ): Promise<void> {
        const items = await this.getGroupFileList(groupCode, folderId);
        if (!items.some((item) => item.fileInfo?.fileId === fileId)) {
            throw kernelError("群文件已传输，但目标群目录未返回该文件", "SEND_FAILED");
        }
    }

    /** 创建群文件夹（create_group_file_folder）。 */
    async createGroupFolder(groupCode: string, folderName: string): Promise<string> {
        const raw: unknown = await this.service.createGroupFolder(groupCode, folderName);
        checkLooseResult("createGroupFolder", raw);
        if (!isRecord(raw)) {
            return "";
        }
        // 返回形状待探测：result 为字符串（folderId）时透出，数字 0 视作无 id
        const result = raw["result"];
        return typeof result === "string" ? result : "";
    }

    /** 删除群文件（delete_group_file）。 */
    async deleteGroupFile(groupCode: string, fileIds: string[]): Promise<void> {
        const raw = await this.service.deleteGroupFile(groupCode, [GROUP_FILE_BIZ_TYPE], fileIds);
        if (raw.result !== 0) {
            unwrap("deleteGroupFile", raw.result, raw.errMsg);
        }
    }

    /** 删除群文件夹（delete_group_folder）。 */
    async deleteGroupFolder(groupCode: string, folderId: string): Promise<void> {
        const raw = await this.service.deleteGroupFolder(groupCode, folderId);
        if (raw.result !== 0) {
            unwrap("deleteGroupFolder", raw.result, raw.errMsg);
        }
    }

    /** 重命名群文件（rename_group_file；参数语义待探测校准）。 */
    async renameGroupFile(groupCode: string, fileId: string, newName: string): Promise<void> {
        await this.service.renameGroupFile(groupCode, GROUP_FILE_BIZ_TYPE, fileId, newName, "");
    }

    /** 移动群文件（move_group_file；targetFolder 空为根目录）。 */
    async moveGroupFile(
        groupCode: string,
        fileIds: string[],
        targetFolderId: string,
    ): Promise<void> {
        const raw = await this.service.moveGroupFile(
            groupCode,
            [GROUP_FILE_BIZ_TYPE],
            fileIds,
            "",
            targetFolderId,
        );
        if (raw.result !== 0) {
            unwrap("moveGroupFile", raw.result, raw.errMsg);
        }
    }

    /** 重命名群文件夹（rename_group_folder；形态镜像 renameGroupFile，待校准）。 */
    async renameGroupFolder(groupCode: string, folderId: string, newName: string): Promise<void> {
        await this.service.renameGroupFolder(groupCode, GROUP_FILE_BIZ_TYPE, folderId, newName, "");
    }

    /**
     * 群文件下载链接（get_group_file_download_url）：getGroupFileList 根列表按
     * fileId 查找取 url 字段（字段待实机确认）。已知差异：仅根目录可达——
     * 子目录文件需 parentFolderId 逐层定位，暂不支持。
     */
    async getGroupFileDownloadUrl(groupCode: string, fileId: string): Promise<string> {
        const items = await this.getGroupFileList(groupCode);
        for (const item of items) {
            const info = item.fileInfo;
            if (info !== undefined && info.fileId === fileId) {
                if (typeof info.url === "string" && info.url !== "") {
                    return info.url;
                }
                throw kernelError(
                    `群文件 ${fileId} 无下载链接（QQNT 9.9.37-54395 原生群文件列表与 RichMediaService 未暴露直链 URL）`,
                    "NOT_FOUND",
                );
            }
        }
        throw kernelError(`群文件 ${fileId} 不在根目录或不存在（仅支持根目录查找）`, "NOT_FOUND");
    }

    /** 转存群文件（trans_group_file）。 */
    async transGroupFile(groupCode: string, fileId: string): Promise<void> {
        const raw = await this.service.transGroupFile(groupCode, fileId);
        if (raw.result !== 0) {
            unwrap("transGroupFile", raw.result, raw.errMsg);
        }
    }
}

function groupFileItemOf({
    fileInfo,
    folderInfo,
}: GroupFileUpdate["item"][number]): GroupFileListItem[] {
    if (fileInfo && hasStringProp(fileInfo, "fileId") && hasStringProp(fileInfo, "fileName")) {
        return [{ fileInfo }];
    }
    if (
        folderInfo &&
        hasStringProp(folderInfo, "folderId") &&
        hasStringProp(folderInfo, "folderName")
    ) {
        return [{ folderInfo }];
    }
    return [];
}

function uploadedFileId(update: RichMediaUploadUpdate): string {
    const { fileId, fileErrCode, fileErrMsg, trasferStatus } = update;
    if (
        trasferStatus === 4 &&
        fileErrCode === "0" &&
        typeof fileId === "string" &&
        fileId !== "" &&
        fileId !== "0"
    ) {
        return fileId;
    }
    throw kernelError(`群文件上传失败: ${fileErrMsg || fileErrCode}`, "SEND_FAILED");
}

function matchesUploadedFile(
    update: RichMediaUploadUpdate,
    fileName: string,
    filePath: string,
): boolean {
    const reportedName = update.commonFileInfo?.fileName;
    if (reportedName !== undefined && reportedName !== "") {
        return reportedName === fileName;
    }
    if (update.filePath !== undefined && update.filePath !== "") {
        return update.filePath === filePath;
    }
    return true;
}

function computeFileMd5(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const hash = createHash("md5");
        const stream = createReadStream(filePath);
        stream.on("data", (chunk) => hash.update(chunk));
        stream.on("error", reject);
        stream.on("end", () => resolve(hash.digest("hex")));
    });
}
