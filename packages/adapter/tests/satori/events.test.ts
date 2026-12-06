/**
 * Satori 事件过滤与撤回 ID 一致性单测：
 *  - 戳一戳（subElementType=17）与其他系统灰条绝不触发 message-created，也不做冗余 uidToUin 查询
 *  - 可翻译灰条（REVOKE / GROUP MEMBER_ADD & QUIT）正常广播
 *  - message-deleted.message.id 与 message-created / message.create / message.get / message.list 的 64 位 msgId 一致，
 *    并在未缓存时经历史/单条查询反查，均未命中时按契约回退 msgSeq / msgId
 */
import {
    ChatType,
    ElementType,
    type FriendApi,
    type GrayTipElement,
    GrayTipSubType,
    type GroupApi,
    type GroupNotifyApi,
    type MsgApi,
    type MsgListener,
    NTEventChannel,
    type Peer,
    type ProfileApi,
    type RawMessage,
    TipGroupElementType,
} from "@napuketto/kernel";
import { EventBroadcaster, type TransportAdapter } from "@napuketto/network";
import { describe, expect, it, vi } from "vitest";
import { createSatoriActionRegistry } from "../../src/satori/action/index.js";
import { NapukettoSatoriAdapter } from "../../src/satori/adapter.js";
import { SatoriApi, type SatoriApiOptions } from "../../src/satori/api/satori-api.js";
import {
    hasSatoriGrayTip,
    isTranslatableSatoriGrayTip,
    toSatoriGrayTipEvent,
} from "../../src/satori/event/translate.js";
import { MAX_MESSAGE_INDEX_ENTRIES, SatoriMessageIndex } from "../../src/satori/helper/index.js";
import type { Event as SatoriEvent } from "../../src/satori/types/index.js";
import { stub } from "../internal/stub.js";

const SELF_UIN = "10001";
const SELF_UID = "u_self";
const GROUP_CODE = "900010001";
const FRIEND_UID = "u_friend";
const FRIEND_UIN = "30003";

function nowSecString(): string {
    return String(Math.floor(Date.now() / 1000));
}

function captureBroadcaster(): { broadcaster: EventBroadcaster; events: SatoriEvent[] } {
    const events: SatoriEvent[] = [];
    const broadcaster = new EventBroadcaster();
    const sink: TransportAdapter = {
        open: async () => undefined,
        close: async () => undefined,
        send: (signal: unknown) => {
            const body = (signal as { body?: SatoriEvent }).body;
            if (body !== undefined) {
                events.push(body);
            }
        },
    };
    broadcaster.register(sink);
    return { broadcaster, events };
}

function makeChatMsg(overrides: Partial<RawMessage> = {}): RawMessage {
    return {
        msgId: "7612345678901234567",
        msgSeq: "42",
        msgTime: nowSecString(),
        msgType: 2,
        chatType: ChatType.GROUP,
        peerUid: GROUP_CODE,
        peerUin: GROUP_CODE,
        peerName: "测试群",
        senderUid: "u_sender",
        senderUin: "20001",
        sendNickName: "测试成员",
        elements: [{ elementType: ElementType.TEXT, textElement: { content: "hello" } }],
        ...overrides,
    };
}

function makeGrayTipMsg(
    grayTipElement: GrayTipElement | null,
    overrides: Partial<RawMessage> = {},
): RawMessage {
    return {
        msgId: "7612345678909999001",
        msgSeq: "43",
        msgTime: nowSecString(),
        msgType: 5,
        chatType: ChatType.GROUP,
        peerUid: GROUP_CODE,
        peerUin: GROUP_CODE,
        peerName: "测试群",
        senderUid: "0",
        senderUin: "0",
        sendNickName: "",
        elements: [{ elementType: ElementType.GRAY_TIP, grayTipElement }],
        ...overrides,
    };
}

function makeNudgeJson(actorUid = "u_actor", targetUid = "u_target"): string {
    return JSON.stringify({
        align: "center",
        items: [
            { type: "qq", uid: actorUid, col: "3", jp: "20001" },
            { type: "nor", txt: " 戳了戳 " },
            { type: "qq", uid: targetUid, col: "3", jp: "10001" },
        ],
    });
}

