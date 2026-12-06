import {
    type BuddyCategory,
    ChatType,
    FriendApi,
    GroupApi,
    MsgApi,
    type NodeIKernelBuddyService,
    type NodeIKernelGroupService,
    type NodeIKernelMsgService,
    type NodeIQQNTWrapperSession,
    type RawMessage,
} from "@napuketto/kernel";
import { describe, expect, it, vi } from "vitest";
import { createMilkyActionRegistry } from "../../src/milky/action/index.js";
import { MilkyApi, type MilkyApiOptions } from "../../src/milky/api.js";
import { MessageSeqIndex } from "../../src/milky/helper/state/seq-index.js";
import type { MilkyLoggerLike } from "../../src/milky/transport.js";
import { stub } from "../internal/stub.js";

const SELF_UIN = "10000";
const SELF_UID = "u_self";
const FRIEND_UIN = "20002";
const FRIEND_UID = "u_friend_1";

function createC2cMessage(overrides: Partial<RawMessage> = {}): RawMessage {
    return {
        chatType: ChatType.C2C,
        msgId: "msg-1",
        msgSeq: "101",
        msgTime: "1760000000",
        msgType: 2,
        peerUid: FRIEND_UID,
        peerUin: FRIEND_UIN,
        peerName: "",
        senderUid: SELF_UID,
        senderUin: SELF_UIN,
        sendNickName: "机器人",
        sendMemberName: "",
        elements: [{ elementType: 1, textElement: { content: "hi" } }],
        ...overrides,
    };
}

function buddyCategories(
    entries: Array<{ uid: string; uin?: string; nick?: string; remark?: string }>,
): BuddyCategory[] {
    return [
        {
            categoryId: 0,
            categorySortId: 0,
            categroyName: "我的好友",
            categroyMbCount: entries.length,
            onlineCount: entries.length,
            buddyList: entries.map((entry) => ({
                uid: entry.uid,
                ...(entry.uin !== undefined ? { uin: entry.uin } : {}),
                coreInfo: {
                    uid: entry.uid,
                    uin: entry.uin ?? "",
                    ...(entry.nick !== undefined ? { nick: entry.nick } : {}),
                    ...(entry.remark !== undefined ? { remark: entry.remark } : {}),
                },
            })),
        },
    ];
}

function createHarness(options: {
    messages: RawMessage[];
    getBuddyListFromCache?: (reqType: number) => Promise<BuddyCategory[]>;
    getBuddyListV2?: NodeIKernelBuddyService["getBuddyListV2"];
    logger?: MilkyLoggerLike;
}) {
    const seqIndex = new MessageSeqIndex();
    for (const msg of options.messages) {
        seqIndex.record(msg);
    }
    const session = stub<NodeIQQNTWrapperSession>({
        getGroupService: () =>
            stub<NodeIKernelGroupService>({
                getGroupList: async () => ({ result: 0, errMsg: "" }),
                getGroupDetailInfo: async () => ({ result: 1, errMsg: "unused" }),
                getAllMemberList: async () => ({
                    errCode: 0,
                    errMsg: "",
                    result: { ids: [], finish: true, hasRobot: false, infos: new Map() },
                }),
                getUidByUins: async (uins) => ({
                    errCode: 0,
                    errMsg: "",
                    uids: new Map(uins.includes(FRIEND_UIN) ? [[FRIEND_UIN, FRIEND_UID]] : []),
                }),
            }),
        getMsgService: () =>
            stub<NodeIKernelMsgService>({
                sendMsg: async () => ({ result: 0, errMsg: "" }),
                recallMsg: async () => ({ result: 0, errMsg: "" }),
                getMsgs: async (peer) => ({
                    result: 0,
                    errMsg: "",
                    msgList:
                        peer.chatType === ChatType.C2C && peer.peerUid === FRIEND_UID
                            ? options.messages
                            : [],
                }),
                getMsgsByMsgId: async (_, ids) => ({
                    result: 0,
                    errMsg: "",
                    msgList: options.messages.filter((m) => ids.includes(m.msgId)),
                }),
            }),
        getBuddyService: () =>
            stub<NodeIKernelBuddyService>({
                getBuddyListFromCache:
                    options.getBuddyListFromCache ??
                    (async () =>
                        buddyCategories([
                            {
                                uid: FRIEND_UID,
                                uin: FRIEND_UIN,
                                nick: "好友真昵称",
                                remark: "好友备注",
                            },
                        ])),
                getBuddyListV2:
                    options.getBuddyListV2 ??
                    (async () => ({ result: 1, errMsg: "unavailable", data: [] })),
                getBuddyNick: async () => new Map<string, string>(),
                getBuddyRemark: async () => new Map<string, string>(),
            }),
    });

    const api = new MilkyApi(
        stub<MilkyApiOptions>({
            msgApi: new MsgApi(session),
            groupApi: new GroupApi(session),
            friendApi: new FriendApi(session),
            self: { uin: SELF_UIN, uid: SELF_UID, nickname: "机器人" },
            logger: options.logger,
        }),
        seqIndex,
    );
    const registry = createMilkyActionRegistry({ api });
    return {
        run: async (name: string, payload: unknown) => {
            const action = registry.get(name);
            if (action === undefined) {
                throw new Error(`缺少动作 ${name}`);
            }
            return action.handle(payload);
        },
    };
}

