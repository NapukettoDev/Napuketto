import {
    ChatType,
    GroupApi,
    type GroupListener,
    type GroupMember,
    MsgApi,
    type NodeIKernelGroupService,
    type NodeIKernelMsgService,
    type NodeIQQNTWrapperSession,
    NTEventChannel,
    type RawMessage,
} from "@napuketto/kernel";
import { describe, expect, it } from "vitest";
import { createMilkyActionRegistry } from "../../src/milky/action/index.js";
import { MilkyApi, type MilkyApiOptions } from "../../src/milky/api.js";
import { MilkyEnrichment } from "../../src/milky/enrichment.js";
import { MessageSeqIndex } from "../../src/milky/helper/state/seq-index.js";
import { MilkyInboundMessage } from "../../src/milky/inbound/message.js";
import { stub } from "../internal/stub.js";

const GROUP = "10001";
const FRIEND_UID = "u_friend_30001";
const FRIEND_UIN = "30001";

function forwardRawMessage(options: {
    chatType?: ChatType;
    peerUid?: string;
    peerUin?: string;
    msgId: string;
    msgSeq: number;
    resId: string;
    title: string;
    senderUid?: string;
    senderUin?: string;
}): RawMessage {
    const chatType = options.chatType ?? ChatType.GROUP;
    return {
        chatType,
        msgId: options.msgId,
        msgSeq: String(options.msgSeq),
        msgTime: "1760000000",
        msgType: 2,
        peerUid: options.peerUid ?? GROUP,
        peerUin: options.peerUin ?? GROUP,
        peerName: chatType === ChatType.GROUP ? "转发测试群" : "好友A",
        senderUid: options.senderUid ?? "u_20002",
        senderUin: options.senderUin ?? "20002",
        sendNickName: "发送者",
        elements: [
            {
                elementType: 16,
                multiForwardMsgElement: {
                    resId: options.resId,
                    fileName: options.title,
                    xmlContent: "<msg/>",
                },
            },
        ],
    };
}

function arkForwardRawMessage(options: {
    chatType?: ChatType;
    peerUid?: string;
    peerUin?: string;
    msgId: string;
    msgSeq: number;
    resId: string;
    senderUid?: string;
    senderUin?: string;
}): RawMessage {
    const base = forwardRawMessage({ ...options, title: "" });
    return {
        ...base,
        elements: [
            {
                elementType: 10,
                arkElement: {
                    bytesData: JSON.stringify({
                        app: "com.tencent.multimsg",
                        meta: { detail: { resid: options.resId } },
                    }),
                },
            },
        ],
    };
}

function textRawMessage(options: {
    chatType?: ChatType;
    peerUid?: string;
    peerUin?: string;
    msgId: string;
    msgSeq: number;
    senderUid?: string;
    senderUin?: string;
    text: string;
}): RawMessage {
    return {
        chatType: options.chatType ?? ChatType.GROUP,
        msgId: options.msgId,
        msgSeq: String(options.msgSeq),
        msgTime: "1760000100",
        msgType: 2,
        peerUid: options.peerUid ?? GROUP,
        peerUin: options.peerUin ?? GROUP,
        peerName: "转发测试群",
        senderUid: options.senderUid ?? "u_20003",
        senderUin: options.senderUin ?? "20003",
        sendNickName: "子消息发送者",
        elements: [{ elementType: 1, textElement: { content: options.text } }],
    };
}

