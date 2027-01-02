/**
 * OB11 入站引用消息（reply）ID 解析与降级单测（Issue #240）。
 *
 * 覆盖真实链路（RawMessage → Ob11Enrichment.messageContext → toOb11MessageEvent → MessageUnique）：
 *  - replayMsgId="0" + sourceMsgIdInRecords（重启后未入 MessageUnique → 幂等分配且 get_msg 可反查）
 *  - 已登记消息被引用（复用既有 OB11 message_id，与原消息一致）
 *  - replayMsgId="0" + records 匹配（按 replayMsgSeq 定位）
 *  - 仅有 replayMsgSeq → 近段历史反查命中 / 失败 fail-soft / 未命中跳过不发 "0"
 *  - 彻底缺失有效 ID → array 与 CQ 字符串均不下发 id="0"
 *  - get_msg 返回含未登记引用的消息 → 同步幂等分配 OB11 message_id
 */
import type { Peer, RawElement, RawMessage } from "@napuketto/kernel";
import { ChatType, ElementType } from "@napuketto/kernel";
import { describe, expect, it, vi } from "vitest";
import { createHistoryActions } from "../../src/onebot11/action/message/history.js";
import type { OneBotApi } from "../../src/onebot11/api/onebot-api.js";
import { Ob11Enrichment } from "../../src/onebot11/enrichment.js";
import { toOb11MessageEvent } from "../../src/onebot11/helper/message-event.js";
import { MessageUnique, resolveMsgIdAndPeer } from "../../src/onebot11/helper/message-unique.js";
import type { OB11MessageInfo } from "../../src/onebot11/types/index.js";

function makeGroupMsg(overrides: Partial<RawMessage> & { elements: RawElement[] }): RawMessage {
    return {
        msgId: "74100999",
        msgSeq: "200",
        msgTime: "1760000100",
        msgType: 2,
        chatType: ChatType.GROUP,
        peerUid: "661952433",
        peerUin: "661952433",
        senderUid: "u_sender",
        senderUin: "2248264185",
        peerName: "测试群",
        sendNickName: "凉溯",
        ...overrides,
    };
}

function makeEnrichment(opts?: {
    messageUnique?: MessageUnique;
    fetchMessages?: (peer: Peer, query?: { count?: number }) => Promise<RawMessage[]>;
}) {
    const messageUnique = opts?.messageUnique ?? new MessageUnique();
    const fetchMessages = opts?.fetchMessages ?? vi.fn().mockResolvedValue([]);
    const api = {
        messageUnique,
        msgApi: { fetchMessages },
        uidToUin: vi.fn().mockResolvedValue(new Map()),
        groupMemberRole: vi.fn().mockResolvedValue("member"),
    } as unknown as OneBotApi;
    return {
        messageUnique,
        fetchMessages,
        enrichment: new Ob11Enrichment({ api }),
    };
}