describe("Satori 灰条过滤：戳一戳与系统灰条不触发 message-created", () => {
    it("私聊/群聊戳一戳（subElementType=17）与其余系统灰条均被识别且不可广播为 message-created", async () => {
        const msgChannel = new NTEventChannel<MsgListener, "Msg">("Msg");
        const uidToUin = vi.fn(
            async (uids: string[]) =>
                new Map(
                    uids.map((uid) => [
                        uid,
                        uid === "u_joined" ? "20099" : uid === FRIEND_UID ? FRIEND_UIN : "20001",
                    ]),
                ),
        );
        const { broadcaster, events } = captureBroadcaster();
        const adapter = new NapukettoSatoriAdapter({
            config: {},
            broadcaster,
            msgChannel,
            msgApi: stub<MsgApi>({}),
            groupApi: stub<GroupApi>({ uidToUin }),
            groupNotifyApi: stub<GroupNotifyApi>({}),
            friendApi: stub<FriendApi>({}),
            profileApi: stub<ProfileApi>({}),
            self: { uin: SELF_UIN, nickname: "机器人", uid: SELF_UID },
        });
        await adapter.start();
        try {
            events.length = 0;

            // 私聊戳一戳（peerUin="0", senderUin="0"，未过滤前会生成 user.id="0"/channel.id="0" 空消息）
            const c2cNudge = makeGrayTipMsg(
                {
                    subElementType: GrayTipSubType.JSON,
                    jsonGrayTipElement: {
                        busiId: "1061",
                        jsonStr: makeNudgeJson(FRIEND_UID, SELF_UID),
                    },
                },
                {
                    chatType: ChatType.C2C,
                    peerUid: FRIEND_UID,
                    peerUin: "0",
                    senderUid: "0",
                    senderUin: "0",
                },
            );
            // 群聊戳一戳（subElementType=17）
            const groupNudge = makeGrayTipMsg({
                subElementType: GrayTipSubType.JSON,
                jsonGrayTipElement: { busiId: "1061", jsonStr: makeNudgeJson() },
            });
            // 其余系统灰条：aioOp / 群公告 / 好友变动 / 精华 / 群通知 / 禁言 / 仅 elementType=8
            const otherGrayTips: RawMessage[] = [
                makeGrayTipMsg({
                    subElementType: GrayTipSubType.GROUP_NOTIFY,
                    aioOpGrayTipElement: { operateType: 1, peerUid: "u_target" },
                }),
                makeGrayTipMsg({ subElementType: GrayTipSubType.PROCLAMATION }),
                makeGrayTipMsg(
                    { subElementType: GrayTipSubType.BUDDY },
                    {
                        chatType: ChatType.C2C,
                        peerUid: FRIEND_UID,
                        peerUin: "0",
                    },
                ),
                makeGrayTipMsg({ subElementType: GrayTipSubType.FEED }),
                makeGrayTipMsg({ subElementType: GrayTipSubType.ESSENCE }),
                makeGrayTipMsg({ subElementType: GrayTipSubType.BUDDY_NOTIFY }),
                makeGrayTipMsg({ subElementType: GrayTipSubType.FILE }),
                makeGrayTipMsg({
                    subElementType: GrayTipSubType.GROUP,
                    groupElement: { type: TipGroupElementType.SHUT_UP },
                }),
                makeGrayTipMsg(null),
            ];

            for (const tip of [c2cNudge, groupNudge, ...otherGrayTips]) {
                expect(hasSatoriGrayTip(tip)).toBe(true);
                expect(isTranslatableSatoriGrayTip(tip)).toBe(false);
                msgChannel.emit("Msg/onRecvMsg", [tip]);
            }

            // 紧随其后发出一条可翻译入群事件 + 一条普通文本消息，确认管道未被阻塞且未触发多余 uidToUin
            const memberAdd = makeGrayTipMsg({
                subElementType: GrayTipSubType.GROUP,
                groupElement: {
                    type: TipGroupElementType.MEMBER_ADD,
                    memberUid: "u_joined",
                    memberNick: "新人",
                },
            });
            const normalMsg = makeChatMsg({ msgId: "7612345678901234999", msgSeq: "44" });
            msgChannel.emit("Msg/onRecvMsg", [memberAdd, normalMsg]);

            await vi.waitFor(() => {
                expect(events).toHaveLength(2);
            });

            expect(
                events.some((e) => e.type === "message-created" && e.message?.content == null),
            ).toBe(false);
            expect(events[0]).toMatchObject({
                type: "guild-member-added",
                guild: { id: GROUP_CODE },
                channel: { id: GROUP_CODE, type: 0 },
                user: { id: "20099", name: "新人" },
            });
            expect(events[1]).toMatchObject({
                type: "message-created",
                message: { id: "7612345678901234999", content: "hello" },
            });
            // 不支持灰条不打 uidToUin，仅 memberAdd 查一次 u_joined
            expect(uidToUin).toHaveBeenCalledTimes(1);
            expect(uidToUin).toHaveBeenCalledWith(["u_joined"]);
        } finally {
            await adapter.stop();
        }
    });
});