function createHarness(options: {
    historyMessages?: RawMessage[];
    storedMessages?: RawMessage[];
    multiMsgMap?: Map<string, RawMessage[]>;
}) {
    const history = options.historyMessages ?? [];
    const stored = options.storedMessages ?? history;
    const multiMsgMap = options.multiMsgMap ?? new Map<string, RawMessage[]>();
    const channel = new NTEventChannel<GroupListener, "Group">("Group");
    const members: GroupMember[] = [
        { uid: "u_20002", uin: "20002", nick: "发送者" },
        { uid: "u_20003", uin: "20003", nick: "子消息发送者" },
    ];
    const session = stub<NodeIQQNTWrapperSession>({
        getGroupService: () =>
            stub<NodeIKernelGroupService>({
                getGroupList: async () => ({ result: 0, errMsg: "" }),
                getGroupDetailInfo: async () => ({
                    result: 0,
                    errMsg: "",
                    groupInfo: {
                        groupCode: GROUP,
                        groupName: "转发测试群",
                        memberNum: 2,
                        maxMemberNum: 200,
                        groupCreateTime: 1700000000,
                    },
                }),
                getAllMemberList: async () => ({
                    errCode: 0,
                    errMsg: "",
                    result: {
                        ids: members.map(({ uid }, index) => ({ uid, index })),
                        finish: true,
                        hasRobot: false,
                        infos: new Map(members.map((member) => [member.uid, member])),
                    },
                }),
                getUidByUins: async () => ({
                    errCode: 0,
                    errMsg: "",
                    uids: new Map([[FRIEND_UIN, FRIEND_UID]]),
                }),
            }),
        getMsgService: () =>
            stub<NodeIKernelMsgService>({
                sendMsg: async () => ({ result: 0, errMsg: "" }),
                recallMsg: async () => ({ result: 0, errMsg: "" }),
                getMsgs: async (peer, anchor, count) => {
                    const matched = history.filter(
                        (m) => m.chatType === peer.chatType && m.peerUid === peer.peerUid,
                    );
                    const index = matched.findIndex(({ msgId }) => msgId === anchor);
                    const start = anchor === "" ? 0 : index + 1;
                    return {
                        result: 0,
                        errMsg: "",
                        msgList: matched.slice(start, start + count),
                    };
                },
                getMsgsByMsgId: async (peer, ids) => ({
                    result: 0,
                    errMsg: "",
                    msgList: stored.filter(
                        (m) =>
                            m.chatType === peer.chatType &&
                            m.peerUid === peer.peerUid &&
                            ids.includes(m.msgId),
                    ),
                }),
                getMultiMsg: async (_, rootMsgId) => ({
                    result: 0,
                    errMsg: "",
                    msgList: multiMsgMap.get(rootMsgId) ?? [],
                }),
            }),
    });
    const seqIndex = new MessageSeqIndex();
    const groupApi = new GroupApi(session, { channel });
    const api = new MilkyApi(
        stub<MilkyApiOptions>({
            msgApi: new MsgApi(session),
            groupApi,
            self: { uin: "20001", nickname: "机器人" },
        }),
        seqIndex,
    );
    const registry = createMilkyActionRegistry({ api });
    const events: unknown[] = [];
    const inbound = new MilkyInboundMessage({
        api,
        seqIndex,
        broadcast: (event) => events.push(event),
        enrich: new MilkyEnrichment({ api }),
    });
    return {
        api,
        seqIndex,
        inbound,
        events,
        run: async (name: string, payload: unknown) => {
            const action = registry.get(name);
            if (action === undefined) throw new Error(`缺少动作 ${name}`);
            return action.handle(payload);
        },
    };
}