describe("Milky message-query 好友场景实体回填", () => {
    it("get_message 自发好友消息从好友列表回填对端 nickname 与 remark", async () => {
        const selfSent = createC2cMessage({
            msgId: "msg-self-1",
            msgSeq: "101",
            peerName: "",
            sendNickName: "机器人",
        });
        const { run } = createHarness({ messages: [selfSent] });

        const res = await run("get_message", {
            message_scene: "friend",
            peer_id: Number(FRIEND_UIN),
            message_seq: 101,
        });

        expect(res).toMatchObject({
            status: "ok",
            data: {
                message: {
                    message_scene: "friend",
                    peer_id: Number(FRIEND_UIN),
                    sender_id: Number(SELF_UIN),
                    message_seq: 101,
                    friend: {
                        user_id: Number(FRIEND_UIN),
                        nickname: "好友真昵称",
                        remark: "好友备注",
                    },
                },
            },
        });
    });

    it("get_message 好友列表返回空 nickname 时，自发消息不回退机器人昵称", async () => {
        const selfSent = createC2cMessage({
            msgId: "msg-self-empty",
            msgSeq: "102",
            peerName: "",
            sendNickName: "机器人",
        });
        const { run } = createHarness({
            messages: [selfSent],
            getBuddyListFromCache: async () =>
                buddyCategories([{ uid: FRIEND_UID, uin: FRIEND_UIN, nick: "", remark: "备注" }]),
        });

        const res = await run("get_message", {
            message_scene: "friend",
            peer_id: Number(FRIEND_UIN),
            message_seq: 102,
        });

        expect(res).toMatchObject({
            status: "ok",
            data: {
                message: {
                    friend: {
                        user_id: Number(FRIEND_UIN),
                        nickname: "",
                        remark: "备注",
                    },
                },
            },
        });
    });

    it("get_message 好友列表读取失败或未命中时 fail-soft，自发消息绝不填机器人昵称", async () => {
        const logger: MilkyLoggerLike = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
        const selfSentNoPeerName = createC2cMessage({
            msgId: "msg-fail-1",
            msgSeq: "103",
            peerName: "",
            sendNickName: "机器人",
        });
        const selfSentWithPeerName = createC2cMessage({
            msgId: "msg-fail-2",
            msgSeq: "104",
            peerName: "对端名",
            sendNickName: "机器人",
        });
        const peerSent = createC2cMessage({
            msgId: "msg-fail-3",
            msgSeq: "105",
            peerName: "",
            senderUid: FRIEND_UID,
            senderUin: FRIEND_UIN,
            sendNickName: "好友发送名",
        });

        const { run } = createHarness({
            messages: [selfSentNoPeerName, selfSentWithPeerName, peerSent],
            getBuddyListFromCache: async () => {
                throw new Error("cache unavailable");
            },
            logger,
        });

        expect(
            await run("get_message", {
                message_scene: "friend",
                peer_id: Number(FRIEND_UIN),
                message_seq: 103,
            }),
        ).toMatchObject({
            status: "ok",
            data: {
                message: {
                    friend: { user_id: Number(FRIEND_UIN), nickname: "" },
                },
            },
        });

        expect(
            await run("get_message", {
                message_scene: "friend",
                peer_id: Number(FRIEND_UIN),
                message_seq: 104,
            }),
        ).toMatchObject({
            status: "ok",
            data: {
                message: {
                    friend: { user_id: Number(FRIEND_UIN), nickname: "对端名" },
                },
            },
        });

        expect(
            await run("get_message", {
                message_scene: "friend",
                peer_id: Number(FRIEND_UIN),
                message_seq: 105,
            }),
        ).toMatchObject({
            status: "ok",
            data: {
                message: {
                    friend: { user_id: Number(FRIEND_UIN), nickname: "好友发送名" },
                },
            },
        });

        expect(logger.debug).toHaveBeenCalledTimes(3);
    });

    it("get_history_messages(friend) 对自发与对端消息均回填好友实体，且仅查一次好友列表", async () => {
        const getBuddyListFromCache = vi.fn(async () =>
            buddyCategories([
                { uid: FRIEND_UID, uin: FRIEND_UIN, nick: "好友真昵称", remark: "好友备注" },
            ]),
        );
        const peerMsg = createC2cMessage({
            msgId: "hist-1",
            msgSeq: "201",
            senderUid: FRIEND_UID,
            senderUin: FRIEND_UIN,
            sendNickName: "好友发送名",
            peerName: "",
        });
        const selfMsg = createC2cMessage({
            msgId: "hist-2",
            msgSeq: "202",
            senderUid: SELF_UID,
            senderUin: SELF_UIN,
            sendNickName: "机器人",
            peerName: "",
        });
        const { run } = createHarness({
            messages: [selfMsg, peerMsg],
            getBuddyListFromCache,
        });

        const res = await run("get_history_messages", {
            message_scene: "friend",
            peer_id: Number(FRIEND_UIN),
            limit: 10,
        });

        expect(getBuddyListFromCache).toHaveBeenCalledTimes(1);
        expect(res).toMatchObject({
            status: "ok",
            data: {
                messages: [
                    {
                        message_seq: 201,
                        sender_id: Number(FRIEND_UIN),
                        friend: {
                            user_id: Number(FRIEND_UIN),
                            nickname: "好友真昵称",
                            remark: "好友备注",
                        },
                    },
                    {
                        message_seq: 202,
                        sender_id: Number(SELF_UIN),
                        friend: {
                            user_id: Number(FRIEND_UIN),
                            nickname: "好友真昵称",
                            remark: "好友备注",
                        },
                    },
                ],
                next_message_seq: null,
            },
        });
    });

    it("get_history_messages(friend) 好友列表缺失时 fail-soft，自发消息不漏机器人昵称", async () => {
        const peerMsg = createC2cMessage({
            msgId: "hist-miss-1",
            msgSeq: "301",
            senderUid: FRIEND_UID,
            senderUin: FRIEND_UIN,
            sendNickName: "好友发送名",
            peerName: "",
        });
        const selfMsg = createC2cMessage({
            msgId: "hist-miss-2",
            msgSeq: "302",
            senderUid: SELF_UID,
            senderUin: SELF_UIN,
            sendNickName: "机器人",
            peerName: "",
        });
        const { run } = createHarness({
            messages: [selfMsg, peerMsg],
            getBuddyListFromCache: async () => buddyCategories([]),
        });

        const res = await run("get_history_messages", {
            message_scene: "friend",
            peer_id: Number(FRIEND_UIN),
            limit: 10,
        });

        expect(res).toMatchObject({
            status: "ok",
            data: {
                messages: [
                    {
                        message_seq: 301,
                        sender_id: Number(FRIEND_UIN),
                        friend: {
                            user_id: Number(FRIEND_UIN),
                            nickname: "好友发送名",
                        },
                    },
                    {
                        message_seq: 302,
                        sender_id: Number(SELF_UIN),
                        friend: {
                            user_id: Number(FRIEND_UIN),
                            nickname: "",
                        },
                    },
                ],
                next_message_seq: null,
            },
        });
    });
});