describe("Satori message-deleted：message.id 与 64 位 msgId 一致性", () => {
    it("收消息后撤回（同 msgId 更新或灰条新 msgId + 同 msgSeq）均输出原 64 位 msgId", async () => {
        const msgChannel = new NTEventChannel<MsgListener, "Msg">("Msg");
        const { broadcaster, events } = captureBroadcaster();
        const adapter = new NapukettoSatoriAdapter({
            config: {},
            broadcaster,
            msgChannel,
            msgApi: stub<MsgApi>({}),
            groupApi: stub<GroupApi>({
                uidToUin: async (uids: string[]) =>
                    new Map(uids.map((uid) => [uid, uid === FRIEND_UID ? FRIEND_UIN : "20001"])),
            }),
            groupNotifyApi: stub<GroupNotifyApi>({}),
            friendApi: stub<FriendApi>({}),
            profileApi: stub<ProfileApi>({}),
            self: { uin: SELF_UIN, nickname: "机器人", uid: SELF_UID },
        });
        await adapter.start();
        try {
            events.length = 0;

            // 1. 群聊收消息 → onRecvMsg 灰条撤回携带不同灰条 msgId，但 msgSeq 相同
            const groupOrig = makeChatMsg({
                msgId: "7612345678901111111",
                msgSeq: "101",
            });
            msgChannel.emit("Msg/onRecvMsg", [groupOrig]);

            const groupRevokeWithTipId = makeGrayTipMsg(
                {
                    subElementType: GrayTipSubType.REVOKE,
                    revokeElement: { operatorUid: "u_sender", isSelfOperate: false },
                },
                {
                    msgId: "7612345678909999101",
                    msgSeq: "101",
                    senderUid: "u_sender",
                    senderUin: "20001",
                },
            );
            msgChannel.emit("Msg/onRecvMsg", [groupRevokeWithTipId]);

            // 2. 私聊收消息 → onMsgInfoListUpdate 携带原 msgId 与 msgSeq
            const c2cOrig = makeChatMsg({
                chatType: ChatType.C2C,
                peerUid: FRIEND_UID,
                peerUin: FRIEND_UIN,
                senderUid: FRIEND_UID,
                senderUin: FRIEND_UIN,
                msgId: "7612345678902222222",
                msgSeq: "202",
            });
            msgChannel.emit("Msg/onRecvMsg", [c2cOrig]);

            const c2cRevoke = makeGrayTipMsg(
                {
                    subElementType: GrayTipSubType.REVOKE,
                    revokeElement: { operatorUid: FRIEND_UID, isSelfOperate: false },
                },
                {
                    chatType: ChatType.C2C,
                    peerUid: FRIEND_UID,
                    peerUin: "",
                    senderUid: FRIEND_UID,
                    senderUin: "",
                    msgId: "7612345678902222222",
                    msgSeq: "202",
                },
            );
            msgChannel.emit("Msg/onMsgInfoListUpdate", [c2cRevoke]);

            await vi.waitFor(() => {
                expect(events).toHaveLength(4);
            });

            expect(events[0]).toMatchObject({
                type: "message-created",
                message: { id: "7612345678901111111" },
            });
            expect(events[1]).toMatchObject({
                type: "message-deleted",
                channel: { id: GROUP_CODE, type: 0 },
                message: { id: "7612345678901111111" },
            });
            expect(events[2]).toMatchObject({
                type: "message-created",
                message: { id: "7612345678902222222" },
            });
            expect(events[3]).toMatchObject({
                type: "message-deleted",
                channel: { id: FRIEND_UIN, type: 1 },
                message: { id: "7612345678902222222" },
            });
        } finally {
            await adapter.stop();
        }
    });

    it("主动发送（message.create）及查询（message.get / message.list）登记后，撤回命中同一 64 位 msgId", async () => {
        const sentMsgId = "7612345678903333333";
        const fetchedMsgId = "7612345678904444444";
        const listedMsgId = "7612345678905555555";
        const api = new SatoriApi(
            stub<SatoriApiOptions>({
                self: { uin: SELF_UIN, nickname: "机器人", uid: SELF_UID },
                msgApi: stub<MsgApi>({
                    sendMessage: async () => ({ msgId: sentMsgId }),
                    fetchMsgsByMsgId: async () => [
                        makeChatMsg({ msgId: fetchedMsgId, msgSeq: "301" }),
                    ],
                    fetchMessages: async () => [makeChatMsg({ msgId: listedMsgId, msgSeq: "302" })],
                }),
                groupApi: stub<GroupApi>({
                    getGroupInfo: async () =>
                        ({ groupCode: GROUP_CODE, groupName: "测试群" }) as never,
                    uidToUin: async (uids: string[]) => new Map(uids.map((u) => [u, u])),
                }),
                groupNotifyApi: stub<GroupNotifyApi>({}),
                friendApi: stub<FriendApi>({}),
                profileApi: stub<ProfileApi>({}),
            }),
        );
        const registry = createSatoriActionRegistry({ api });

        await registry.get("message.create")?.run({ channel_id: GROUP_CODE, content: "hi" });
        await registry.get("message.get")?.run({
            channel_id: GROUP_CODE,
            message_id: fetchedMsgId,
        });
        await registry.get("message.list")?.run({ channel_id: GROUP_CODE, limit: 1 });

        // message.create 仅拿到 msgId，无 msgSeq：onMsgInfoListUpdate 携同 msgId 应命中已知真实 ID
        await expect(
            api.resolveRevokedMsgId(
                makeGrayTipMsg(
                    {
                        subElementType: GrayTipSubType.REVOKE,
                        revokeElement: { operatorUid: SELF_UID },
                    },
                    { msgId: sentMsgId, msgSeq: "0" },
                ),
            ),
        ).resolves.toBe(sentMsgId);

        // message.get 与 message.list 登记过 msgSeq → msgId：灰条换新 msgId 仍应解析出原 msgId
        await expect(
            api.resolveRevokedMsgId(
                makeGrayTipMsg(
                    {
                        subElementType: GrayTipSubType.REVOKE,
                        revokeElement: { operatorUid: "u_sender" },
                    },
                    { msgId: "tip-other-1", msgSeq: "301" },
                ),
            ),
        ).resolves.toBe(fetchedMsgId);
        await expect(
            api.resolveRevokedMsgId(
                makeGrayTipMsg(
                    {
                        subElementType: GrayTipSubType.REVOKE,
                        revokeElement: { operatorUid: "u_sender" },
                    },
                    { msgId: "tip-other-2", msgSeq: "302" },
                ),
            ),
        ).resolves.toBe(listedMsgId);
    });

    it("未缓存消息经 fetchMessages / fetchSingleMsg 反查解析 64 位 msgId，均未命中时回退灰条 msgSeq", async () => {
        const fetchMessages = vi.fn<MsgApi["fetchMessages"]>(async (_peer: Peer) => [
            makeChatMsg({ msgId: "7612345678906666666", msgSeq: "401" }),
        ]);
        const fetchSingleMsg = vi.fn<NonNullable<MsgApi["fetchSingleMsg"]>>(
            async (_peer: Peer, seq: string) =>
                seq === "402"
                    ? makeChatMsg({ msgId: "7612345678907777777", msgSeq: "402" })
                    : undefined,
        );
        const api = new SatoriApi(
            stub<SatoriApiOptions>({
                self: { uin: SELF_UIN, nickname: "机器人", uid: SELF_UID },
                msgApi: stub<MsgApi>({ fetchMessages, fetchSingleMsg }),
                groupApi: stub<GroupApi>({}),
                groupNotifyApi: stub<GroupNotifyApi>({}),
                friendApi: stub<FriendApi>({}),
                profileApi: stub<ProfileApi>({}),
            }),
        );

        // 1. 历史 60 条命中
        await expect(
            api.resolveRevokedMsgId(
                makeGrayTipMsg(
                    {
                        subElementType: GrayTipSubType.REVOKE,
                        revokeElement: { operatorUid: "u_op" },
                    },
                    { msgId: "tip-401", msgSeq: "401" },
                ),
            ),
        ).resolves.toBe("7612345678906666666");

        // 2. 历史未命中 → 单条直查命中
        await expect(
            api.resolveRevokedMsgId(
                makeGrayTipMsg(
                    {
                        subElementType: GrayTipSubType.REVOKE,
                        revokeElement: { operatorUid: "u_op" },
                    },
                    { msgId: "tip-402", msgSeq: "402" },
                ),
            ),
        ).resolves.toBe("7612345678907777777");

        // 3. 均未命中 → resolveRevokedMsgId 返回 undefined，翻译层回退 msgSeq（msgSeq 为 "0" 时回退 msgId）
        const unmapped = makeGrayTipMsg(
            { subElementType: GrayTipSubType.REVOKE, revokeElement: { operatorUid: "u_op" } },
            { msgId: "tip-403", msgSeq: "403", senderUid: "u_sender", senderUin: "20001" },
        );
        await expect(api.resolveRevokedMsgId(unmapped)).resolves.toBeUndefined();
        await expect(toSatoriGrayTipEvent(unmapped, new Map())).resolves.toMatchObject({
            type: "message-deleted",
            message: { id: "403" },
        });

        const zeroSeq = makeGrayTipMsg(
            { subElementType: GrayTipSubType.REVOKE, revokeElement: { operatorUid: "u_op" } },
            { msgId: "tip-zero-seq", msgSeq: "0", senderUid: "u_sender", senderUin: "20001" },
        );
        await expect(toSatoriGrayTipEvent(zeroSeq, new Map())).resolves.toMatchObject({
            type: "message-deleted",
            message: { id: "tip-zero-seq" },
        });
    });

    it("SatoriMessageIndex 超过上限按 FIFO 淘汰最旧条目", () => {
        const index = new SatoriMessageIndex();
        const peer = { chatType: ChatType.GROUP, peerUid: GROUP_CODE };
        for (let i = 1; i <= MAX_MESSAGE_INDEX_ENTRIES + 5; i++) {
            index.record(makeChatMsg({ msgId: `id-${i}`, msgSeq: String(i) }));
        }
        expect(index.getMsgIdBySeq(peer, "1")).toBeUndefined();
        expect(index.hasMsgId(peer, "id-1")).toBe(false);
        expect(index.getMsgIdBySeq(peer, String(MAX_MESSAGE_INDEX_ENTRIES + 5))).toBe(
            `id-${MAX_MESSAGE_INDEX_ENTRIES + 5}`,
        );
        expect(index.hasMsgId(peer, `id-${MAX_MESSAGE_INDEX_ENTRIES + 5}`)).toBe(true);
    });
});
