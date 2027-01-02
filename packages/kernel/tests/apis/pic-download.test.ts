/**
 * 入站图片按需下载与 MsgBridge 主动触发单测：
 * 使用真实临时目录与真实文件写入，验证 downloadRichMedia 图片契约、半写入规避、
 * 并发去重、AbortSignal 独立取消、MsgBridge 主动触发与去重，以及语音契约回归。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MsgApi } from "../../src/apis/msg/msg-api.js";
import { NTEventChannel } from "../../src/infra/event-channel.js";
import { MsgBridge, type MsgEventChannel } from "../../src/native/bridge/msg-bridge.js";
import { toCanonicalElements } from "../../src/native/message-codec.js";
import {
    ChatType,
    ElementType,
    type MsgListener,
    type NodeIKernelMsgService,
    type NodeIQQNTWrapperSession,
    type Peer,
    type RawMessage,
    type RichMediaDownloadParam,
} from "../../src/types/index.js";

const PNG_BYTES = Buffer.from(
    "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de" +
        "0000000c49444154789c63606060000000040001f61738550000000049454e44ae426082",
    "hex",
);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir !== undefined) {
            rmSync(dir, { recursive: true, force: true });
        }
    }
});

function createGroupPicMessage(opts: {
    msgId: string;
    elementId: string;
    sourcePath: string;
    fileSize?: string;
    transferStatus?: number;
    originImageUrl?: string;
    picUrl?: string;
}): RawMessage {
    return {
        msgId: opts.msgId,
        msgSeq: "1001",
        msgTime: "1700000000",
        msgType: 2,
        chatType: ChatType.GROUP,
        peerUid: "12345678",
        peerUin: "12345678",
        senderUid: "u_sender",
        senderUin: "10001",
        peerName: "测试群",
        sendNickName: "成员",
        elements: [
            {
                elementType: ElementType.PIC,
                elementId: opts.elementId,
                picElement: {
                    sourcePath: opts.sourcePath,
                    originImageUrl: opts.originImageUrl ?? "/download?appid=1407&fileid=rel",
                    ...(opts.picUrl !== undefined ? { picUrl: opts.picUrl } : {}),
                    fileName: "sample.png",
                    fileSize: opts.fileSize ?? String(PNG_BYTES.length),
                    transferStatus: opts.transferStatus ?? 0,
                },
            },
        ],
    };
}

function makeSession(service: Partial<NodeIKernelMsgService>): NodeIQQNTWrapperSession {
    const full = {
        sendMsg: async () => ({ result: 0, errMsg: "" }),
        recallMsg: async () => ({ result: 0, errMsg: "" }),
        getMsgs: async () => ({ result: 0, errMsg: "", msgList: [] }),
        ...service,
    };
    return {
        getMsgService: () => full,
    } as unknown as NodeIQQNTWrapperSession;
}

describe("MsgApi.downloadImage 与 ensureMessageImages", () => {
    it("按原图契约调用 downloadRichMedia，跳过半写入文件并等待 transferStatus=4", async () => {
        const dir = makeTempDir("kernel-pic-dl-");
        const targetPath = join(dir, "sample.png");
        const peer: Peer = { chatType: ChatType.GROUP, peerUid: "12345678" };
        const downloadCalls: RichMediaDownloadParam[] = [];
        let pollCount = 0;

        const session = makeSession({
            downloadRichMedia: async (param) => {
                downloadCalls.push(param);
                // 首次写入不完整前缀（半写入），模拟原生异步落盘中
                writeFileSync(targetPath, PNG_BYTES.subarray(0, 8));
            },
            getMsgsByMsgId: async () => {
                pollCount++;
                if (pollCount === 1) {
                    return {
                        result: 0,
                        errMsg: "",
                        msgList: [
                            createGroupPicMessage({
                                msgId: "m-1",
                                elementId: "e-1",
                                sourcePath: targetPath,
                                transferStatus: 0,
                            }),
                        ],
                    };
                }
                if (pollCount === 2) {
                    return {
                        result: 0,
                        errMsg: "",
                        msgList: [
                            createGroupPicMessage({
                                msgId: "m-1",
                                elementId: "e-1",
                                sourcePath: targetPath,
                                transferStatus: 3,
                            }),
                        ],
                    };
                }
                writeFileSync(targetPath, PNG_BYTES);
                return {
                    result: 0,
                    errMsg: "",
                    msgList: [
                        createGroupPicMessage({
                            msgId: "m-1",
                            elementId: "e-1",
                            sourcePath: targetPath,
                            transferStatus: 4,
                        }),
                    ],
                };
            },
        });

        const api = new MsgApi(session);
        const pic = await api.downloadImage("m-1", "e-1", peer, {
            pollIntervalMs: 10,
            timeoutMs: 1000,
        });

        expect(downloadCalls).toEqual([
            {
                msgId: "m-1",
                elementId: "e-1",
                chatType: ChatType.GROUP,
                peerUid: "12345678",
                fileModelId: "0",
                downloadSourceType: 0,
                triggerType: 1,
                downloadType: 1,
                thumbSize: 0,
                filePath: "",
            },
        ]);
        expect(pic.transferStatus).toBe(4);
        expect(pic.sourcePath).toBe(targetPath);
        expect(pollCount).toBe(3);
    });

    it("同图片并发请求共享单次下载，单个调用方 signal 取消不影响另一调用方", async () => {
        const dir = makeTempDir("kernel-pic-dedup-");
        const targetPath = join(dir, "shared.png");
        const peer: Peer = { chatType: ChatType.GROUP, peerUid: "12345678" };
        let downloadCount = 0;
        let ready = false;

        const session = makeSession({
            downloadRichMedia: async () => {
                downloadCount++;
                setTimeout(() => {
                    writeFileSync(targetPath, PNG_BYTES);
                    ready = true;
                }, 40);
            },
            getMsgsByMsgId: async () => ({
                result: 0,
                errMsg: "",
                msgList: [
                    createGroupPicMessage({
                        msgId: "m-2",
                        elementId: "e-2",
                        sourcePath: targetPath,
                        transferStatus: ready ? 4 : 0,
                    }),
                ],
            }),
        });

        const api = new MsgApi(session);
        const abortA = new AbortController();
        const first = api.downloadImage("m-2", "e-2", peer, {
            signal: abortA.signal,
            pollIntervalMs: 15,
            timeoutMs: 1000,
        });
        const second = api.downloadImage("m-2", "e-2", peer, {
            pollIntervalMs: 15,
            timeoutMs: 1000,
        });
        abortA.abort();

        await expect(first).rejects.toMatchObject({ code: "INVALID_STATE" });
        const result = await second;
        expect(result.transferStatus).toBe(4);
        expect(downloadCount).toBe(1);
    });

    it("ensureMessageImages 仅对无本地文件且无完整 URL 的图片触发下载", async () => {
        const dir = makeTempDir("kernel-pic-ensure-");
        const targetPath = join(dir, "ensure.png");
        let downloadCount = 0;
        let downloaded = false;

        const session = makeSession({
            downloadRichMedia: async () => {
                downloadCount++;
                writeFileSync(targetPath, PNG_BYTES);
                downloaded = true;
            },
            getMsgsByMsgId: async () => ({
                result: 0,
                errMsg: "",
                msgList: [
                    createGroupPicMessage({
                        msgId: "m-3",
                        elementId: "e-3",
                        sourcePath: targetPath,
                        transferStatus: downloaded ? 4 : 0,
                    }),
                ],
            }),
        });

        const api = new MsgApi(session);
        const withUrl = createGroupPicMessage({
            msgId: "m-url",
            elementId: "e-url",
            sourcePath: join(dir, "missing.png"),
            picUrl: "https://multimedia.nt.qq.com.cn/download?rkey=ok",
        });
        expect(await api.ensureMessageImages(withUrl)).toBe(withUrl);
        expect(downloadCount).toBe(0);

        const missing = createGroupPicMessage({
            msgId: "m-3",
            elementId: "e-3",
            sourcePath: targetPath,
            transferStatus: 0,
        });
        const refreshed = await api.ensureMessageImages(missing, {
            pollIntervalMs: 10,
            timeoutMs: 1000,
        });
        expect(downloadCount).toBe(1);
        expect(toCanonicalElements(refreshed)).toEqual([{ type: "image", path: targetPath }]);
    });

    it("downloadPtt 保持原有 elemId 与 downloadType=2 语音契约不变", async () => {
        const peer: Peer = { chatType: ChatType.GROUP, peerUid: "12345678" };
        const downloadCalls: RichMediaDownloadParam[] = [];
        let calls = 0;
        const session = makeSession({
            downloadRichMedia: async (param) => {
                downloadCalls.push(param);
            },
            getMsgsByMsgId: async () => {
                calls++;
                return {
                    result: 0,
                    errMsg: "",
                    msgList: [
                        {
                            msgId: "m-ptt",
                            msgSeq: "2001",
                            msgTime: "1700000000",
                            msgType: 2,
                            chatType: ChatType.GROUP,
                            peerUid: "12345678",
                            peerUin: "12345678",
                            senderUid: "u_sender",
                            senderUin: "10001",
                            peerName: "测试群",
                            sendNickName: "成员",
                            elements: [
                                {
                                    elementType: ElementType.PTT,
                                    elementId: "e-ptt",
                                    pttElement: {
                                        filePath: calls > 1 ? "/tmp/voice.amr" : "",
                                        transferStatus: calls > 1 ? 2 : 0,
                                    },
                                },
                            ],
                        },
                    ],
                };
            },
        });

        const api = new MsgApi(session);
        const ptt = await api.downloadPtt("m-ptt", peer);
        expect(ptt.filePath).toBe("/tmp/voice.amr");
        expect(downloadCalls).toEqual([
            {
                msgId: "m-ptt",
                elemId: "e-ptt",
                chatType: ChatType.GROUP,
                downloadType: 2,
                thumbSize: 0,
            },
        ]);
    });
});

describe("MsgBridge 入站图片主动触发下载与去重", () => {
    it("onRecvMsg 主动触发 downloadRichMedia 并等待落盘，onMsgInfoListUpdate 不重复触发", async () => {
        const dir = makeTempDir("kernel-bridge-pic-");
        const targetPath = join(dir, "live.png");
        let registered: MsgListener | undefined;
        const downloadCalls: RichMediaDownloadParam[] = [];

        const session = makeSession({
            addKernelMsgListener: (listener) => {
                registered = listener as MsgListener;
                return 1;
            },
            removeKernelMsgListener: () => undefined,
            downloadRichMedia: async (param) => {
                downloadCalls.push(param);
                setTimeout(() => {
                    writeFileSync(targetPath, PNG_BYTES);
                }, 30);
            },
        });

        const channel: MsgEventChannel = new NTEventChannel("Msg");
        const bridge = new MsgBridge(session, channel);
        bridge.register();

        const received = Promise.withResolvers<RawMessage[]>();
        channel.on("Msg/onRecvMsg", (msgs) => {
            received.resolve(msgs);
        });

        const msg = createGroupPicMessage({
            msgId: "m-live",
            elementId: "e-live",
            sourcePath: targetPath,
            transferStatus: 0,
        });
        registered?.onRecvMsg([msg]);

        const emitted = await received.promise;
        const firstEmitted = emitted[0];
        expect(firstEmitted).toBeDefined();
        expect(downloadCalls).toHaveLength(1);
        expect(downloadCalls[0]).toMatchObject({
            msgId: "m-live",
            elementId: "e-live",
            peerUid: "12345678",
            downloadType: 1,
            thumbSize: 0,
        });
        if (firstEmitted !== undefined) {
            expect(toCanonicalElements(firstEmitted)).toEqual([
                { type: "image", path: targetPath },
            ]);
        }

        // 同消息的 onMsgInfoListUpdate 与重复 onRecvMsg 不重复触发 downloadRichMedia
        registered?.onMsgInfoListUpdate([msg]);
        registered?.onRecvMsg([msg]);
        expect(downloadCalls).toHaveLength(1);
        bridge.dispose();
    });
});
