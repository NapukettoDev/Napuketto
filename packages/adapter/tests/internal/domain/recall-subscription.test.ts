import {
    ChatType,
    type FriendApi,
    GrayTipSubType,
    type GroupApi,
    type GroupNotifyApi,
    type MsgApi,
    type MsgListener,
    NTEventChannel,
    type ProfileApi,
    type RawMessage,
    type TicketApi,
} from "@napuketto/kernel";
import { EventBroadcaster, type TransportAdapter } from "@napuketto/network";
import { describe, expect, it, vi } from "vitest";
import { subscribeRawMessages } from "../../../src/internal/domain/raw-message.js";
import { MilkyApi, type MilkyApiOptions } from "../../../src/milky/api.js";
import { MilkyEnrichment } from "../../../src/milky/enrichment.js";
import { MilkyEventPipeline } from "../../../src/milky/event-pipeline.js";
import { toMessageRecallEvent } from "../../../src/milky/helper/event/recall.js";
import { MessageSeqIndex } from "../../../src/milky/helper/state/seq-index.js";
import { MilkyInboundEssence } from "../../../src/milky/inbound/essence.js";
import { MilkyInboundFileNotice } from "../../../src/milky/inbound/file-notice.js";
import { MilkyInboundMessage } from "../../../src/milky/inbound/message.js";
import { MilkyInboundPin } from "../../../src/milky/inbound/pin.js";
import { MilkyInboundRequest } from "../../../src/milky/inbound/request.js";
import { MilkyInboundSysMsg } from "../../../src/milky/inbound/sysmsg.js";
import { OneBotApi, type OneBotApiOptions } from "../../../src/onebot11/api/onebot-api.js";
import { Ob11EventPipeline } from "../../../src/onebot11/event-pipeline.js";
import { NapukettoSatoriAdapter } from "../../../src/satori/adapter.js";
import { hasSatoriGrayTip, toSatoriGrayTipEvent } from "../../../src/satori/event/translate.js";
import type { Event as SatoriEvent } from "../../../src/satori/types/index.js";
import { stub } from "../stub.js";

const SELF_UIN = "10001";
const SELF_UID = "u_self";
const GROUP_CODE = "900010001";

function nowSecString(offsetSec = 0): string {
    return String(Math.floor(Date.now() / 1000) + offsetSec);
}

/** 构造实机形态的撤回 grayTip（peerUin/senderUin/operatorUid 可按需留空）。 */
function makeRevokeRawMessage(overrides: Partial<RawMessage> = {}): RawMessage {
    return {
        msgId: "7400000001",
        msgSeq: "42",
        msgTime: nowSecString(),
        msgType: 5,
        subMsgType: 4,
        chatType: ChatType.GROUP,
        peerUid: GROUP_CODE,
        peerUin: "",
        peerName: "测试群",
        senderUid: "u_sender",
        senderUin: "",
        sendNickName: "",
        elements: [
            {
                elementType: 8,
                grayTipElement: {
                    subElementType: GrayTipSubType.REVOKE,
                    revokeElement: {
                        operatorUid: "",
                        isSelfOperate: false,
                    },
                },
            },
        ],
        ...overrides,
    };
}

/** 构造普通发送状态更新（Msg/onMsgInfoListUpdate 常规载荷，不含 revokeElement）。 */
function makeSendStatusUpdate(overrides: Partial<RawMessage> = {}): RawMessage {
    return {
        msgId: "7400000099",
        msgSeq: "99",
        msgTime: nowSecString(),
        msgType: 2,
        chatType: ChatType.GROUP,
        peerUid: GROUP_CODE,
        peerUin: GROUP_CODE,
        peerName: "测试群",
        senderUid: SELF_UID,
        senderUin: SELF_UIN,
        sendNickName: "机器人",
        sendStatus: 2,
        elements: [
            {
                elementType: 1,
                textElement: { content: "hello" },
            },
        ],
        ...overrides,
    };
}

function captureBroadcaster(): { broadcaster: EventBroadcaster; events: unknown[] } {
    const events: unknown[] = [];
    const broadcaster = new EventBroadcaster();
    const sink: TransportAdapter = {
        open: async () => undefined,
        close: async () => undefined,
        send: (event: unknown) => {
            events.push(event);
        },
    };
    broadcaster.register(sink);
    return { broadcaster, events };
}

