import {
    type BuddyCategory,
    ChatType,
    ElementType,
    type FlashTransferApi,
    FriendApi,
    type GroupApi,
    type GroupNotifyApi,
    type MsgApi,
    type MsgEventChannel,
    type NodeIKernelBuddyService,
    type NodeIQQNTWrapperSession,
    type ProfileApi,
    type ProfileLikeApi,
    type RawMessage,
    type RichMediaApi,
    type TicketApi,
    type WebApi,
} from "@napuketto/kernel";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterLoggerLike } from "../../src/internal/infra/log.js";
import { OneBotApi } from "../../src/onebot11/api/onebot-api.js";
import { Ob11Enrichment } from "../../src/onebot11/enrichment.js";
import { ob11ConfigSchema } from "../../src/onebot11/helper/index.js";
import { toOb11MessageEvent } from "../../src/onebot11/helper/message-event.js";
import { Ob11InboundMessage } from "../../src/onebot11/inbound/message.js";
import { stub } from "../internal/stub.js";

function createPrivateMessage(overrides: Partial<RawMessage> = {}): RawMessage {
    return {
        chatType: ChatType.C2C,
        msgId: "msg-1",
        msgSeq: "100",
        msgTime: "1760000000",
        msgType: 2,
        peerUid: "u_friend_1",
        peerUin: "20002",
        peerName: "",
        senderUid: "u_friend_1",
        senderUin: "20002",
        sendNickName: "",
        sendMemberName: "",
        elements: [{ elementType: ElementType.TEXT, textElement: { content: "hello" } }],
        ...overrides,
    };
}

