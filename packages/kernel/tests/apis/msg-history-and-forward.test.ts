import { describe, expect, it } from "vitest";
import { fetchForwardMessage, sendForwardMessage } from "../../src/apis/msg/forward.js";
import { fetchMessages, fetchSingleMsg } from "../../src/apis/msg/queries.js";
import { NTEventChannel } from "../../src/infra/event-channel.js";
import { toCanonicalElements } from "../../src/native/message-codec.js";
import {
    ChatType,
    ElementType,
    type MsgListener,
    type NodeIKernelMsgService,
    type Peer,
    type RawMessage,
} from "../../src/types/index.js";

function makeMsg(overrides: Partial<RawMessage> = {}): RawMessage {
    return {
        msgId: "7790001",
        msgSeq: "100",
        msgTime: "1796500000",
        msgType: 2,
        chatType: ChatType.GROUP,
        peerUid: "1101729931",
        peerUin: "1101729931",
        peerName: "test-group",
        senderUid: "u_bot",
        senderUin: "3567141148",
        sendNickName: "bot",
        sendStatus: 2,
        elements: [],
        ...overrides,
    };
}

function makeMultimsgArk(resid: string): string {
    return JSON.stringify({
        app: "com.tencent.multimsg",
        desc: "[聊天记录]",
        meta: {
            detail: {
                news: [{ text: "bot: hello" }],
                resid,
                source: "群聊的聊天记录",
                summary: "查看1条转发消息",
            },
        },
    });
}

describe("P0-1: fetchMessages 与 fetchSingleMsg", () => {
    it("getMsgs 传 queryOrder=true 并将原生升序归一化为新→旧降序", async () => {
        const calls: [Peer, string, number, boolean][] = [];
        const service = {
            getMsgs: async (peer: Peer, msgId: string, count: number, queryOrder: boolean) => {
                calls.push([peer, msgId, count, queryOrder]);
                return {
                    result: 0,
                    errMsg: "",
                    msgList: [
                        makeMsg({ msgId: "m1", msgSeq: "239" }),
                        makeMsg({ msgId: "m2", msgSeq: "240" }),
                        makeMsg({ msgId: "m3", msgSeq: "241" }),
                    ],
                };
            },
        } as unknown as NodeIKernelMsgService;
        const peer: Peer = { chatType: ChatType.GROUP, peerUid: "1101729931" };
        const msgs = await fetchMessages(service, peer, { count: 3 });
        expect(calls).toEqual([[peer, "", 3, true]]);
        expect(msgs.map((m) => m.msgSeq)).toEqual(["241", "240", "239"]);
    });

    it("fetchSingleMsg 按 msgSeq 直查单条消息", async () => {
        const service = {
            getSingleMsg: async (_peer: Peer, seq: string) => ({
                result: 0,
                errMsg: "",
                msgList: seq === "234" ? [makeMsg({ msgId: "m234", msgSeq: "234" })] : [],
            }),
        } as unknown as NodeIKernelMsgService;
        const peer: Peer = { chatType: ChatType.GROUP, peerUid: "1101729931" };
        const hit = await fetchSingleMsg(service, peer, "234");
        expect(hit?.msgId).toBe("m234");
        expect(await fetchSingleMsg(service, peer, "999")).toBeUndefined();
    });
});