describe("subscribeRawMessages：onMsgInfoListUpdate 撤回订阅、去重与时间基线", () => {
    it("默认 includeRevokeUpdates=false 不订阅 Msg/onMsgInfoListUpdate", () => {
        const channel = new NTEventChannel<MsgListener, "Msg">("Msg");
        const received: RawMessage[] = [];
        const off = subscribeRawMessages(channel, (msg) => received.push(msg));
        try {
            channel.emit("Msg/onMsgInfoListUpdate", [makeRevokeRawMessage()]);
            expect(received).toHaveLength(0);
        } finally {
            off();
        }
    });

    it("includeRevokeUpdates=true 放行含 revokeElement 的更新，丢弃普通 sendStatus 更新", () => {
        const channel = new NTEventChannel<MsgListener, "Msg">("Msg");
        const received: RawMessage[] = [];
        const off = subscribeRawMessages(channel, (msg) => received.push(msg), {
            includeRevokeUpdates: true,
        });
        try {
            channel.emit("Msg/onMsgInfoListUpdate", [makeSendStatusUpdate()]);
            expect(received).toHaveLength(0);

            const revoke = makeRevokeRawMessage();
            channel.emit("Msg/onMsgInfoListUpdate", [revoke]);
            expect(received).toEqual([revoke]);
        } finally {
            off();
        }
    });

    it("同一撤回在 onRecvMsg 与 onMsgInfoListUpdate 双向到达均去重为 1 条（含不同 msgId 同 msgSeq）", () => {
        const channel = new NTEventChannel<MsgListener, "Msg">("Msg");
        const received: RawMessage[] = [];
        const off = subscribeRawMessages(channel, (msg) => received.push(msg), {
            includeRevokeUpdates: true,
        });
        try {
            // 顺序 1：onRecvMsg 先到，onMsgInfoListUpdate 后到（同 msgId + msgSeq）
            const first = makeRevokeRawMessage({ msgId: "id-1", msgSeq: "101" });
            channel.emit("Msg/onRecvMsg", [first]);
            channel.emit("Msg/onMsgInfoListUpdate", [
                makeRevokeRawMessage({ msgId: "id-1", msgSeq: "101" }),
            ]);
            expect(received).toHaveLength(1);

            // 顺序 2：onMsgInfoListUpdate 先到，onRecvMsg 后到（不同 msgId 但同 msgSeq）
            const second = makeRevokeRawMessage({ msgId: "id-2-update", msgSeq: "102" });
            channel.emit("Msg/onMsgInfoListUpdate", [second]);
            channel.emit("Msg/onRecvMsg", [
                makeRevokeRawMessage({ msgId: "id-2-recv", msgSeq: "102" }),
            ]);
            expect(received).toHaveLength(2);
        } finally {
            off();
        }
    });

    it("有界 FIFO 去重表超过 512 键后淘汰最旧记录", () => {
        const channel = new NTEventChannel<MsgListener, "Msg">("Msg");
        const received: RawMessage[] = [];
        const off = subscribeRawMessages(channel, (msg) => received.push(msg), {
            includeRevokeUpdates: true,
        });
        try {
            // 每条同时写入 id + seq 两键，300 条共 600 键 > 512 上限，第 1 条键必被淘汰
            for (let i = 1; i <= 300; i++) {
                channel.emit("Msg/onMsgInfoListUpdate", [
                    makeRevokeRawMessage({ msgId: `id-${i}`, msgSeq: String(i) }),
                ]);
            }
            expect(received).toHaveLength(300);

            // 第 300 条仍在窗口内，重复到达应去重
            channel.emit("Msg/onRecvMsg", [
                makeRevokeRawMessage({ msgId: "id-300", msgSeq: "300" }),
            ]);
            expect(received).toHaveLength(300);

            // 第 1 条已被淘汰，再次到达可放行
            channel.emit("Msg/onRecvMsg", [makeRevokeRawMessage({ msgId: "id-1", msgSeq: "1" })]);
            expect(received).toHaveLength(301);
        } finally {
            off();
        }
    });

    it("启动前历史撤回被 isLiveMessage 拦截，退订后两条通道均不再触发", () => {
        const channel = new NTEventChannel<MsgListener, "Msg">("Msg");
        const received: RawMessage[] = [];
        const off = subscribeRawMessages(channel, (msg) => received.push(msg), {
            includeRevokeUpdates: true,
        });
        channel.emit("Msg/onMsgInfoListUpdate", [
            makeRevokeRawMessage({ msgTime: nowSecString(-120) }),
        ]);
        channel.emit("Msg/onRecvMsg", [makeRevokeRawMessage({ msgTime: nowSecString(-120) })]);
        expect(received).toHaveLength(0);

        off();
        channel.emit("Msg/onMsgInfoListUpdate", [makeRevokeRawMessage({ msgId: "after-off-1" })]);
        channel.emit("Msg/onRecvMsg", [makeRevokeRawMessage({ msgId: "after-off-2" })]);
        expect(received).toHaveLength(0);
    });
});

