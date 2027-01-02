import {
    type CanonicalElement,
    ChatType,
    ElementType,
    type Peer,
    type RawMessage,
    type SendForwardMessageOptions,
} from "@napuketto/kernel";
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

interface CustomForwardHarnessOptions {
    selfUid?: string;
    selfUin?: string;
    uinMap?: ReadonlyMap<string, string>;
    failSendOnPeer?: (peer: Peer) => boolean;
    failForwardFromPeer?: (sourcePeer: Peer) => boolean;
    failRecall?: boolean;
}

function createCustomForwardHarness(opts: CustomForwardHarnessOptions = {}) {
    const unique = new MessageUnique();
    const sentMessages: Array<{ peer: Peer; elements: CanonicalElement[]; msgId: string }> = [];
    const forwardCalls: Array<{
        target: Peer;
        sourcePeer: Peer;
        srcMsgIds: string[];
        options: SendForwardMessageOptions | undefined;
    }> = [];
    const recallCalls: Array<{ peer: Peer; msgIds: string[] }> = [];
    let seq = 0;

    const api = {
        messageUnique: unique,
        selfUid: opts.selfUid,
        selfUin: opts.selfUin ?? "",
        uinToUid: async (uins: string[]) => {
            const out = new Map<string, string>();
            for (const uin of uins) {
                const hit = opts.uinMap?.get(uin);
                if (hit !== undefined) {
                    out.set(uin, hit);
                }
            }
            return out;
        },
        msgApi: {
            sendMessage: async (peer: Peer, elements: CanonicalElement[]) => {
                if (opts.failSendOnPeer?.(peer) === true) {
                    throw new Error(`sendMessage blocked on ${peer.peerUid}`);
                }
                seq += 1;
                const msgId = `tmp_${seq}`;
                sentMessages.push({ peer, elements, msgId });
                return { msgId };
            },
            sendForwardMessage: async (
                target: Peer,
                sourcePeer: Peer,
                srcMsgIds: string[],
                options?: SendForwardMessageOptions,
            ) => {
                forwardCalls.push({ target, sourcePeer, srcMsgIds: [...srcMsgIds], options });
                if (opts.failForwardFromPeer?.(sourcePeer) === true) {
                    throw new Error(`forward blocked from ${sourcePeer.peerUid}`);
                }
                return { msgId: "fwd_custom_1" };
            },
            recallMessage: async (peer: Peer, msgIds: string[]) => {
                recallCalls.push({ peer, msgIds: [...msgIds] });
                if (opts.failRecall === true) {
                    throw new Error("recall failed");
                }
            },
        },
    } as unknown as OneBotApi;

    const actions = createForwardActions(api);
    const getAction = (name: string) => {
        const found = actions.find((a) => a.name === name);
        if (found === undefined) {
            throw new Error(`missing action ${name}`);
        }
        return found;
    };

    return { api, unique, sentMessages, forwardCalls, recallCalls, getAction };
}