describe("P2-1: 合并转发编码、发送与回查", () => {
    it("toCanonicalElements 将 ARK com.tencent.multimsg 含 resid 解码为 forward", () => {
        const msg = makeMsg({
            elements: [
                {
                    elementType: ElementType.ARK,
                    arkElement: { bytesData: makeMultimsgArk("res_abc_123") },
                },
            ],
        });
        expect(toCanonicalElements(msg)).toEqual([
            { type: "forward", messageIds: ["res_abc_123"] },
        ]);
    });

    it("toCanonicalElements 同时出现 MULTI_FORWARD 与空 resid ARK 时抑制冗余 json 段", () => {
        const msg = makeMsg({
            elements: [
                {
                    elementType: ElementType.MULTI_FORWARD,
                    multiForwardMsgElement: {
                        resId: "res_mf_999",
                        fileName: "MultiMsg",
                        xmlContent: "",
                    },
                },
                {
                    elementType: ElementType.ARK,
                    arkElement: { bytesData: makeMultimsgArk("") },
                },
            ],
        });
        expect(toCanonicalElements(msg)).toEqual([{ type: "forward", messageIds: ["res_mf_999"] }]);
    });

    it("toCanonicalElements 保留普通 ARK 卡片为 json", () => {
        const raw = JSON.stringify({ app: "com.tencent.miniapp_01", desc: "demo" });
        const msg = makeMsg({
            elements: [{ elementType: ElementType.ARK, arkElement: { bytesData: raw } }],
        });
        expect(toCanonicalElements(msg)).toEqual([{ type: "json", raw }]);
    });

    it("sendForwardMessage 优先走 multiForwardMsgWithComment 并通过事件回填真实 msgId", async () => {
        const channel = new NTEventChannel<MsgListener, "Msg">("Msg");
        const peer: Peer = { chatType: ChatType.GROUP, peerUid: "1101729931" };
        let calledWith = 0;
        const service = {
            multiForwardMsgWithComment: async (msgInfos: Array<{ msgId: string }>) => {
                calledWith = msgInfos.length;
                queueMicrotask(() => {
                    channel.emit("Msg/onMsgInfoListUpdate", [
                        makeMsg({
                            msgId: "7790270711841788091",
                            sendStatus: 2,
                            elements: [
                                {
                                    elementType: ElementType.ARK,
                                    arkElement: { bytesData: makeMultimsgArk("res_live_1") },
                                },
                            ],
                        }),
                    ]);
                });
                return { result: 0, errMsg: "success" };
            },
        } as unknown as NodeIKernelMsgService;

        const res = await sendForwardMessage(service, peer, peer, ["m1", "m2"], channel);
        expect(calledWith).toBe(2);
        expect(res).toEqual({ msgId: "7790270711841788091" });
    });

    it("sendForwardMessage 透传 senderShowNames 到 multiForwardMsgWithComment", async () => {
        const channel = new NTEventChannel<MsgListener, "Msg">("Msg");
        const srcPeer: Peer = { chatType: ChatType.C2C, peerUid: "u_self" };
        const dstPeer: Peer = { chatType: ChatType.GROUP, peerUid: "1101729931" };
        let receivedInfos: Array<{ msgId: string; senderShowName: string }> = [];
        const service = {
            multiForwardMsgWithComment: async (
                msgInfos: Array<{ msgId: string; senderShowName: string }>,
            ) => {
                receivedInfos = msgInfos;
                queueMicrotask(() => {
                    channel.emit("Msg/onMsgInfoListUpdate", [
                        makeMsg({
                            msgId: "7790270711841788092",
                            sendStatus: 2,
                            elements: [
                                {
                                    elementType: ElementType.ARK,
                                    arkElement: { bytesData: makeMultimsgArk("res_live_2") },
                                },
                            ],
                        }),
                    ]);
                });
                return { result: 0, errMsg: "success" };
            },
        } as unknown as NodeIKernelMsgService;

        const res = await sendForwardMessage(service, dstPeer, srcPeer, ["m1", "m2"], channel, {
            senderShowNames: ["ci-bot"],
        });
        expect(receivedInfos).toEqual([
            { msgId: "m1", senderShowName: "ci-bot" },
            { msgId: "m2", senderShowName: "" },
        ]);
        expect(res).toEqual({ msgId: "7790270711841788092" });
    });

    it("fetchForwardMessage 识别 ARK multimsg 并以 (peer, msgId, msgId) 调用 getMultiMsg", async () => {
        const peer: Peer = { chatType: ChatType.GROUP, peerUid: "1101729931" };
        const multiCalls: [Peer, string, string][] = [];
        const service = {
            getMsgsByMsgId: async () => ({
                result: 0,
                errMsg: "",
                msgList: [
                    makeMsg({
                        msgId: "fwd_root_1",
                        elements: [
                            {
                                elementType: ElementType.ARK,
                                arkElement: { bytesData: makeMultimsgArk("res_live_1") },
                            },
                        ],
                    }),
                ],
            }),
            getMultiMsg: async (p: Peer, rootId: string, parentId: string) => {
                multiCalls.push([p, rootId, parentId]);
                return {
                    result: 0,
                    errMsg: "",
                    msgList: [
                        makeMsg({
                            msgId: "child_1",
                            elements: [
                                { elementType: ElementType.TEXT, textElement: { content: "hi" } },
                            ],
                        }),
                    ],
                };
            },
        } as unknown as NodeIKernelMsgService;

        const msgs = await fetchForwardMessage(service, peer, "fwd_root_1");
        expect(multiCalls).toEqual([[peer, "fwd_root_1", "fwd_root_1"]]);
        expect(msgs).toHaveLength(1);
        expect(msgs[0]?.msgId).toBe("child_1");
    });
});