function createBuddySession(options: {
    getBuddyListFromCache: (reqType: number) => Promise<BuddyCategory[]>;
    getBuddyListV2?: NodeIKernelBuddyService["getBuddyListV2"];
}): NodeIQQNTWrapperSession {
    return stub<NodeIQQNTWrapperSession>({
        getBuddyService: () =>
            stub<NodeIKernelBuddyService>({
                getBuddyListFromCache: options.getBuddyListFromCache,
                getBuddyListV2:
                    options.getBuddyListV2 ??
                    (async () => ({ result: 1, errMsg: "unavailable", data: [] })),
                getBuddyNick: async () => new Map<string, string>(),
                getBuddyRemark: async () => new Map<string, string>(),
            }),
    });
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

function createInboundHarness(
    friendApi: FriendApi,
    options?: {
        logger?: AdapterLoggerLike;
        reportSelfMessage?: boolean;
    },
) {
    const api = new OneBotApi({
        msgApi: stub<MsgApi>({}),
        groupApi: stub<GroupApi>({}),
        groupNotifyApi: stub<GroupNotifyApi>({}),
        friendApi,
        ticketApi: stub<TicketApi>({}),
        richMediaApi: stub<RichMediaApi>({}),
        flashTransferApi: stub<FlashTransferApi>({}),
        profileApi: stub<ProfileApi>({}),
        profileLikeApi: stub<ProfileLikeApi>({}),
        webApi: stub<WebApi>({}),
        self: { uin: "10000", nickname: "机器人昵称", uid: "u_self" },
        ...(options?.logger !== undefined ? { logger: options.logger } : {}),
    });
    const events: unknown[] = [];
    const enrich = new Ob11Enrichment({
        api,
        ...(options?.logger !== undefined ? { logger: options.logger } : {}),
    });
    const inbound = new Ob11InboundMessage({
        selfUin: "10000",
        api,
        broadcast: (event) => events.push(event),
        ...(options?.logger !== undefined ? { logger: options.logger } : {}),
        msgChannel: stub<MsgEventChannel>({}),
        enrich,
    });
    if (options?.reportSelfMessage) {
        inbound.applyConfig(ob11ConfigSchema.parse({ reportSelfMessage: true }));
    }
    return { api, enrich, inbound, events };
}

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("OB11 私聊入站 sender.nickname 回填", () => {
    it("原生昵称为空时从 friendApi.getFriendList 回填并在 TTL 内复用缓存", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
        let currentNick = "好友真昵称";
        const getBuddyListFromCache = vi.fn(async () =>
            buddyCategories([
                { uid: "u_friend_1", uin: "20002", nick: currentNick, remark: "好友备注" },
            ]),
        );
        const friendApi = new FriendApi(createBuddySession({ getBuddyListFromCache }));
        const { inbound, events } = createInboundHarness(friendApi);

        inbound.handleRawMessage(createPrivateMessage({ msgId: "msg-1", msgSeq: "101" }));
        await vi.waitFor(() => expect(events).toHaveLength(1));

        currentNick = "改名后的昵称";
        inbound.handleRawMessage(createPrivateMessage({ msgId: "msg-2", msgSeq: "102" }));
        await vi.waitFor(() => expect(events).toHaveLength(2));

        expect(getBuddyListFromCache).toHaveBeenCalledTimes(1);
        expect(events[0]).toMatchObject({
            post_type: "message",
            message_type: "private",
            sub_type: "friend",
            user_id: 20002,
            sender: { user_id: 20002, nickname: "好友真昵称" },
        });
        expect(events[1]).toMatchObject({
            post_type: "message",
            message_type: "private",
            sender: { user_id: 20002, nickname: "好友真昵称" },
        });

        vi.advanceTimersByTime(60_001);
        inbound.handleRawMessage(createPrivateMessage({ msgId: "msg-3", msgSeq: "103" }));
        await vi.waitFor(() => expect(events).toHaveLength(3));

        expect(getBuddyListFromCache).toHaveBeenCalledTimes(2);
        expect(events[2]).toMatchObject({
            post_type: "message",
            message_type: "private",
            sender: { user_id: 20002, nickname: "改名后的昵称" },
        });
    });

    it("并发私聊消息去重在途 getFriendList 请求", async () => {
        const deferred = Promise.withResolvers<BuddyCategory[]>();
        const getBuddyListFromCache = vi.fn(() => deferred.promise);
        const friendApi = new FriendApi(createBuddySession({ getBuddyListFromCache }));
        const { inbound, events } = createInboundHarness(friendApi);

        inbound.handleRawMessage(createPrivateMessage({ msgId: "msg-c1", msgSeq: "201" }));
        inbound.handleRawMessage(createPrivateMessage({ msgId: "msg-c2", msgSeq: "202" }));

        await vi.waitFor(() => expect(getBuddyListFromCache).toHaveBeenCalledTimes(1));
        deferred.resolve(buddyCategories([{ uid: "u_friend_1", uin: "20002", nick: "并发好友" }]));

        await vi.waitFor(() => expect(events).toHaveLength(2));
        expect(getBuddyListFromCache).toHaveBeenCalledTimes(1);
        for (const event of events) {
            expect(event).toMatchObject({
                post_type: "message",
                message_type: "private",
                sender: { user_id: 20002, nickname: "并发好友" },
            });
        }
    });

    it("原生消息已带非空 sendNickName 或 sendMemberName 时保留原昵称且不查询好友列表", async () => {
        const getBuddyListFromCache = vi.fn(async () =>
            buddyCategories([{ uid: "u_friend_1", uin: "20002", nick: "好友表昵称" }]),
        );
        const friendApi = new FriendApi(createBuddySession({ getBuddyListFromCache }));
        const { inbound, events, api } = createInboundHarness(friendApi);

        inbound.handleRawMessage(
            createPrivateMessage({
                msgId: "msg-native-nick",
                msgSeq: "301",
                sendNickName: "原生发送昵称",
            }),
        );
        inbound.handleRawMessage(
            createPrivateMessage({
                msgId: "msg-member-nick",
                msgSeq: "302",
                sendNickName: "",
                sendMemberName: "名片兜底昵称",
            }),
        );
        await vi.waitFor(() => expect(events).toHaveLength(2));

        expect(getBuddyListFromCache).not.toHaveBeenCalled();
        expect(events[0]).toMatchObject({
            sender: { user_id: 20002, nickname: "原生发送昵称" },
        });
        expect(events[1]).toMatchObject({
            sender: { user_id: 20002, nickname: "名片兜底昵称" },
        });

        // 直接调用纯翻译函数并传入 ctx.senderNickname 时，非空原生昵称仍优先保留
        const directEvent = toOb11MessageEvent(
            createPrivateMessage({ sendNickName: "直接保留昵称" }),
            "10000",
            api.messageUnique,
            "array",
            { senderNickname: "ctx覆盖候选" },
        );
        expect(directEvent.sender.nickname).toBe("直接保留昵称");
    });

    it("getFriendList 失败、好友缺失或好友昵称为空时 fail-soft 回退 peerName 或空串", async () => {
        const logger: AdapterLoggerLike = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
        const failingApi = new FriendApi(
            createBuddySession({
                getBuddyListFromCache: async () => {
                    throw new Error("cache unavailable");
                },
                getBuddyListV2: async () => ({ result: 1, errMsg: "v2 failed", data: [] }),
            }),
        );
        const failingHarness = createInboundHarness(failingApi, { logger });

        failingHarness.inbound.handleRawMessage(
            createPrivateMessage({ msgId: "msg-f1", msgSeq: "401", peerName: "对端名" }),
        );
        await vi.waitFor(() => expect(failingHarness.events).toHaveLength(1));
        failingHarness.inbound.handleRawMessage(
            createPrivateMessage({ msgId: "msg-f2", msgSeq: "402", peerName: "" }),
        );
        await vi.waitFor(() => expect(failingHarness.events).toHaveLength(2));

        expect(logger.debug).toHaveBeenCalledTimes(2);
        expect(failingHarness.events[0]).toMatchObject({
            sender: { user_id: 20002, nickname: "对端名" },
        });
        expect(failingHarness.events[1]).toMatchObject({
            sender: { user_id: 20002, nickname: "" },
        });

        const emptyNickFriendApi = new FriendApi(
            createBuddySession({
                getBuddyListFromCache: async () =>
                    buddyCategories([{ uid: "u_friend_1", uin: "20002", nick: "" }]),
            }),
        );
        const emptyNickHarness = createInboundHarness(emptyNickFriendApi);
        emptyNickHarness.inbound.handleRawMessage(
            createPrivateMessage({ msgId: "msg-f3", msgSeq: "403", peerName: "对端兜底" }),
        );
        await vi.waitFor(() => expect(emptyNickHarness.events).toHaveLength(1));
        expect(emptyNickHarness.events[0]).toMatchObject({
            sender: { user_id: 20002, nickname: "对端兜底" },
        });

        const partialStubHarness = createInboundHarness(stub<FriendApi>({}));
        partialStubHarness.inbound.handleRawMessage(
            createPrivateMessage({ msgId: "msg-f4", msgSeq: "404", peerName: "桩兜底" }),
        );
        await vi.waitFor(() => expect(partialStubHarness.events).toHaveLength(1));
        expect(partialStubHarness.events[0]).toMatchObject({
            sender: { user_id: 20002, nickname: "桩兜底" },
        });
    });

    it("reportSelfMessage 开启且自身私聊消息昵称为空时取 self.nickname 而非 peerName", async () => {
        const getBuddyListFromCache = vi.fn(async () =>
            buddyCategories([{ uid: "u_friend_1", uin: "20002", nick: "对端好友" }]),
        );
        const friendApi = new FriendApi(createBuddySession({ getBuddyListFromCache }));
        const { inbound, events } = createInboundHarness(friendApi, { reportSelfMessage: true });

        inbound.handleRawMessage(
            createPrivateMessage({
                msgId: "msg-self",
                msgSeq: "501",
                peerUid: "u_friend_1",
                peerUin: "20002",
                peerName: "对端好友",
                senderUid: "u_self",
                senderUin: "10000",
                sendNickName: "",
            }),
        );
        await vi.waitFor(() => expect(events).toHaveLength(1));

        expect(getBuddyListFromCache).not.toHaveBeenCalled();
        expect(events[0]).toMatchObject({
            post_type: "message",
            message_type: "private",
            user_id: 10000,
            sender: { user_id: 10000, nickname: "机器人昵称" },
        });
    });

    it("临时会话（C2C_TEMP）不查好友列表，空昵称时回退 peerName 或空串", async () => {
        const getBuddyListFromCache = vi.fn(async () => buddyCategories([]));
        const friendApi = new FriendApi(createBuddySession({ getBuddyListFromCache }));
        const { inbound, events } = createInboundHarness(friendApi);

        inbound.handleRawMessage(
            createPrivateMessage({
                chatType: ChatType.C2C_TEMP,
                msgId: "msg-temp-1",
                msgSeq: "601",
                peerName: "群友临时会话",
            }),
        );
        inbound.handleRawMessage(
            createPrivateMessage({
                chatType: ChatType.C2C_TEMP,
                msgId: "msg-temp-2",
                msgSeq: "602",
                peerName: "",
            }),
        );
        await vi.waitFor(() => expect(events).toHaveLength(2));

        expect(getBuddyListFromCache).not.toHaveBeenCalled();
        expect(events[0]).toMatchObject({
            post_type: "message",
            message_type: "private",
            sub_type: "group",
            temp_source: 0,
            sender: { user_id: 20002, nickname: "群友临时会话" },
        });
        expect(events[1]).toMatchObject({
            post_type: "message",
            message_type: "private",
            sub_type: "group",
            temp_source: 0,
            sender: { user_id: 20002, nickname: "" },
        });
    });
});