describe("三协议通道端到端：Msg/onMsgInfoListUpdate 撤回翻译与去重", () => {
    it("OB11 Ob11EventPipeline：onMsgInfoListUpdate 触发 group_recall / friend_recall，sendStatus 更新不触发", async () => {
        const msgChannel = new NTEventChannel<MsgListener, "Msg">("Msg");
        const events: unknown[] = [];
        const api = new OneBotApi(
            stub<OneBotApiOptions>({
                self: { uin: SELF_UIN, nickname: "机器人", uid: SELF_UID },
                msgApi: stub<MsgApi>({}),
                ticketApi: stub<TicketApi>({}),
                groupApi: stub<OneBotApiOptions["groupApi"]>({
                    uidToUin: async (uids: string[]) =>
                        new Map(
                            uids.map((uid) => [
                                uid,
                                uid === "u_op" ? "20002" : uid === "u_friend" ? "30003" : "0",
                            ]),
                        ),
                }),
            }),
        );
        const pipeline = new Ob11EventPipeline({
            selfUin: SELF_UIN,
            api,
            broadcast: (event) => events.push(event),
            msgChannel,
        });
        pipeline.subscribe();
        try {
            // 普通发送状态更新不产生任何事件
            msgChannel.emit("Msg/onMsgInfoListUpdate", [makeSendStatusUpdate()]);

            // 群撤回实机形态载荷（peerUin 为空串），随后同一撤回再从 onRecvMsg 重复到达
            const groupRevoke = makeRevokeRawMessage({
                msgId: "ob-g-1",
                msgSeq: "501",
                senderUid: "u_sender",
                senderUin: "20001",
                elements: [
                    {
                        elementType: 8,
                        grayTipElement: {
                            subElementType: GrayTipSubType.REVOKE,
                            revokeElement: { operatorUid: "u_op", isSelfOperate: false },
                        },
                    },
                ],
            });
            msgChannel.emit("Msg/onMsgInfoListUpdate", [groupRevoke]);
            msgChannel.emit("Msg/onRecvMsg", [groupRevoke]);

            // 私聊撤回
            msgChannel.emit("Msg/onMsgInfoListUpdate", [
                makeRevokeRawMessage({
                    msgId: "ob-c-1",
                    msgSeq: "502",
                    chatType: ChatType.C2C,
                    peerUid: "u_friend",
                    peerUin: "30003",
                    senderUid: "u_friend",
                    senderUin: "30003",
                }),
            ]);

            await vi.waitFor(() => {
                expect(events).toHaveLength(2);
            });
            expect(events[0]).toMatchObject({
                post_type: "notice",
                notice_type: "group_recall",
                group_id: Number(GROUP_CODE),
                user_id: 20001,
                operator_id: 20002,
                tip_message_id: "ob-g-1",
                tip_message_seq: "501",
            });
            expect(events[1]).toMatchObject({
                post_type: "notice",
                notice_type: "friend_recall",
                user_id: 30003,
                tip_message_id: "ob-c-1",
                tip_message_seq: "502",
            });
        } finally {
            pipeline.unsubscribeAll();
        }
    });

    it("Milky MilkyEventPipeline：onMsgInfoListUpdate 触发 message_recall（去重），sendStatus 更新不触发 message_receive", async () => {
        const msgChannel = new NTEventChannel<MsgListener, "Msg">("Msg");
        const events: unknown[] = [];
        const seqIndex = new MessageSeqIndex();
        const api = new MilkyApi(
            stub<MilkyApiOptions>({
                msgApi: stub<MsgApi>({}),
                groupApi: stub<GroupApi>({
                    uidToUin: async (uids: string[]) =>
                        new Map(uids.map((uid) => [uid, uid === "u_op" ? "20002" : "20001"])),
                }),
                friendApi: stub<FriendApi>({}),
                profileApi: stub<ProfileApi>({}),
                self: { uin: SELF_UIN, nickname: "机器人", uid: SELF_UID },
            }),
            seqIndex,
        );
        const base = {
            api,
            seqIndex,
            broadcast: (event: unknown) => events.push(event),
        };
        const enrich = new MilkyEnrichment({ api });
        const essence = new MilkyInboundEssence(base);
        const pipeline = new MilkyEventPipeline({
            msgChannel,
            essence,
            message: new MilkyInboundMessage({ ...base, enrich }),
            sysMsg: new MilkyInboundSysMsg({ ...base, essence }),
            request: new MilkyInboundRequest({ ...base, enrich }),
            fileNotice: new MilkyInboundFileNotice(base),
            pin: new MilkyInboundPin(base),
        });
        pipeline.subscribe();
        try {
            msgChannel.emit("Msg/onMsgInfoListUpdate", [
                makeSendStatusUpdate({ senderUid: "u_other", senderUin: "29999" }),
            ]);

            const groupRevoke = makeRevokeRawMessage({
                msgId: "mk-g-1",
                msgSeq: "601",
                senderUid: "u_sender",
                senderUin: "20001",
                elements: [
                    {
                        elementType: 8,
                        grayTipElement: {
                            subElementType: GrayTipSubType.REVOKE,
                            revokeElement: {
                                operatorUid: "u_op",
                                isSelfOperate: false,
                                wording: "撤回了一条消息",
                            },
                        },
                    },
                ],
            });
            msgChannel.emit("Msg/onMsgInfoListUpdate", [groupRevoke]);
            msgChannel.emit("Msg/onRecvMsg", [groupRevoke]);

            await vi.waitFor(() => {
                expect(events).toHaveLength(1);
            });
            expect(events[0]).toMatchObject({
                event_type: "message_recall",
                self_id: Number(SELF_UIN),
                data: {
                    message_scene: "group",
                    peer_id: Number(GROUP_CODE),
                    message_seq: 601,
                    sender_id: 20001,
                    operator_id: 20002,
                    display_suffix: "撤回了一条消息",
                },
            });
        } finally {
            pipeline.unsubscribeAll();
        }
    });

    it("Satori NapukettoSatoriAdapter：onMsgInfoListUpdate 触发 message-deleted（含非空 channel.id/guild.id、isSelfOperate 与去重），sendStatus 不触发", async () => {
        const msgChannel = new NTEventChannel<MsgListener, "Msg">("Msg");
        const { broadcaster, events } = captureBroadcaster();
        const adapter = new NapukettoSatoriAdapter({
            config: {},
            broadcaster,
            msgChannel,
            msgApi: stub<MsgApi>({}),
            groupApi: stub<GroupApi>({
                uidToUin: async (uids: string[]) =>
                    new Map(
                        uids.map((uid) => [
                            uid,
                            uid === "u_sender" ? "20001" : uid === "u_friend" ? "30003" : "0",
                        ]),
                    ),
            }),
            groupNotifyApi: stub<GroupNotifyApi>({}),
            friendApi: stub<FriendApi>({}),
            profileApi: stub<ProfileApi>({}),
            self: { uin: SELF_UIN, nickname: "机器人", uid: SELF_UID },
        });
        await adapter.start();
        try {
            // start 会先发一条 login-updated
            events.length = 0;

            msgChannel.emit("Msg/onMsgInfoListUpdate", [makeSendStatusUpdate()]);

            // 实机载荷：peerUin/senderUin/operatorUid 全空，群撤回必须回退 peerUid 且 senderUid 解析 operator
            const groupRevoke = makeRevokeRawMessage({
                msgId: "sa-g-1",
                msgSeq: "701",
                senderUid: "u_sender",
                senderUin: "",
                elements: [
                    {
                        elementType: 8,
                        grayTipElement: {
                            subElementType: GrayTipSubType.REVOKE,
                            revokeElement: { operatorUid: "", isSelfOperate: false },
                        },
                    },
                ],
            });
            msgChannel.emit("Msg/onMsgInfoListUpdate", [groupRevoke]);
            msgChannel.emit("Msg/onRecvMsg", [groupRevoke]);

            // isSelfOperate=true：operator.id 取 selfUin
            msgChannel.emit("Msg/onMsgInfoListUpdate", [
                makeRevokeRawMessage({
                    msgId: "sa-g-2",
                    msgSeq: "702",
                    elements: [
                        {
                            elementType: 8,
                            grayTipElement: {
                                subElementType: GrayTipSubType.REVOKE,
                                revokeElement: { operatorUid: "", isSelfOperate: true },
                            },
                        },
                    ],
                }),
            ]);

            // C2C 私聊撤回：peerUin 空时由 peerUid uid→uin 回填
            msgChannel.emit("Msg/onMsgInfoListUpdate", [
                makeRevokeRawMessage({
                    msgId: "sa-c-1",
                    msgSeq: "703",
                    chatType: ChatType.C2C,
                    peerUid: "u_friend",
                    peerUin: "",
                    senderUid: "u_friend",
                    senderUin: "",
                }),
            ]);

            await vi.waitFor(() => {
                expect(events).toHaveLength(3);
            });

            const signals = events as Array<{ body: SatoriEvent }>;
            expect(signals.every((s) => s.body.type === "message-deleted")).toBe(true);
            expect(signals[0]?.body).toMatchObject({
                type: "message-deleted",
                channel: { id: GROUP_CODE, type: 0 },
                guild: { id: GROUP_CODE, name: "测试群" },
                message: { id: "701" },
                operator: { id: "20001" },
            });
            expect(signals[1]?.body).toMatchObject({
                type: "message-deleted",
                channel: { id: GROUP_CODE, type: 0 },
                guild: { id: GROUP_CODE },
                message: { id: "702" },
                operator: { id: SELF_UIN },
            });
            expect(signals[2]?.body).toMatchObject({
                type: "message-deleted",
                channel: { id: "30003", type: 1 },
                message: { id: "703" },
                operator: { id: "30003" },
            });
            expect(signals[2]?.body.guild).toBeUndefined();
        } finally {
            await adapter.stop();
        }
    });
});