describe("Milky 合并转发查询与转发索引登记", () => {
    it("get_message 返回 forward 段并将 forward_id 登记到 seqIndex 供 get_forwarded_messages 解析", async () => {
        const fwdMsg = forwardRawMessage({
            msgId: "msg-fwd-get-1",
            msgSeq: 42,
            resId: "res-get-42",
            title: "群聊的聊天记录",
        });
        const { run, seqIndex } = createHarness({
            historyMessages: [fwdMsg],
            multiMsgMap: new Map([
                [
                    "msg-fwd-get-1",
                    [
                        textRawMessage({
                            msgId: "child-1",
                            msgSeq: 1,
                            text: "转发内第一条",
                        }),
                    ],
                ],
            ]),
        });
        // 模拟仅存在 seq -> msgId 映射（例如非入站/历史扫描直接命中 msgId）的场景
        seqIndex.record({ ...fwdMsg, elements: [] });
        expect(seqIndex.resolveForward("res-get-42")).toBeUndefined();

        const res = await run("get_message", {
            message_scene: "group",
            peer_id: Number(GROUP),
            message_seq: 42,
        });
        expect(res).toMatchObject({
            status: "ok",
            data: {
                message: {
                    message_scene: "group",
                    peer_id: Number(GROUP),
                    message_seq: 42,
                    segments: [
                        {
                            type: "forward",
                            data: {
                                forward_id: "res-get-42",
                                title: "群聊的聊天记录",
                                preview: [],
                                summary: "",
                            },
                        },
                    ],
                },
            },
        });
        expect(seqIndex.resolveForward("res-get-42")).toEqual({
            chatType: ChatType.GROUP,
            peerUid: GROUP,
            msgId: "msg-fwd-get-1",
        });

        const forwarded = await run("get_forwarded_messages", { forward_id: "res-get-42" });
        expect(forwarded).toMatchObject({
            status: "ok",
            data: {
                messages: [
                    {
                        message_seq: 1,
                        sender_name: "20003",
                        segments: [{ type: "text", data: { text: "转发内第一条" } }],
                    },
                ],
            },
        });
    });

    it("get_history_messages 返回 forward 段且自动登记 forward_id，随后可直接调用 get_forwarded_messages", async () => {
        const groupFwd = forwardRawMessage({
            msgId: "msg-hist-group-1",
            msgSeq: 88,
            resId: "res-hist-88",
            title: "历史合并转发",
        });
        const friendFwd = forwardRawMessage({
            chatType: ChatType.C2C,
            peerUid: FRIEND_UID,
            peerUin: FRIEND_UIN,
            senderUid: FRIEND_UID,
            senderUin: FRIEND_UIN,
            msgId: "msg-hist-friend-1",
            msgSeq: 12,
            resId: "res-hist-friend-12",
            title: "好友聊天记录",
        });
        const nestedFwd = forwardRawMessage({
            msgId: "child-nested-1",
            msgSeq: 2,
            resId: "res-nested-2",
            title: "嵌套聊天记录",
        });

        const { run, seqIndex } = createHarness({
            historyMessages: [groupFwd, friendFwd],
            storedMessages: [groupFwd, friendFwd, nestedFwd],
            multiMsgMap: new Map([
                [
                    "msg-hist-group-1",
                    [
                        textRawMessage({ msgId: "child-g-1", msgSeq: 1, text: "外层文本" }),
                        nestedFwd,
                    ],
                ],
                [
                    "msg-hist-friend-1",
                    [
                        textRawMessage({
                            chatType: ChatType.C2C,
                            peerUid: FRIEND_UID,
                            peerUin: FRIEND_UIN,
                            senderUid: FRIEND_UID,
                            senderUin: FRIEND_UIN,
                            msgId: "child-f-1",
                            msgSeq: 1,
                            text: "好友转发内容",
                        }),
                    ],
                ],
                [
                    "child-nested-1",
                    [textRawMessage({ msgId: "leaf-1", msgSeq: 1, text: "嵌套最内层" })],
                ],
            ]),
        });

        const groupHistory = await run("get_history_messages", {
            message_scene: "group",
            peer_id: Number(GROUP),
            limit: 10,
        });
        expect(groupHistory).toMatchObject({
            status: "ok",
            data: {
                messages: [
                    {
                        message_seq: 88,
                        segments: [
                            {
                                type: "forward",
                                data: {
                                    forward_id: "res-hist-88",
                                    title: "历史合并转发",
                                    preview: [],
                                    summary: "",
                                },
                            },
                        ],
                    },
                ],
            },
        });
        expect(seqIndex.resolveForward("res-hist-88")).toEqual({
            chatType: ChatType.GROUP,
            peerUid: GROUP,
            msgId: "msg-hist-group-1",
        });

        const outerForwarded = await run("get_forwarded_messages", { forward_id: "res-hist-88" });
        expect(outerForwarded).toMatchObject({
            status: "ok",
            data: {
                messages: [
                    {
                        message_seq: 1,
                        segments: [{ type: "text", data: { text: "外层文本" } }],
                    },
                    {
                        message_seq: 2,
                        segments: [
                            {
                                type: "forward",
                                data: {
                                    forward_id: "res-nested-2",
                                    title: "嵌套聊天记录",
                                },
                            },
                        ],
                    },
                ],
            },
        });
        const nestedForwarded = await run("get_forwarded_messages", { forward_id: "res-nested-2" });
        expect(nestedForwarded).toMatchObject({
            status: "ok",
            data: {
                messages: [
                    {
                        message_seq: 1,
                        segments: [{ type: "text", data: { text: "嵌套最内层" } }],
                    },
                ],
            },
        });

        const friendHistory = await run("get_history_messages", {
            message_scene: "friend",
            peer_id: Number(FRIEND_UIN),
            limit: 10,
        });
        expect(friendHistory).toMatchObject({
            status: "ok",
            data: {
                messages: [
                    {
                        message_seq: 12,
                        segments: [
                            {
                                type: "forward",
                                data: {
                                    forward_id: "res-hist-friend-12",
                                    title: "好友聊天记录",
                                },
                            },
                        ],
                    },
                ],
            },
        });
        const friendForwarded = await run("get_forwarded_messages", {
            forward_id: "res-hist-friend-12",
        });
        expect(friendForwarded).toMatchObject({
            status: "ok",
            data: {
                messages: [
                    {
                        message_seq: 1,
                        segments: [{ type: "text", data: { text: "好友转发内容" } }],
                    },
                ],
            },
        });
    });

    it("实时入站合并转发事件保持提取 forward 段并登记 seqIndex", async () => {
        const inboundMsg = forwardRawMessage({
            msgId: "msg-inbound-1",
            msgSeq: 101,
            resId: "res-inbound-101",
            title: "实时合并转发",
        });
        const { inbound, events, run } = createHarness({
            storedMessages: [inboundMsg],
            multiMsgMap: new Map([
                [
                    "msg-inbound-1",
                    [textRawMessage({ msgId: "in-child-1", msgSeq: 1, text: "实时子消息" })],
                ],
            ]),
        });

        await inbound.handle(inboundMsg);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            event_type: "message_receive",
            data: {
                message_seq: 101,
                segments: [
                    {
                        type: "forward",
                        data: {
                            forward_id: "res-inbound-101",
                            title: "实时合并转发",
                            preview: [],
                            summary: "",
                        },
                    },
                ],
            },
        });

        expect(
            await run("get_forwarded_messages", { forward_id: "res-inbound-101" }),
        ).toMatchObject({
            status: "ok",
            data: {
                messages: [
                    {
                        message_seq: 1,
                        segments: [{ type: "text", data: { text: "实时子消息" } }],
                    },
                ],
            },
        });
    });

    it("仅含 com.tencent.multimsg ARK 卡片时，get_message / get_history_messages / 入站均可解码并解析 get_forwarded_messages", async () => {
        const getMsg = arkForwardRawMessage({
            msgId: "msg-ark-get-1",
            msgSeq: 201,
            resId: "res-ark-201",
        });
        const histMsg = arkForwardRawMessage({
            msgId: "msg-ark-hist-1",
            msgSeq: 202,
            resId: "res-ark-202",
        });
        const inboundMsg = arkForwardRawMessage({
            msgId: "msg-ark-in-1",
            msgSeq: 203,
            resId: "res-ark-203",
        });
        const { inbound, events, run, seqIndex } = createHarness({
            historyMessages: [getMsg, histMsg],
            storedMessages: [getMsg, histMsg, inboundMsg],
            multiMsgMap: new Map([
                [
                    "msg-ark-get-1",
                    [textRawMessage({ msgId: "c-201", msgSeq: 1, text: "get子消息" })],
                ],
                [
                    "msg-ark-hist-1",
                    [textRawMessage({ msgId: "c-202", msgSeq: 1, text: "hist子消息" })],
                ],
                [
                    "msg-ark-in-1",
                    [textRawMessage({ msgId: "c-203", msgSeq: 1, text: "inbound子消息" })],
                ],
            ]),
        });

        seqIndex.record({ ...getMsg, elements: [] });
        const getRes = await run("get_message", {
            message_scene: "group",
            peer_id: Number(GROUP),
            message_seq: 201,
        });
        expect(getRes).toMatchObject({
            status: "ok",
            data: {
                message: {
                    message_seq: 201,
                    segments: [
                        {
                            type: "forward",
                            data: {
                                forward_id: "res-ark-201",
                                title: "",
                                preview: [],
                                summary: "",
                            },
                        },
                    ],
                },
            },
        });
        expect(await run("get_forwarded_messages", { forward_id: "res-ark-201" })).toMatchObject({
            status: "ok",
            data: {
                messages: [{ segments: [{ type: "text", data: { text: "get子消息" } }] }],
            },
        });

        const histRes = await run("get_history_messages", {
            message_scene: "group",
            peer_id: Number(GROUP),
            limit: 10,
        });
        expect(histRes).toMatchObject({
            status: "ok",
            data: {
                messages: [
                    { message_seq: 201 },
                    {
                        message_seq: 202,
                        segments: [
                            {
                                type: "forward",
                                data: { forward_id: "res-ark-202", title: "" },
                            },
                        ],
                    },
                ],
            },
        });
        expect(await run("get_forwarded_messages", { forward_id: "res-ark-202" })).toMatchObject({
            status: "ok",
            data: {
                messages: [{ segments: [{ type: "text", data: { text: "hist子消息" } }] }],
            },
        });

        await inbound.handle(inboundMsg);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            event_type: "message_receive",
            data: {
                message_seq: 203,
                segments: [
                    {
                        type: "forward",
                        data: { forward_id: "res-ark-203", title: "" },
                    },
                ],
            },
        });
        expect(await run("get_forwarded_messages", { forward_id: "res-ark-203" })).toMatchObject({
            status: "ok",
            data: {
                messages: [{ segments: [{ type: "text", data: { text: "inbound子消息" } }] }],
            },
        });
    });

    it("同一消息同时包含 multiForwardMsgElement 与 com.tencent.multimsg ARK 时不产生重复段且保留标题", async () => {
        const dualMsg: RawMessage = {
            ...forwardRawMessage({
                msgId: "msg-dual-1",
                msgSeq: 301,
                resId: "res-dual-301",
                title: "双元素聊天记录",
            }),
            elements: [
                {
                    elementType: 10,
                    arkElement: {
                        bytesData: JSON.stringify({
                            app: "com.tencent.multimsg",
                            meta: { detail: { resid: "res-dual-301" } },
                        }),
                    },
                },
                {
                    elementType: 16,
                    multiForwardMsgElement: {
                        resId: "res-dual-301",
                        fileName: "双元素聊天记录",
                        xmlContent: "<msg/>",
                    },
                },
            ],
        };
        const { run } = createHarness({
            historyMessages: [dualMsg],
            multiMsgMap: new Map([
                [
                    "msg-dual-1",
                    [textRawMessage({ msgId: "c-301", msgSeq: 1, text: "双元素子消息" })],
                ],
            ]),
        });

        const res = await run("get_history_messages", {
            message_scene: "group",
            peer_id: Number(GROUP),
            limit: 10,
        });
        expect(res).toMatchObject({
            status: "ok",
            data: {
                messages: [
                    {
                        message_seq: 301,
                        segments: [
                            {
                                type: "forward",
                                data: {
                                    forward_id: "res-dual-301",
                                    title: "双元素聊天记录",
                                    preview: [],
                                    summary: "",
                                },
                            },
                        ],
                    },
                ],
            },
        });
        expect(await run("get_forwarded_messages", { forward_id: "res-dual-301" })).toMatchObject({
            status: "ok",
            data: {
                messages: [{ segments: [{ type: "text", data: { text: "双元素子消息" } }] }],
            },
        });
    });
});
