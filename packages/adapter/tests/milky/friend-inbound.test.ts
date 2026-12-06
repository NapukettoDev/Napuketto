import {
    type BuddyCategory,
    ChatType,
    FriendApi,
    type GroupApi,
    type MsgApi,
    type NodeIKernelBuddyService,
    type NodeIQQNTWrapperSession,
    type ProfileApi,
    type RawMessage,
} from "@napuketto/kernel";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MilkyApi, type MilkyApiOptions } from "../../src/milky/api.js";
import { MilkyEnrichment } from "../../src/milky/enrichment.js";
import { MessageSeqIndex } from "../../src/milky/helper/state/seq-index.js";
import { MilkyInboundMessage } from "../../src/milky/inbound/message.js";
import type { MilkyLoggerLike } from "../../src/milky/transport.js";
import { stub } from "../internal/stub.js";

function createC2cMessage(overrides: Partial<RawMessage> = {}): RawMessage {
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
        elements: [{ elementType: 1, textElement: { content: "hello" } }],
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

function createInboundHarness(friendApi: FriendApi, logger?: MilkyLoggerLike) {
    const seqIndex = new MessageSeqIndex();
    const api = new MilkyApi(
        stub<MilkyApiOptions>({
            msgApi: stub<MsgApi>({}),
            groupApi: stub<GroupApi>({}),
            friendApi,
            profileApi: stub<ProfileApi>({}),
            self: { uin: "10000", nickname: "机器人" },
            logger,
        }),
        seqIndex,
    );
    const events: unknown[] = [];
    const enrich = new MilkyEnrichment({ api });
    const inbound = new MilkyInboundMessage({
        api,
        seqIndex,
        broadcast: (event) => events.push(event),
        logger,
        enrich,
    });
    return { inbound, events };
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

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("Milky C2C 入站好友实体回填", () => {
    it("从 friendApi.getFriendList 回填 nickname 与 remark，并在 TTL 内复用缓存", async () => {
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

        await inbound.handle(createC2cMessage({ msgId: "msg-1", msgSeq: "101" }));
        currentNick = "改名后的昵称";
        await inbound.handle(createC2cMessage({ msgId: "msg-2", msgSeq: "102" }));

        expect(getBuddyListFromCache).toHaveBeenCalledTimes(1);
        expect(events).toHaveLength(2);
        expect(events[0]).toMatchObject({
            event_type: "message_receive",
            data: {
                message_scene: "friend",
                peer_id: 20002,
                sender_id: 20002,
                friend: {
                    user_id: 20002,
                    nickname: "好友真昵称",
                    remark: "好友备注",
                },
            },
        });
        expect(events[1]).toMatchObject({
            data: {
                friend: {
                    nickname: "好友真昵称",
                    remark: "好友备注",
                },
            },
        });

        vi.advanceTimersByTime(60_001);
        await inbound.handle(createC2cMessage({ msgId: "msg-3", msgSeq: "103" }));
        expect(getBuddyListFromCache).toHaveBeenCalledTimes(2);
        expect(events[2]).toMatchObject({
            data: {
                friend: {
                    nickname: "改名后的昵称",
                    remark: "好友备注",
                },
            },
        });
    });

    it("并发 C2C 消息去重在途 getFriendList 请求", async () => {
        const deferred = Promise.withResolvers<BuddyCategory[]>();
        const getBuddyListFromCache = vi.fn(() => deferred.promise);
        const friendApi = new FriendApi(createBuddySession({ getBuddyListFromCache }));
        const { inbound, events } = createInboundHarness(friendApi);

        const p1 = inbound.handle(createC2cMessage({ msgId: "msg-c1", msgSeq: "201" }));
        const p2 = inbound.handle(createC2cMessage({ msgId: "msg-c2", msgSeq: "202" }));

        await vi.waitFor(() => expect(getBuddyListFromCache).toHaveBeenCalledTimes(1));
        deferred.resolve(
            buddyCategories([
                { uid: "u_friend_1", uin: "20002", nick: "并发好友", remark: "并发备注" },
            ]),
        );
        await Promise.all([p1, p2]);

        expect(getBuddyListFromCache).toHaveBeenCalledTimes(1);
        expect(events).toHaveLength(2);
        for (const event of events) {
            expect(event).toMatchObject({
                data: {
                    friend: {
                        user_id: 20002,
                        nickname: "并发好友",
                        remark: "并发备注",
                    },
                },
            });
        }
    });

    it("getFriendList 失败或好友缺失时 fail-soft，按 peerName / sendNickName / sendMemberName 兜底", async () => {
        const logger: MilkyLoggerLike = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
        const failingApi = new FriendApi(
            createBuddySession({
                getBuddyListFromCache: async () => {
                    throw new Error("cache unavailable");
                },
                getBuddyListV2: async () => ({ result: 1, errMsg: "v2 failed", data: [] }),
            }),
        );
        const failingHarness = createInboundHarness(failingApi, logger);

        await failingHarness.inbound.handle(
            createC2cMessage({
                msgId: "msg-f1",
                msgSeq: "301",
                peerName: "对端名",
                sendNickName: "发送昵称",
            }),
        );
        await failingHarness.inbound.handle(
            createC2cMessage({
                msgId: "msg-f2",
                msgSeq: "302",
                peerName: "",
                sendNickName: "发送昵称",
                sendMemberName: "群名片",
            }),
        );
        await failingHarness.inbound.handle(
            createC2cMessage({
                msgId: "msg-f3",
                msgSeq: "303",
                peerName: "",
                sendNickName: "",
                sendMemberName: "Linux名片",
            }),
        );

        expect(logger.debug).toHaveBeenCalledTimes(3);
        expect(failingHarness.events).toHaveLength(3);
        expect(failingHarness.events[0]).toMatchObject({
            data: { friend: { user_id: 20002, nickname: "对端名" } },
        });
        expect(failingHarness.events[1]).toMatchObject({
            data: { friend: { user_id: 20002, nickname: "发送昵称" } },
        });
        expect(failingHarness.events[2]).toMatchObject({
            data: { friend: { user_id: 20002, nickname: "Linux名片" } },
        });

        const emptyListApi = new FriendApi(
            createBuddySession({ getBuddyListFromCache: async () => buddyCategories([]) }),
        );
        const absentHarness = createInboundHarness(emptyListApi);
        await absentHarness.inbound.handle(
            createC2cMessage({
                msgId: "msg-absent",
                msgSeq: "304",
                peerName: "",
                sendNickName: "陌生人昵称",
            }),
        );
        expect(absentHarness.events[0]).toMatchObject({
            data: { friend: { user_id: 20002, nickname: "陌生人昵称" } },
        });

        const partialStubHarness = createInboundHarness(stub<FriendApi>({}));
        await partialStubHarness.inbound.handle(
            createC2cMessage({
                msgId: "msg-stub",
                msgSeq: "305",
                peerName: "",
                sendMemberName: "兜底名称",
            }),
        );
        expect(partialStubHarness.events[0]).toMatchObject({
            data: { friend: { user_id: 20002, nickname: "兜底名称" } },
        });
    });

    it("friendApi 返回空 nickname 与缺失 uin 时回退 peerName / senderNickname 并保留备注与 uin", async () => {
        const friendApi = new FriendApi(
            createBuddySession({
                getBuddyListFromCache: async () =>
                    buddyCategories([{ uid: "u_friend_1", nick: "", remark: "同事" }]),
            }),
        );
        const { inbound, events } = createInboundHarness(friendApi);

        await inbound.handle(
            createC2cMessage({
                msgId: "msg-empty-nick",
                msgSeq: "401",
                peerName: "",
                sendNickName: "发送方昵称",
            }),
        );

        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            data: {
                friend: {
                    user_id: 20002,
                    nickname: "发送方昵称",
                    remark: "同事",
                },
            },
        });
    });
});
