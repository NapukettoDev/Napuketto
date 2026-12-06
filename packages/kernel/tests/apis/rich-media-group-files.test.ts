import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { RichMediaApi } from "../../src/apis/rich-media.js";
import { hasFunctionProp } from "../../src/infra/type-guards.js";
import {
    ChatType,
    type NodeIKernelMsgService,
    type NodeIKernelRichMediaService,
    type NodeIQQNTWrapperSession,
} from "../../src/types/index.js";
import type {
    GroupFileUpdate,
    RichMediaUploadUpdate,
} from "../../src/types/services/richmedia-service.js";

const regularFile = fileURLToPath(import.meta.url);
const fileInfo = { fileId: "file-id", fileName: "report.txt", fileSize: "40" };
const folderInfo = { folderId: "archive", folderName: "Archive" };

function nativeStub<T>(part: Partial<T>): T {
    return part as T;
}

function page(
    reqId: number,
    item: GroupFileUpdate["item"] = [],
    allFileCount = item.length,
): GroupFileUpdate {
    return {
        reqId,
        retCode: 0,
        retMsg: "",
        clientWording: "",
        item,
        allFileCount,
        isEnd: true,
        nextIndex: 0,
    };
}

function fileApi(
    rich: Partial<NodeIKernelRichMediaService>,
    msgExtra: Partial<NodeIKernelMsgService> = {},
) {
    const listeners = new Map<number, unknown>();
    let nextListener = 0;
    const msg = nativeStub<NodeIKernelMsgService>({
        addKernelMsgListener(listener) {
            const id = ++nextListener;
            listeners.set(id, listener);
            return id;
        },
        removeKernelMsgListener: (id) => {
            listeners.delete(id);
        },
        ...msgExtra,
    });
    const session = nativeStub<NodeIQQNTWrapperSession>({
        getMsgService: () => msg,
        getRichMediaService: () => nativeStub(rich),
    });
    return {
        api: new RichMediaApi(session),
        listeners,
        emitPage(update: GroupFileUpdate) {
            for (const listener of listeners.values()) {
                if (hasFunctionProp(listener, "onGroupFileInfoUpdate")) {
                    listener.onGroupFileInfoUpdate(update);
                }
            }
        },
        emitTransfer(update: RichMediaUploadUpdate) {
            for (const listener of listeners.values()) {
                if (hasFunctionProp(listener, "onRichMediaUploadComplete")) {
                    listener.onRichMediaUploadComplete(update);
                }
            }
        },
    };
}

afterEach(() => {
    vi.useRealTimers();
});

it("解包混合目录条目，按请求 ID 分流乱序回调，并共享一个原生监听", async () => {
    const { api, listeners, emitPage } = fileApi({
        getGroupFileList: (groupCode, params) => {
            if (groupCode === "100" && params.folderId === "/") {
                return 1;
            }
            if (groupCode === "200" && params.folderId === "archive") {
                return 2;
            }
            return -1;
        },
    });
    const root = api.getGroupFileList("100");
    const archive = api.getGroupFileList("200", "archive");
    expect(listeners.size).toBe(1);
    emitPage(page(99, [{ fileInfo, folderInfo: null }]));
    emitPage(page(2));
    emitPage(
        page(1, [
            { fileInfo, folderInfo: null },
            { fileInfo: null, folderInfo },
        ]),
    );
    await expect(root).resolves.toEqual([{ fileInfo }, { folderInfo }]);
    await expect(archive).resolves.toEqual([]);
    expect(listeners.size).toBe(0);
});

