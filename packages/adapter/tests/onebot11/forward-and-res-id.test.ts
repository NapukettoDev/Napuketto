import { ChatType, ElementType, type Peer, type RawMessage } from "@napuketto/kernel";
import { describe, expect, it } from "vitest";
import { createForwardActions } from "../../src/onebot11/action/message/forward.js";
import type { OneBotApi } from "../../src/onebot11/api/onebot-api.js";
import { toOb11MessageInfo } from "../../src/onebot11/helper/index.js";
import { MessageUnique } from "../../src/onebot11/helper/message-unique.js";

function makeForwardMsg(msgId: string, resId: string): RawMessage {
    return {
        msgId,
        msgSeq: "244",
        msgTime: "1796533745",
        msgType: 11,
        chatType: ChatType.GROUP,
        peerUid: "1101729931",
        peerUin: "1101729931",
        peerName: "test-group",
        senderUid: "u_bot",
        senderUin: "3567141148",
        sendNickName: "bot",
        sendStatus: 2,
        elements: [
            {
                elementType: ElementType.ARK,
                arkElement: {
                    bytesData: JSON.stringify({
                        app: "com.tencent.multimsg",
                        desc: "[聊天记录]",
                        meta: {
                            detail: {
                                news: [{ text: "bot: hello" }],
                                resid: resId,
                                source: "群聊的聊天记录",
                                summary: "查看1条转发消息",
                            },
                        },
                    }),
                },
            },
        ],
    };
}

describe("OB11 合并转发 resId 映射与 get_forward_msg 联动", () => {
    it("toOb11MessageInfo 输出 forward 段并登记 resId，get_forward_msg 同时支持 resId 与 message_id", async () => {
        const unique = new MessageUnique();
        const fwdMsg = makeForwardMsg("7790270711841788091", "res_ob11_xyz");
        const info = toOb11MessageInfo(fwdMsg, unique);

        expect(info.message).toEqual([{ type: "forward", data: { id: "res_ob11_xyz" } }]);
        expect(unique.resolveForward("res_ob11_xyz")).toEqual({
            msgId: "7790270711841788091",
            peer: { chatType: ChatType.GROUP, peerUid: "1101729931" },
        });

        const fetchCalls: [Peer, string][] = [];
        const api = {
            messageUnique: unique,
            uinToUid: async () => new Map<string, string>(),
            msgApi: {
                fetchForwardMessage: async (peer: Peer, msgId: string) => {
                    fetchCalls.push([peer, msgId]);
                    return [
                        {
                            msgId: "child_1",
                            msgSeq: "1",
                            msgTime: "1796533700",
                            msgType: 2,
                            chatType: ChatType.GROUP,
                            peerUid: "1101729931",
                            peerUin: "1101729931",
                            peerName: "test-group",
                            senderUid: "u_bot",
                            senderUin: "3567141148",
                            sendNickName: "bot",
                            sendStatus: 2,
                            elements: [
                                {
                                    elementType: ElementType.TEXT,
                                    textElement: { content: "[QA] fwd source 1" },
                                },
                            ],
                        },
                    ];
                },
            },
        } as unknown as OneBotApi;

        const actions = createForwardActions(api);
        const getFwd = actions.find((a) => a.name === "get_forward_msg");
        expect(getFwd).toBeDefined();

        const byResId = await getFwd?.handle({ id: "res_ob11_xyz" });
        const byMsgId = await getFwd?.handle({ message_id: info.message_id });

        expect(fetchCalls).toEqual([
            [{ chatType: ChatType.GROUP, peerUid: "1101729931" }, "7790270711841788091"],
            [{ chatType: ChatType.GROUP, peerUid: "1101729931" }, "7790270711841788091"],
        ]);
        expect(byResId).toMatchObject({
            status: "ok",
            retcode: 0,
            data: {
                messages: [{ message: [{ type: "text", data: { text: "[QA] fwd source 1" } }] }],
            },
        });
        expect(byMsgId).toMatchObject({
            status: "ok",
            retcode: 0,
            data: {
                messages: [{ message: [{ type: "text", data: { text: "[QA] fwd source 1" } }] }],
            },
        });
    });
});