describe("OB11 入站 reply ID 解析（Issue #240）", () => {
    it("replayMsgId=0 + sourceMsgIdInRecords（重启后未登记）→ 幂等分配 OB11 ID 且可被 get_msg 反查", async () => {
        const { enrichment, messageUnique } = makeEnrichment();
        const msg = makeGroupMsg({
            elements: [
                {
                    elementType: ElementType.REPLY,
                    replyElement: {
                        replayMsgId: "0",
                        sourceMsgIdInRecords: "74100001",
                        replayMsgSeq: "42",
                    },
                },
                { elementType: ElementType.TEXT, textElement: { content: "照这个画一张" } },
            ],
        });

        const ctx = await enrichment.messageContext(msg);
        const event = toOb11MessageEvent(msg, "10000", messageUnique, "array", ctx);

        expect(Array.isArray(event.message)).toBe(true);
        const segments = Array.isArray(event.message) ? event.message : [];
        const replySeg = segments.find((s) => s.type === "reply");
        expect(replySeg).toBeDefined();
        const replyId = replySeg?.type === "reply" ? String(replySeg.data.id) : "";
        expect(replyId).not.toBe("0");
        expect(Number(replyId)).toBeGreaterThan(0);

        // 下游调用 get_msg(replyId) 必须能反查到真实 NT msgId 与 peer
        expect(resolveMsgIdAndPeer(replyId, messageUnique)).toEqual({
            msgId: "74100001",
            peer: { chatType: ChatType.GROUP, peerUid: "661952433" },
        });
    });

    it("已登记过的被引用消息 → 复用既有 OB11 message_id", async () => {
        const messageUnique = new MessageUnique();
        const peer: Peer = { chatType: ChatType.GROUP, peerUid: "661952433" };
        const originalId = messageUnique.alloc("74100002", peer);
        const { enrichment } = makeEnrichment({ messageUnique });

        const msg = makeGroupMsg({
            elements: [
                {
                    elementType: ElementType.REPLY,
                    replyElement: {
                        replayMsgId: "0",
                        sourceMsgIdInRecords: "74100002",
                    },
                },
                { elementType: ElementType.TEXT, textElement: { content: "复读" } },
            ],
        });

        const ctx = await enrichment.messageContext(msg);
        const event = toOb11MessageEvent(msg, "10000", messageUnique, "array", ctx);
        const segments = Array.isArray(event.message) ? event.message : [];
        expect(segments[0]).toEqual({ type: "reply", data: { id: String(originalId) } });
    });

    it("replayMsgId=0 + records 按 replayMsgSeq 匹配 → 分配有效 OB11 ID", async () => {
        const { enrichment, messageUnique } = makeEnrichment();
        const msg = makeGroupMsg({
            elements: [
                {
                    elementType: ElementType.REPLY,
                    replyElement: { replayMsgId: "0", replayMsgSeq: "77" },
                },
                { elementType: ElementType.TEXT, textElement: { content: "看这条" } },
            ],
            records: [
                makeGroupMsg({ msgId: "74100076", msgSeq: "76", elements: [] }),
                makeGroupMsg({ msgId: "74100077", msgSeq: "77", elements: [] }),
            ],
        });

        const ctx = await enrichment.messageContext(msg);
        const event = toOb11MessageEvent(msg, "10000", messageUnique, "array", ctx);
        const segments = Array.isArray(event.message) ? event.message : [];
        expect(segments[0]?.type).toBe("reply");
        const replyId = segments[0]?.type === "reply" ? String(segments[0].data.id) : "";
        expect(resolveMsgIdAndPeer(replyId, messageUnique).msgId).toBe("74100077");
    });

    it("仅有 replayMsgSeq 时通过近段历史反查 msgId 并幂等登记", async () => {
        const fetchMessages = vi
            .fn()
            .mockResolvedValue([makeGroupMsg({ msgId: "74100088", msgSeq: "88", elements: [] })]);
        const { enrichment, messageUnique } = makeEnrichment({ fetchMessages });

        const msg = makeGroupMsg({
            elements: [
                {
                    elementType: ElementType.REPLY,
                    replyElement: { replayMsgId: "0", replayMsgSeq: "88" },
                },
                { elementType: ElementType.TEXT, textElement: { content: "引用历史" } },
            ],
        });

        const ctx = await enrichment.messageContext(msg);
        const event = toOb11MessageEvent(msg, "10000", messageUnique, "array", ctx);
        const segments = Array.isArray(event.message) ? event.message : [];

        expect(fetchMessages).toHaveBeenCalledTimes(1);
        expect(segments[0]?.type).toBe("reply");
        const replyId = segments[0]?.type === "reply" ? String(segments[0].data.id) : "";
        expect(resolveMsgIdAndPeer(replyId, messageUnique).msgId).toBe("74100088");
    });

    it("replayMsgSeq 反查失败（抛错）→ fail-soft 不阻塞事件上报且跳过 reply 段", async () => {
        const fetchMessages = vi.fn().mockRejectedValue(new Error("timeout"));
        const { enrichment, messageUnique } = makeEnrichment({ fetchMessages });

        const msg = makeGroupMsg({
            elements: [
                {
                    elementType: ElementType.REPLY,
                    replyElement: { replayMsgId: "0", replayMsgSeq: "88" },
                },
                { elementType: ElementType.TEXT, textElement: { content: "正文保留" } },
            ],
        });

        const ctx = await enrichment.messageContext(msg);
        const event = toOb11MessageEvent(msg, "10000", messageUnique, "array", ctx);
        expect(event.message).toEqual([{ type: "text", data: { text: "正文保留" } }]);
        expect(event.raw_message).toBe("正文保留");
    });

    it("彻底缺失有效 ID → array 与 string 格式均不下发 reply id=0", async () => {
        const { enrichment, messageUnique } = makeEnrichment();
        const msg = makeGroupMsg({
            elements: [
                {
                    elementType: ElementType.REPLY,
                    replyElement: { replayMsgId: "0" },
                },
                { elementType: ElementType.TEXT, textElement: { content: "你好" } },
            ],
        });

        const ctx = await enrichment.messageContext(msg);
        const arrayEvent = toOb11MessageEvent(msg, "10000", messageUnique, "array", ctx);
        const stringEvent = toOb11MessageEvent(msg, "10000", messageUnique, "string", ctx);

        expect(arrayEvent.message).toEqual([{ type: "text", data: { text: "你好" } }]);
        expect(stringEvent.message).toBe("你好");
        expect(arrayEvent.raw_message).not.toContain("CQ:reply");
    });

    it("get_msg 返回含未登记引用的消息时，同步幂等分配 reply 的 OB11 ID", async () => {
        const messageUnique = new MessageUnique();
        const peer: Peer = { chatType: ChatType.GROUP, peerUid: "661952433" };
        const targetOb11Id = messageUnique.alloc("74100500", peer);
        const targetMsg = makeGroupMsg({
            msgId: "74100500",
            elements: [
                {
                    elementType: ElementType.REPLY,
                    replyElement: {
                        replayMsgId: "0",
                        sourceMsgIdInRecords: "74100499",
                    },
                },
                { elementType: ElementType.TEXT, textElement: { content: "二级引用" } },
            ],
        });
        const api = {
            messageUnique,
            msgApi: {
                fetchMsgsByMsgId: vi.fn().mockResolvedValue([targetMsg]),
                fetchMessages: vi.fn().mockResolvedValue([]),
            },
            uidToUin: vi.fn().mockResolvedValue(new Map()),
            groupMemberRole: vi.fn().mockResolvedValue("member"),
            groupMemberRoles: vi.fn().mockResolvedValue(new Map()),
        } as unknown as OneBotApi;

        const getMsgAction = createHistoryActions(api).find((a) => a.name === "get_msg");
        expect(getMsgAction).toBeDefined();
        const result = await getMsgAction?.handle({ message_id: targetOb11Id });
        expect(result?.status).toBe("ok");
        const info = result?.status === "ok" ? (result.data as OB11MessageInfo) : undefined;
        const replySeg = info?.message[0];
        expect(replySeg?.type).toBe("reply");
        const replyId = replySeg?.type === "reply" ? String(replySeg.data.id) : "";
        expect(replyId).not.toBe("0");
        expect(resolveMsgIdAndPeer(replyId, messageUnique).msgId).toBe("74100499");
    });

    it("原消息已登记且引用带漂移 replayMsgId + 相同 replayMsgSeq → 复用原 ID 且 get_msg 返回图片段", async () => {
        const messageUnique = new MessageUnique();
        const originalMsg = makeGroupMsg({
            msgId: "74100007",
            msgSeq: "42",
            elements: [
                {
                    elementType: ElementType.PIC,
                    picElement: {
                        fileName: "cat.png",
                        md5HexStr: "0123456789abcdef0123456789abcdef",
                        originImageUrl: "https://example.invalid/cat.png",
                    },
                },
            ],
        });
        const originalId = messageUnique.allocMessage(originalMsg);
        const fetchMessages = vi.fn().mockResolvedValue([]);
        const fetchMsgsByMsgId = vi.fn().mockImplementation((_peer: Peer, msgIds: string[]) => {
            return Promise.resolve(msgIds.includes("74100007") ? [originalMsg] : []);
        });
        const api = {
            messageUnique,
            msgApi: { fetchMessages, fetchMsgsByMsgId },
            uidToUin: vi.fn().mockResolvedValue(new Map()),
            groupMemberRole: vi.fn().mockResolvedValue("member"),
            groupMemberRoles: vi.fn().mockResolvedValue(new Map()),
        } as unknown as OneBotApi;
        const enrichment = new Ob11Enrichment({ api });

        const replyMsg = makeGroupMsg({
            msgId: "74100008",
            msgSeq: "43",
            elements: [
                {
                    elementType: ElementType.REPLY,
                    replyElement: {
                        replayMsgId: "79999999",
                        replayMsgSeq: "42",
                    },
                },
                { elementType: ElementType.TEXT, textElement: { content: "看看这张图" } },
            ],
        });

        const ctx = await enrichment.messageContext(replyMsg);
        const event = toOb11MessageEvent(replyMsg, "10000", messageUnique, "array", ctx);
        const segments = Array.isArray(event.message) ? event.message : [];

        // 直接命中本地 seq 索引，无需拉取近段历史，且复用原消息 ID
        expect(fetchMessages).not.toHaveBeenCalled();
        expect(segments[0]).toEqual({ type: "reply", data: { id: String(originalId) } });
        expect(messageUnique.getMessageId("79999999")).toBeUndefined();

        const getMsgAction = createHistoryActions(api).find((a) => a.name === "get_msg");
        const result = await getMsgAction?.handle({ message_id: originalId });
        expect(result?.status).toBe("ok");
        const info = result?.status === "ok" ? (result.data as OB11MessageInfo) : undefined;
        expect(info?.message.some((seg) => seg.type === "image")).toBe(true);
    });

    it("原消息未登记且引用带漂移 replayMsgId + replayMsgSeq → 按同会话近段历史校准真实 msgId", async () => {
        const originalMsg = makeGroupMsg({
            msgId: "74100007",
            msgSeq: "42",
            elements: [{ elementType: ElementType.TEXT, textElement: { content: "原消息正文" } }],
        });
        const otherGroupMsg = makeGroupMsg({
            peerUid: "999999999",
            peerUin: "999999999",
            msgId: "88888888",
            msgSeq: "42",
            elements: [{ elementType: ElementType.TEXT, textElement: { content: "他群干扰" } }],
        });
        const fetchMessages = vi.fn().mockResolvedValue([otherGroupMsg, originalMsg]);
        const { enrichment, messageUnique } = makeEnrichment({ fetchMessages });

        const replyMsg = makeGroupMsg({
            msgId: "74100008",
            msgSeq: "43",
            elements: [
                {
                    elementType: ElementType.REPLY,
                    replyElement: {
                        replayMsgId: "79999999",
                        replayMsgSeq: "42",
                    },
                },
                { elementType: ElementType.TEXT, textElement: { content: "回复重启前消息" } },
            ],
        });

        const ctx = await enrichment.messageContext(replyMsg);
        const event = toOb11MessageEvent(replyMsg, "10000", messageUnique, "array", ctx);
        const segments = Array.isArray(event.message) ? event.message : [];
        const replyId = segments[0]?.type === "reply" ? String(segments[0].data.id) : "";

        expect(fetchMessages).toHaveBeenCalledTimes(1);
        expect(resolveMsgIdAndPeer(replyId, messageUnique)).toEqual({
            msgId: "74100007",
            peer: { chatType: ChatType.GROUP, peerUid: "661952433" },
        });
        expect(messageUnique.getMessageId("79999999")).toBeUndefined();
    });

    it("get_msg 读回时校验会话与目标 msgId，错位消息返回 102", async () => {
        const messageUnique = new MessageUnique();
        const peer: Peer = { chatType: ChatType.GROUP, peerUid: "661952433" };
        const ob11Id = messageUnique.alloc("74100600", peer);
        const wrongMsg = makeGroupMsg({
            peerUid: "111111111",
            peerUin: "111111111",
            msgId: "74100600",
            elements: [],
        });
        const api = {
            messageUnique,
            msgApi: {
                fetchMsgsByMsgId: vi.fn().mockResolvedValue([wrongMsg]),
                fetchMessages: vi.fn().mockResolvedValue([]),
            },
            uidToUin: vi.fn().mockResolvedValue(new Map()),
            groupMemberRole: vi.fn().mockResolvedValue("member"),
            groupMemberRoles: vi.fn().mockResolvedValue(new Map()),
        } as unknown as OneBotApi;

        const getMsgAction = createHistoryActions(api).find((a) => a.name === "get_msg");
        const result = await getMsgAction?.handle({ message_id: ob11Id });
        expect(result).toMatchObject({ status: "failed", retcode: 102 });
    });

    it("get_group_msg_history 中带漂移 replayMsgId 的引用复用同会话 seq 原消息 ID", async () => {
        const messageUnique = new MessageUnique();
        const originalMsg = makeGroupMsg({
            msgId: "74100701",
            msgSeq: "71",
            elements: [{ elementType: ElementType.TEXT, textElement: { content: "原文" } }],
        });
        const replyMsg = makeGroupMsg({
            msgId: "74100702",
            msgSeq: "72",
            elements: [
                {
                    elementType: ElementType.REPLY,
                    replyElement: {
                        replayMsgId: "79999971",
                        replayMsgSeq: "71",
                    },
                },
                { elementType: ElementType.TEXT, textElement: { content: "历史引用" } },
            ],
        });
        const api = {
            messageUnique,
            msgApi: {
                fetchMsgsByMsgId: vi.fn().mockResolvedValue([]),
                fetchMessages: vi.fn().mockResolvedValue([replyMsg, originalMsg]),
            },
            uidToUin: vi.fn().mockResolvedValue(new Map()),
            groupMemberRole: vi.fn().mockResolvedValue("member"),
            groupMemberRoles: vi.fn().mockResolvedValue(new Map()),
        } as unknown as OneBotApi;

        const historyAction = createHistoryActions(api).find(
            (a) => a.name === "get_group_msg_history",
        );
        const result = await historyAction?.handle({ group_id: 661952433, count: 2 });
        expect(result?.status).toBe("ok");
        const data =
            result?.status === "ok" ? (result.data as { messages: OB11MessageInfo[] }) : undefined;
        const origInfo = data?.messages.find((m) => m.message_seq === 71);
        const replyInfo = data?.messages.find((m) => m.message_seq === 72);
        expect(origInfo).toBeDefined();
        expect(replyInfo?.message[0]).toEqual({
            type: "reply",
            data: { id: String(origInfo?.message_id) },
        });
        expect(messageUnique.getMessageId("79999971")).toBeUndefined();
    });
});