it("群空间使用同步回调中的总文件数和空间接口的字节数", async () => {
    const fixture = fileApi({
        getGroupFileList: (groupCode, params) => {
            if (groupCode !== "100" || params.folderId !== "/" || params.fileCount !== 1) {
                return -1;
            }
            fixture.emitPage(page(3, [{ fileInfo, folderInfo: null }], 24));
            return 3;
        },
        getGroupSpace: async () => ({
            result: 0,
            errMsg: "success",
            groupSpaceResult: {
                retCode: 0,
                retMsg: "",
                clientWording: "",
                usedSpace: "40",
                totalSpace: "102400",
                allUpload: false,
            },
        }),
    });
    await expect(fixture.api.getGroupFileSystemInfo("100")).resolves.toEqual({
        fileCount: 24,
        limitCount: 0,
        usedSpace: 40,
        totalSpace: 102400,
    });
});

it("群文件查询超时后注销监听并忽略迟到回调", async () => {
    vi.useFakeTimers();
    const { api, emitPage, listeners } = fileApi({ getGroupFileList: () => 3 });
    const result = expect(api.getGroupFileList("100")).rejects.toMatchObject({ code: "TIMEOUT" });
    emitPage(page(4));
    await vi.advanceTimersByTimeAsync(10_000);
    await result;
    expect(listeners.size).toBe(0);
    emitPage(page(3));
});

function uploadFixture(visible: boolean, failed = false) {
    const fixture = fileApi(
        {
            getGroupFileList(group, query) {
                if (failed || group !== "100" || query.folderId !== "/") {
                    throw Error("不应查询此群目录");
                }
                fixture.emitPage(page(3, visible ? [{ fileInfo, folderInfo: null }] : []));
                return 3;
            },
        },
        {
            async sendMsg(msgId, peer, elements) {
                const fileElem = elements[0]?.fileElement;
                if (
                    msgId !== "0" ||
                    peer.chatType !== ChatType.GROUP ||
                    peer.peerUid !== "100" ||
                    fileElem?.filePath !== regularFile ||
                    fileElem.fileName !== fileInfo.fileName ||
                    fileElem.fileBizId !== 102 ||
                    typeof fileElem.fileMd5 !== "string" ||
                    fileElem.fileMd5.length !== 32
                ) {
                    throw Error("群文件发送元素无效");
                }
                const event: RichMediaUploadUpdate = {
                    fileId: fileInfo.fileId,
                    fileModelId: "7716053698957107992",
                    chatType: peer.chatType,
                    peerUid: peer.peerUid,
                    trasferStatus: failed ? 5 : 4,
                    fileErrCode: failed ? "2006020" : "0",
                    fileErrMsg: failed ? "非群成员" : "",
                    filePath: regularFile,
                    commonFileInfo: {
                        fileName: fileInfo.fileName,
                        peerUid: peer.peerUid,
                        chatType: peer.chatType,
                    },
                };
                fixture.emitTransfer({
                    ...event,
                    chatType: 0,
                    peerUid: "",
                    fileId: "assistant-id",
                });
                fixture.emitTransfer({
                    ...event,
                    commonFileInfo: { fileName: "other.txt" },
                    fileId: "unrelated-id",
                });
                fixture.emitTransfer(event);
                return { result: 0, errMsg: "" };
            },
        },
    );
    return fixture;
}

it("仅当目标群文件列表出现回执中的文件 ID 才返回成功", async () => {
    const { api, listeners } = uploadFixture(true);
    await expect(api.uploadGroupFile("100", regularFile, fileInfo.fileName)).resolves.toBe(
        fileInfo.fileId,
    );
    expect(listeners.size).toBe(0);
});

it("传输完成但目标群文件列表未出现文件时返回失败", async () => {
    const { api, listeners } = uploadFixture(false);
    await expect(api.uploadGroupFile("100", regularFile, fileInfo.fileName)).rejects.toMatchObject({
        code: "SEND_FAILED",
        message: expect.stringContaining("目标群目录"),
    });
    expect(listeners.size).toBe(0);
});

it("传播匹配目标群的原生上传失败", async () => {
    const { api } = uploadFixture(false, true);
    await expect(api.uploadGroupFile("100", regularFile, fileInfo.fileName)).rejects.toThrow(
        "非群成员",
    );
});