describe("OB11 自定义合并转发（node.data.content）", () => {
    it("群聊支持多节点 content 与 Koishi 兼容字段（uin/name/time），优先经自聊中转并撤回临时消息", async () => {
        const { unique, sentMessages, forwardCalls, recallCalls, getAction } =
            createCustomForwardHarness({ selfUid: "u_self" });
        const action = getAction("send_group_forward_msg");

        const res = await action.handle({
            group_id: 123456,
            messages: [
                {
                    type: "node",
                    data: {
                        name: "ci-bot",
                        uin: "10001",
                        content: [{ type: "text", data: { text: "CI passed" } }],
                        time: "1700000000",
                    },
                },
                {
                    type: "node",
                    data: {
                        nickname: "release-bot",
                        user_id: 10002,
                        content: [{ type: "text", data: { text: "Release v1.1" } }],
                    },
                },
            ],
        });

        const selfPeer: Peer = { chatType: ChatType.C2C, peerUid: "u_self" };
        const groupPeer: Peer = { chatType: ChatType.GROUP, peerUid: "123456" };

        expect(res).toMatchObject({ status: "ok", retcode: 0, data: { message_id: 1 } });
        expect(unique.getMsgId(1)).toBe("fwd_custom_1");
        expect(unique.getPeer("fwd_custom_1")).toEqual(groupPeer);
        expect(sentMessages).toEqual([
            { peer: selfPeer, elements: [{ type: "text", text: "CI passed" }], msgId: "tmp_1" },
            { peer: selfPeer, elements: [{ type: "text", text: "Release v1.1" }], msgId: "tmp_2" },
        ]);
        expect(forwardCalls).toEqual([
            {
                target: groupPeer,
                sourcePeer: selfPeer,
                srcMsgIds: ["tmp_1", "tmp_2"],
                options: { senderShowNames: ["ci-bot", "release-bot"] },
            },
        ]);
        expect(recallCalls).toEqual([{ peer: selfPeer, msgIds: ["tmp_1", "tmp_2"] }]);
    });

    it("私聊支持字符串 content 与 OB11 标准字段（user_id/nickname），且撤回失败不影响返回成功", async () => {
        const { sentMessages, forwardCalls, recallCalls, getAction } = createCustomForwardHarness({
            selfUid: "u_self",
            uinMap: new Map([["20001", "u_friend_1"]]),
            failRecall: true,
        });
        const action = getAction("send_private_forward_msg");

        const res = await action.handle({
            user_id: 20001,
            messages: [
                {
                    type: "node",
                    data: {
                        user_id: "10001",
                        nickname: "Alice",
                        content: "build ok",
                    },
                },
            ],
        });

        const selfPeer: Peer = { chatType: ChatType.C2C, peerUid: "u_self" };
        const friendPeer: Peer = { chatType: ChatType.C2C, peerUid: "u_friend_1" };

        expect(res).toMatchObject({ status: "ok", retcode: 0, data: { message_id: 1 } });
        expect(sentMessages).toEqual([
            { peer: selfPeer, elements: [{ type: "text", text: "build ok" }], msgId: "tmp_1" },
        ]);
        expect(forwardCalls).toEqual([
            {
                target: friendPeer,
                sourcePeer: selfPeer,
                srcMsgIds: ["tmp_1"],
                options: { senderShowNames: ["Alice"] },
            },
        ]);
        expect(recallCalls).toEqual([{ peer: selfPeer, msgIds: ["tmp_1"] }]);
    });

    it("自聊中转失败时自动清理自聊临时消息并回退目标会话中转", async () => {
        const selfPeer: Peer = { chatType: ChatType.C2C, peerUid: "u_self" };
        const groupPeer: Peer = { chatType: ChatType.GROUP, peerUid: "123456" };
        const { sentMessages, forwardCalls, recallCalls, getAction } = createCustomForwardHarness({
            selfUid: "u_self",
            failForwardFromPeer: (peer) => peer.peerUid === "u_self",
        });
        const action = getAction("send_group_forward_msg");

        const res = await action.handle({
            group_id: 123456,
            messages: [
                {
                    type: "node",
                    data: {
                        name: "ci-bot",
                        content: [{ type: "text", data: { text: "fallback" } }],
                    },
                },
            ],
        });

        expect(res).toMatchObject({ status: "ok", retcode: 0, data: { message_id: 1 } });
        expect(sentMessages.map((m) => [m.peer, m.msgId])).toEqual([
            [selfPeer, "tmp_1"],
            [groupPeer, "tmp_2"],
        ]);
        expect(forwardCalls.map((c) => [c.sourcePeer, c.srcMsgIds])).toEqual([
            [selfPeer, ["tmp_1"]],
            [groupPeer, ["tmp_2"]],
        ]);
        expect(recallCalls).toEqual([
            { peer: selfPeer, msgIds: ["tmp_1"] },
            { peer: groupPeer, msgIds: ["tmp_2"] },
        ]);
    });

    it("拒绝空 content、嵌套 forward、节点同含 id/content、混用节点以及后置非法段（不发临时消息）", async () => {
        const { unique, sentMessages, forwardCalls, getAction } = createCustomForwardHarness({
            selfUid: "u_self",
        });
        const groupPeer: Peer = { chatType: ChatType.GROUP, peerUid: "123456" };
        const refId = unique.alloc("existing_msg_1", groupPeer);
        const action = getAction("send_group_forward_msg");

        const cases: unknown[][] = [
            [{ type: "node", data: { content: [] } }],
            [{ type: "node", data: { content: "   " } }],
            [{ type: "node", data: { content: [{ type: "forward", data: { id: "res_1" } }] } }],
            [
                {
                    type: "node",
                    data: { id: refId, content: [{ type: "text", data: { text: "x" } }] },
                },
            ],
            [
                { type: "node", data: { id: refId } },
                { type: "node", data: { content: [{ type: "text", data: { text: "x" } }] } },
            ],
            [
                { type: "node", data: { content: [{ type: "text", data: { text: "valid" } }] } },
                { type: "node", data: { content: [{ type: "unknown_seg", data: {} }] } },
            ],
        ];

        for (const messages of cases) {
            const res = await action.handle({ group_id: 123456, messages });
            expect(res).toMatchObject({ status: "failed", retcode: 105 });
        }
        expect(sentMessages).toHaveLength(0);
        expect(forwardCalls).toHaveLength(0);
    });
});
