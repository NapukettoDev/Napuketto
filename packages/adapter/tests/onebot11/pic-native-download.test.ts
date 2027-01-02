/**
 * OB11 入站图片原生按需下载集成测试（真实文件系统 + 真实 MsgApi + 真实 OneBotApi）：
 * 验证 nativeMediaPatch=false 场景下 get_msg → get_image、get_image → get_msg、
 * 非图片载荷拦截与停止缓存取消在途下载。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    ChatType,
    ElementType,
    type FlashTransferApi,
    type FriendApi,
    type GroupApi,
    type GroupNotifyApi,
    MsgApi,
    type NodeIKernelMsgService,
    type NodeIQQNTWrapperSession,
    type Peer,
    type ProfileApi,
    type ProfileLikeApi,
    type RawMessage,
    type RichMediaApi,
    type RichMediaDownloadParam,
    type TicketApi,
    type WebApi,
} from "@napuketto/kernel";
import { afterEach, describe, expect, it } from "vitest";
import { createHistoryActions } from "../../src/onebot11/action/message/history.js";
import { createMediaActions } from "../../src/onebot11/action/message/media.js";
import { OneBotApi } from "../../src/onebot11/api/onebot-api.js";

const JPEG_BYTES = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
    0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

const GROUP_PEER: Peer = { chatType: ChatType.GROUP, peerUid: "88880001" };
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

interface NativePicHarness {
    api: OneBotApi;
    call: (
        action: string,
        params: unknown,
    ) => Promise<{ retcode: number; data?: unknown; message?: string }>;
    downloadCalls: RichMediaDownloadParam[];
}

function createHarness(opts: {
    mediaBaseDir: string;
    cacheDir: string;
    messages: Map<string, RawMessage>;
    onDownload: (param: RichMediaDownloadParam) => Promise<void> | void;
}): NativePicHarness {
    const downloadCalls: RichMediaDownloadParam[] = [];
    const service: Partial<NodeIKernelMsgService> = {
        sendMsg: async () => ({ result: 0, errMsg: "" }),
        recallMsg: async () => ({ result: 0, errMsg: "" }),
        getMsgs: async () => ({ result: 0, errMsg: "", msgList: [] }),
        getMsgsByMsgId: async (_peer, ids) => ({
            result: 0,
            errMsg: "",
            msgList: ids
                .map((id) => opts.messages.get(id))
                .filter((msg): msg is RawMessage => msg !== undefined),
        }),
        downloadRichMedia: async (param) => {
            downloadCalls.push(param);
            await opts.onDownload(param);
        },
    };
    const session = { getMsgService: () => service } as unknown as NodeIQQNTWrapperSession;
    const msgApi = new MsgApi(session);

    const api = new OneBotApi({
        msgApi,
        groupApi: {
            getAllMemberList: async () => new Map(),
        } as unknown as GroupApi,
        groupNotifyApi: {} as GroupNotifyApi,
        friendApi: {} as FriendApi,
        ticketApi: {} as TicketApi,
        richMediaApi: {} as RichMediaApi,
        flashTransferApi: {} as FlashTransferApi,
        profileApi: {} as ProfileApi,
        profileLikeApi: {} as ProfileLikeApi,
        webApi: {} as WebApi,
        self: { uin: "10000", nickname: "bot" },
        system: {
            mediaBaseDir: opts.mediaBaseDir,
            cacheDir: opts.cacheDir,
        },
    });
    const actions = new Map(
        [...createHistoryActions(api), ...createMediaActions(api)].map((a) => [a.name, a]),
    );
    return {
        api,
        downloadCalls,
        call: async (name, params) => {
            const action = actions.get(name);
            if (action === undefined) throw new Error(`missing action ${name}`);
            return await action.handle(params);
        },
    };
}

function makeUncachedPicMsg(msgId: string, elementId: string, sourcePath: string): RawMessage {
    return {
        msgId,
        msgSeq: "42",
        msgTime: "1700000000",
        msgType: 2,
        chatType: ChatType.GROUP,
        peerUid: GROUP_PEER.peerUid,
        peerUin: GROUP_PEER.peerUid,
        senderUid: "u_sender",
        senderUin: "20002",
        peerName: "群聊",
        sendNickName: "群友",
        elements: [
            {
                elementType: ElementType.PIC,
                elementId,
                picElement: {
                    sourcePath,
                    originImageUrl: "/download?appid=1407&fileid=relative-only",
                    fileName: "photo.jpg",
                    fileSize: String(JPEG_BYTES.length),
                    transferStatus: 0,
                },
            },
        ],
    };
}

function setPicTransferStatus(messages: Map<string, RawMessage>, msgId: string, status: number) {
    const pic = messages.get(msgId)?.elements[0]?.picElement;
    if (pic != null) {
        pic.transferStatus = status;
    }
}

describe("OB11 入站图片原生按需下载兜底", () => {
    it("get_msg → get_image：缺本地文件与完整 URL 时触发原生下载并返回可用图片段与原图文件", async () => {
        const root = makeTempDir("ob11-native-pic-1-");
        const mediaBaseDir = join(root, "qq-global");
        const picDir = join(mediaBaseDir, "nt_data", "Pic", "2026-01", "Ori");
        const cacheDir = join(root, "cache");
        mkdirSync(picDir, { recursive: true });
        mkdirSync(cacheDir, { recursive: true });
        const sourcePath = join(picDir, "photo-1.jpg");

        const messages = new Map<string, RawMessage>([
            ["msg-1", makeUncachedPicMsg("msg-1", "elem-1", sourcePath)],
        ]);
        const { api, call, downloadCalls } = createHarness({
            mediaBaseDir,
            cacheDir,
            messages,
            onDownload: () => {
                writeFileSync(sourcePath, JPEG_BYTES);
                setPicTransferStatus(messages, "msg-1", 4);
            },
        });
        const messageId = api.messageUnique.alloc("msg-1", GROUP_PEER);

        const msgResp = await call("get_msg", { message_id: messageId });
        expect(msgResp).toMatchObject({
            retcode: 0,
            data: {
                message: [{ type: "image", data: { file: sourcePath } }],
            },
        });

        const imgResp = await call("get_image", { message_id: messageId });
        expect(imgResp.retcode).toBe(0);
        const exportedFile = (imgResp.data as { file?: string }).file;
        expect(typeof exportedFile).toBe("string");
        if (exportedFile !== undefined) {
            expect(readFileSync(exportedFile)).toEqual(JPEG_BYTES);
        }
        expect(downloadCalls).toHaveLength(1);
        api.mediaCache.stop();
    });

    it("get_image → get_msg：先调 get_image 触发原生下载并校验图片头，后续 get_msg 直接命中原图", async () => {
        const root = makeTempDir("ob11-native-pic-2-");
        const mediaBaseDir = join(root, "qq-global");
        const picDir = join(mediaBaseDir, "nt_data", "Pic", "2026-01", "Ori");
        const cacheDir = join(root, "cache");
        mkdirSync(picDir, { recursive: true });
        mkdirSync(cacheDir, { recursive: true });
        const sourcePath = join(picDir, "photo-2.jpg");

        const messages = new Map<string, RawMessage>([
            ["msg-2", makeUncachedPicMsg("msg-2", "elem-2", sourcePath)],
        ]);
        const { api, call, downloadCalls } = createHarness({
            mediaBaseDir,
            cacheDir,
            messages,
            onDownload: () => {
                writeFileSync(sourcePath, JPEG_BYTES);
                setPicTransferStatus(messages, "msg-2", 4);
            },
        });
        const messageId = api.messageUnique.alloc("msg-2", GROUP_PEER);

        const imgResp = await call("get_image", { message_id: messageId });
        expect(imgResp.retcode).toBe(0);
        const exportedFile = (imgResp.data as { file?: string }).file;
        expect(typeof exportedFile).toBe("string");
        if (exportedFile !== undefined) {
            expect(readFileSync(exportedFile)).toEqual(JPEG_BYTES);
        }

        const msgResp = await call("get_msg", { message_id: messageId });
        expect(msgResp).toMatchObject({
            retcode: 0,
            data: {
                message: [{ type: "image", data: { file: sourcePath } }],
            },
        });
        expect(downloadCalls).toHaveLength(1);
        api.mediaCache.stop();
    });

    it("原生下载落盘内容不是合法图片时 get_image 拒绝返回", async () => {
        const root = makeTempDir("ob11-native-pic-bad-");
        const mediaBaseDir = join(root, "qq-global");
        const picDir = join(mediaBaseDir, "nt_data", "Pic", "2026-01", "Ori");
        const cacheDir = join(root, "cache");
        mkdirSync(picDir, { recursive: true });
        mkdirSync(cacheDir, { recursive: true });
        const sourcePath = join(picDir, "corrupt.jpg");

        const messages = new Map<string, RawMessage>([
            ["msg-bad", makeUncachedPicMsg("msg-bad", "elem-bad", sourcePath)],
        ]);
        const { api, call } = createHarness({
            mediaBaseDir,
            cacheDir,
            messages,
            onDownload: () => {
                writeFileSync(sourcePath, Buffer.from("<html>not an image</html>"));
                setPicTransferStatus(messages, "msg-bad", 4);
            },
        });
        const messageId = api.messageUnique.alloc("msg-bad", GROUP_PEER);

        const imgResp = await call("get_image", { message_id: messageId });
        expect(imgResp).toMatchObject({
            retcode: 102,
            message: expect.stringContaining("不是图片"),
        });
        api.mediaCache.stop();
    });

    it("停止媒体缓存时取消在途原生图片下载", async () => {
        const root = makeTempDir("ob11-native-pic-abort-");
        const mediaBaseDir = join(root, "qq-global");
        const picDir = join(mediaBaseDir, "nt_data", "Pic", "2026-01", "Ori");
        const cacheDir = join(root, "cache");
        mkdirSync(picDir, { recursive: true });
        mkdirSync(cacheDir, { recursive: true });
        const sourcePath = join(picDir, "never.jpg");

        const started = Promise.withResolvers<void>();
        const messages = new Map<string, RawMessage>([
            ["msg-abort", makeUncachedPicMsg("msg-abort", "elem-abort", sourcePath)],
        ]);
        const { api, call } = createHarness({
            mediaBaseDir,
            cacheDir,
            messages,
            onDownload: () => {
                started.resolve();
            },
        });
        const messageId = api.messageUnique.alloc("msg-abort", GROUP_PEER);

        const pending = call("get_image", { message_id: messageId });
        await started.promise;
        api.mediaCache.stop();

        await expect(pending).resolves.toMatchObject({
            retcode: 106,
            message: expect.stringContaining("取消"),
        });
    });
});