describe("翻译纯函数校准：recall.ts 与 satori/event/translate.ts", () => {
    it("Milky toMessageRecallEvent：支持空 senderUin/peerUin 回填与 isSelfOperate", () => {
        const uidToUin = new Map([
            ["u_sender", "20001"],
            ["u_friend", "30003"],
        ]);
        const selfGroup = toMessageRecallEvent(
            makeRevokeRawMessage({
                msgSeq: "801",
                senderUid: "u_sender",
                senderUin: "",
                elements: [
                    {
                        elementType: 8,
                        grayTipElement: {
                            subElementType: GrayTipSubType.REVOKE,
                            revokeElement: { operatorUid: "", isSelfOperate: true },
                        },
                    },
                ],
            }),
            { selfUin: SELF_UIN, uidToUin },
        );
        expect(selfGroup?.data).toEqual({
            message_scene: "group",
            peer_id: Number(GROUP_CODE),
            message_seq: 801,
            sender_id: 20001,
            operator_id: Number(SELF_UIN),
            display_suffix: "",
        });

        const friendSelfSend = toMessageRecallEvent(
            makeRevokeRawMessage({
                chatType: ChatType.C2C,
                msgSeq: "802",
                peerUid: "u_friend",
                peerUin: "",
                senderUid: "u_friend",
                senderUin: "",
                elements: [
                    {
                        elementType: 8,
                        grayTipElement: {
                            subElementType: GrayTipSubType.REVOKE,
                            revokeElement: { operatorUid: "u_friend", isSelfOperate: false },
                        },
                    },
                ],
            }),
            { selfUin: SELF_UIN, uidToUin },
        );
        expect(friendSelfSend?.data).toEqual({
            message_scene: "friend",
            peer_id: 30003,
            message_seq: 802,
            sender_id: 30003,
            operator_id: 30003,
            display_suffix: "",
        });
    });

    it("Satori hasSatoriGrayTip / toSatoriGrayTipEvent：仅凭 revokeElement 即可识别并保持 2 参调用兼容", async () => {
        const raw = makeRevokeRawMessage({
            msgSeq: "901",
            senderUid: "u_sender",
            senderUin: "20001",
            elements: [
                {
                    elementType: 8,
                    grayTipElement: {
                        revokeElement: { operatorUid: "u_sender", isSelfOperate: false },
                    },
                },
            ],
        });
        expect(hasSatoriGrayTip(raw)).toBe(true);
        const event = await toSatoriGrayTipEvent(raw, new Map());
        expect(event).toMatchObject({
            type: "message-deleted",
            channel: { id: GROUP_CODE, type: 0 },
            guild: { id: GROUP_CODE },
            message: { id: "901" },
            operator: { id: "20001" },
        });
    });
});
