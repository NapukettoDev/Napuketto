import { ChatType, type RawMessage } from "@napuketto/kernel";
import { describe, expect, it } from "vitest";
import { MessageSeqIndex } from "../../src/milky/helper/state/seq-index.js";

function makeRawMessage(overrides: Partial<RawMessage> = {}): RawMessage {
    return {
        chatType: ChatType.GROUP,
        msgId: "msg-1",
        msgSeq: "100",
        msgTime: "1760000000",
        msgType: 2,
        peerUid: "10001",
        peerUin: "10001",
        peerName: "测试群",
        senderUid: "u_20002",
        senderUin: "20002",
        sendNickName: "发送者",
        elements: [],
        ...overrides,
    };
}

describe("MessageSeqIndex 合并转发索引登记", () => {
    it("record 支持登记 multiForwardMsgElement 的 resId", () => {
        const index = new MessageSeqIndex();
        index.record(
            makeRawMessage({
                msgId: "msg-multi-1",
                msgSeq: "101",
                elements: [
                    {
                        elementType: 16,
                        multiForwardMsgElement: {
                            resId: "res-multi-101",
                            fileName: "群聊的聊天记录",
                            xmlContent: "<msg/>",
                        },
                    },
                ],
            }),
        );

        expect(index.resolveForward("res-multi-101")).toEqual({
            chatType: ChatType.GROUP,
            peerUid: "10001",
            msgId: "msg-multi-1",
        });
        expect(index.resolveMsgId(ChatType.GROUP, "10001", 101)).toBe("msg-multi-1");
    });

    it("record 支持登记 com.tencent.multimsg ARK 卡片中的 resid（即使无 multiForwardMsgElement）", () => {
        const index = new MessageSeqIndex();
        index.record(
            makeRawMessage({
                chatType: ChatType.C2C,
                peerUid: "u_friend_1",
                peerUin: "30001",
                msgId: "msg-ark-1",
                msgSeq: "55",
                elements: [
                    {
                        elementType: 10,
                        arkElement: {
                            bytesData: JSON.stringify({
                                app: "com.tencent.multimsg",
                                meta: { detail: { resid: "  res-ark-55  " } },
                            }),
                        },
                    },
                ],
            }),
        );

        expect(index.resolveForward("res-ark-55")).toEqual({
            chatType: ChatType.C2C,
            peerUid: "u_friend_1",
            msgId: "msg-ark-1",
        });
        expect(index.resolveMsgId(ChatType.C2C, "u_friend_1", 55)).toBe("msg-ark-1");
    });

    it("普通 ARK 卡片、空 resid 或空 msgId 不登记转发索引", () => {
        const index = new MessageSeqIndex();
        index.record(
            makeRawMessage({
                msgId: "msg-normal-ark",
                elements: [
                    {
                        elementType: 10,
                        arkElement: {
                            bytesData: JSON.stringify({
                                app: "com.tencent.miniapp",
                                meta: { detail: { resid: "should-not-register" } },
                            }),
                        },
                    },
                    {
                        elementType: 10,
                        arkElement: {
                            bytesData: JSON.stringify({
                                app: "com.tencent.multimsg",
                                meta: { detail: { resid: "   " } },
                            }),
                        },
                    },
                ],
            }),
        );
        index.record(
            makeRawMessage({
                msgId: "",
                elements: [
                    {
                        elementType: 10,
                        arkElement: {
                            bytesData: JSON.stringify({
                                app: "com.tencent.multimsg",
                                meta: { detail: { resid: "res-empty-msgid" } },
                            }),
                        },
                    },
                ],
            }),
        );

        expect(index.resolveForward("should-not-register")).toBeUndefined();
        expect(index.resolveForward("   ")).toBeUndefined();
        expect(index.resolveForward("res-empty-msgid")).toBeUndefined();
    });

    it("同一消息同时携带两种转发元素时仍可正确登记", () => {
        const index = new MessageSeqIndex();
        index.record(
            makeRawMessage({
                msgId: "msg-both-1",
                elements: [
                    {
                        elementType: 10,
                        arkElement: {
                            bytesData: JSON.stringify({
                                app: "com.tencent.multimsg",
                                meta: { detail: { resid: "res-both-1" } },
                            }),
                        },
                    },
                    {
                        elementType: 16,
                        multiForwardMsgElement: {
                            resId: "res-both-1",
                            fileName: "合并转发",
                            xmlContent: "<msg/>",
                        },
                    },
                ],
            }),
        );

        expect(index.resolveForward("res-both-1")).toEqual({
            chatType: ChatType.GROUP,
            peerUid: "10001",
            msgId: "msg-both-1",
        });
    });
});
