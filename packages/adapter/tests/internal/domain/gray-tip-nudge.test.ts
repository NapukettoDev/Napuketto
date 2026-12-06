/**
 * JSON grayTip（subElementType=17, busiId="1061"）戳一戳解析、UID 收集与 OB11/Milky 事件翻译单测。
 */
import { ChatType, type GrayTipElement, GrayTipSubType, type RawMessage } from "@napuketto/kernel";
import { describe, expect, it } from "vitest";
import {
    collectGrayTipUids,
    parseJsonGrayTipNudge,
} from "../../../src/internal/domain/gray-tip.js";
import { toMilkyNoticeEvent } from "../../../src/milky/helper/event/notice.js";
import { toOb11NoticeEvent } from "../../../src/onebot11/helper/notice.js";
import { stub } from "../stub.js";

interface WarnLogEntry {
    obj: unknown;
    msg: string | undefined;
}

function createWarnCapture(): {
    entries: WarnLogEntry[];
    logger: { warn(obj: unknown, msg?: string): void };
} {
    const entries: WarnLogEntry[] = [];
    return {
        entries,
        logger: {
            warn(obj: unknown, msg?: string) {
                entries.push({ obj, msg });
            },
        },
    };
}

function makeNudgeMsg(
    overrides: Partial<RawMessage> & { grayTipElement: GrayTipElement },
): RawMessage {
    const { grayTipElement, ...rest } = overrides;
    return stub<RawMessage>({
        msgId: "7000001",
        msgSeq: "101",
        msgTime: "1788971533",
        msgType: 5,
        chatType: ChatType.GROUP,
        peerUid: "880001",
        peerUin: "880001",
        senderUid: "u_actor",
        senderUin: "10001",
        peerName: "测试群",
        sendNickName: "发起者",
        elements: [{ elementType: 8, grayTipElement }],
        ...rest,
    });
}

const SAMPLE_1061_JSON = JSON.stringify({
    align: "center",
    items: [
        { type: "qq", uid: "u_actor", col: "3", jp: "10001" },
        { type: "nor", txt: " 戳了戳 " },
        { type: "qq", uid: "u_target", col: "3", jp: "10002" },
        { type: "img", src: "https://qzonestyle.gtimg.cn/qzone/em/e200.png" },
        { type: "nor", txt: " 的肩膀" },
    ],
});

describe("parseJsonGrayTipNudge：busiId=1061 解析与防御性校验", () => {
    it("解析真实 busiId=1061 样本（qq / img / nor）", () => {
        const grayTip: GrayTipElement = {
            subElementType: GrayTipSubType.JSON,
            jsonGrayTipElement: {
                busiId: "1061",
                jsonStr: SAMPLE_1061_JSON,
            },
        };
        expect(parseJsonGrayTipNudge(grayTip)).toEqual({
            actorUid: "u_actor",
            targetUid: "u_target",
            action: " 戳了戳 ",
            suffix: " 的肩膀",
            actionImgUrl: "https://qzonestyle.gtimg.cn/qzone/em/e200.png",
        });
    });

    it("单 qq 项时视为自戳（targetUid 回填 actorUid）且合并多段 nor", () => {
        const grayTip: GrayTipElement = {
            subElementType: GrayTipSubType.JSON,
            jsonGrayTipElement: {
                busiId: "1061",
                jsonStr: JSON.stringify({
                    items: [
                        { type: "nor", txt: "忽略前缀" },
                        { type: "qq", uid: "u_self" },
                        { type: "nor", txt: "拍了拍" },
                        { type: "nor", txt: "自己" },
                        { type: "img", src: "" },
                        { type: "img", src: "https://example.com/pat.png" },
                        { type: "img", src: "https://example.com/ignored.png" },
                    ],
                }),
            },
        };
        expect(parseJsonGrayTipNudge(grayTip)).toEqual({
            actorUid: "u_self",
            targetUid: "u_self",
            action: "拍了拍自己",
            suffix: "",
            actionImgUrl: "https://example.com/pat.png",
        });
    });

    it("非 1061 busiId、非法 JSON、缺少 items 或无有效 qq 项安全返回 undefined", () => {
        const cases: GrayTipElement[] = [
            {
                subElementType: GrayTipSubType.JSON,
                jsonGrayTipElement: { busiId: "1062", jsonStr: SAMPLE_1061_JSON },
            },
            {
                subElementType: GrayTipSubType.JSON,
                jsonGrayTipElement: { busiId: "1061", jsonStr: "{broken json" },
            },
            {
                subElementType: GrayTipSubType.JSON,
                jsonGrayTipElement: {
                    busiId: "1061",
                    jsonStr: JSON.stringify({ align: "center" }),
                },
            },
            {
                subElementType: GrayTipSubType.JSON,
                jsonGrayTipElement: {
                    busiId: "1061",
                    jsonStr: JSON.stringify({
                        items: [
                            { type: "qq", uid: "" },
                            { type: "nor", txt: "无有效用户" },
                        ],
                    }),
                },
            },
        ];
        for (const grayTip of cases) {
            expect(parseJsonGrayTipNudge(grayTip)).toBeUndefined();
        }
    });
});

describe("collectGrayTipUids：nudge 与撤回 UID 收集", () => {
    it("收集 busiId=1061 的 actorUid 与 targetUid（含去重）", () => {
        const msg = makeNudgeMsg({
            grayTipElement: {
                subElementType: GrayTipSubType.JSON,
                jsonGrayTipElement: { busiId: "1061", jsonStr: SAMPLE_1061_JSON },
            },
        });
        expect(collectGrayTipUids(msg)).toEqual(["u_actor", "u_target"]);
    });

    it("撤回元素同时收集 senderUid 与非群聊时的 peerUid", () => {
        const c2cRevoke = makeNudgeMsg({
            chatType: ChatType.C2C,
            peerUid: "u_peer",
            senderUid: "u_sender",
            grayTipElement: {
                subElementType: GrayTipSubType.REVOKE,
                revokeElement: { operatorUid: "u_op" },
            },
        });
        expect(collectGrayTipUids(c2cRevoke)).toEqual(["u_op", "u_sender", "u_peer"]);

        const groupRevoke = makeNudgeMsg({
            chatType: ChatType.GROUP,
            peerUid: "880001",
            senderUid: "u_sender",
            grayTipElement: {
                subElementType: GrayTipSubType.REVOKE,
                revokeElement: { operatorUid: "u_op" },
            },
        });
        expect(collectGrayTipUids(groupRevoke)).toEqual(["u_op", "u_sender"]);
    });
});

describe("OB11 notice.notify.poke 翻译", () => {
    it("私聊 busiId=1061 → notice.notify.poke（group_id=0 且不打未翻译警告）", () => {
        const { entries, logger } = createWarnCapture();
        const msg = makeNudgeMsg({
            chatType: ChatType.C2C,
            peerUid: "u_actor",
            peerUin: "10001",
            senderUid: "u_actor",
            senderUin: "10001",
            grayTipElement: {
                subElementType: GrayTipSubType.JSON,
                jsonGrayTipElement: { busiId: "1061", jsonStr: SAMPLE_1061_JSON },
            },
        });
        const event = toOb11NoticeEvent(msg, {
            selfUin: "10002",
            uidToUin: new Map([
                ["u_actor", "10001"],
                ["u_target", "10002"],
            ]),
            logger,
        });
        expect(event).toEqual({
            time: 1788971533,
            self_id: 10002,
            post_type: "notice",
            notice_type: "notify",
            sub_type: "poke",
            group_id: 0,
            user_id: 10001,
            target_id: 10002,
        });
        expect(entries).toHaveLength(0);
    });

    it("群聊 busiId=1061 → notice.notify.poke（group_id=群号；actorUid 未映射时回退 senderUin）", () => {
        const { entries, logger } = createWarnCapture();
        const msg = makeNudgeMsg({
            chatType: ChatType.GROUP,
            peerUid: "880001",
            senderUid: "u_actor",
            senderUin: "10001",
            grayTipElement: {
                subElementType: GrayTipSubType.JSON,
                jsonGrayTipElement: { busiId: "1061", jsonStr: SAMPLE_1061_JSON },
            },
        });
        const event = toOb11NoticeEvent(msg, {
            selfUin: "99999",
            uidToUin: new Map([["u_target", "10002"]]),
            logger,
        });
        expect(event).toEqual({
            time: 1788971533,
            self_id: 99999,
            post_type: "notice",
            notice_type: "notify",
            sub_type: "poke",
            group_id: 880001,
            user_id: 10001,
            target_id: 10002,
        });
        expect(entries).toHaveLength(0);
    });

    it("非法 JSON / 非 1061 busiId 安全返回 null 并记录未翻译警告", () => {
        const { entries, logger } = createWarnCapture();
        const invalidMsg = makeNudgeMsg({
            grayTipElement: {
                subElementType: GrayTipSubType.JSON,
                jsonGrayTipElement: { busiId: "1061", jsonStr: "not-json" },
            },
        });
        const otherBusiMsg = makeNudgeMsg({
            grayTipElement: {
                subElementType: GrayTipSubType.JSON,
                jsonGrayTipElement: { busiId: "9999", jsonStr: SAMPLE_1061_JSON },
            },
        });
        expect(
            toOb11NoticeEvent(invalidMsg, { selfUin: "99999", uidToUin: new Map(), logger }),
        ).toBeNull();
        expect(
            toOb11NoticeEvent(otherBusiMsg, { selfUin: "99999", uidToUin: new Map(), logger }),
        ).toBeNull();
        expect(entries).toHaveLength(2);
    });

    it("保留 aioOpGrayTipElement 兼容路径", () => {
        const { entries, logger } = createWarnCapture();
        const msg = makeNudgeMsg({
            chatType: ChatType.GROUP,
            peerUid: "880001",
            senderUid: "u_sender",
            grayTipElement: {
                subElementType: GrayTipSubType.GROUP_NOTIFY,
                aioOpGrayTipElement: { operateType: 1, peerUid: "u_peer" },
            },
        });
        const event = toOb11NoticeEvent(msg, {
            selfUin: "99999",
            uidToUin: new Map([
                ["u_sender", "10001"],
                ["u_peer", "10002"],
            ]),
            logger,
        });
        expect(event).toEqual({
            time: 1788971533,
            self_id: 99999,
            post_type: "notice",
            notice_type: "notify",
            sub_type: "poke",
            group_id: 880001,
            user_id: 10001,
            target_id: 10002,
        });
        expect(entries).toHaveLength(1);
    });
});

describe("Milky friend_nudge / group_nudge 翻译", () => {
    it("群聊 busiId=1061 → group_nudge（含 display_* 字段且不打警告）", () => {
        const { entries, logger } = createWarnCapture();
        const msg = makeNudgeMsg({
            chatType: ChatType.GROUP,
            peerUid: "880001",
            grayTipElement: {
                subElementType: GrayTipSubType.JSON,
                jsonGrayTipElement: { busiId: "1061", jsonStr: SAMPLE_1061_JSON },
            },
        });
        const event = toMilkyNoticeEvent(msg, {
            selfUin: "99999",
            uidToUin: new Map([
                ["u_actor", "10001"],
                ["u_target", "10002"],
            ]),
            logger,
        });
        expect(event).toEqual({
            time: 1788971533,
            self_id: 99999,
            event_type: "group_nudge",
            data: {
                group_id: 880001,
                sender_id: 10001,
                receiver_id: 10002,
                display_action: " 戳了戳 ",
                display_suffix: " 的肩膀",
                display_action_img_url: "https://qzonestyle.gtimg.cn/qzone/em/e200.png",
            },
        });
        expect(entries).toHaveLength(0);
    });

    it("私聊 busiId=1061 → friend_nudge（好友戳自己 / 自己戳好友 / 自己戳自己）", () => {
        const { entries, logger } = createWarnCapture();
        const uidToUin = new Map([
            ["u_friend", "10001"],
            ["u_self", "99999"],
        ]);

        // 好友 → 自己
        const friendToSelf = makeNudgeMsg({
            chatType: ChatType.C2C,
            peerUid: "u_friend",
            peerUin: "10001",
            senderUid: "u_friend",
            senderUin: "10001",
            grayTipElement: {
                subElementType: GrayTipSubType.JSON,
                jsonGrayTipElement: {
                    busiId: "1061",
                    jsonStr: JSON.stringify({
                        items: [
                            { type: "qq", uid: "u_friend" },
                            { type: "nor", txt: "戳了戳" },
                            { type: "qq", uid: "u_self" },
                            { type: "img", src: "https://example.com/a.png" },
                            { type: "nor", txt: "！" },
                        ],
                    }),
                },
            },
        });
        expect(toMilkyNoticeEvent(friendToSelf, { selfUin: "99999", uidToUin, logger })).toEqual({
            time: 1788971533,
            self_id: 99999,
            event_type: "friend_nudge",
            data: {
                user_id: 10001,
                is_self_send: false,
                is_self_receive: true,
                display_action: "戳了戳",
                display_suffix: "！",
                display_action_img_url: "https://example.com/a.png",
            },
        });

        // 自己 → 好友（peerUin 缺失时按 targetUin 兜底 user_id）
        const selfToFriend = makeNudgeMsg({
            chatType: ChatType.C2C,
            peerUid: "u_unresolved_peer",
            peerUin: "",
            senderUid: "u_self",
            senderUin: "99999",
            grayTipElement: {
                subElementType: GrayTipSubType.JSON,
                jsonGrayTipElement: {
                    busiId: "1061",
                    jsonStr: JSON.stringify({
                        items: [
                            { type: "qq", uid: "u_self" },
                            { type: "nor", txt: "拍了拍" },
                            { type: "qq", uid: "u_friend" },
                        ],
                    }),
                },
            },
        });
        expect(toMilkyNoticeEvent(selfToFriend, { selfUin: "99999", uidToUin, logger })).toEqual({
            time: 1788971533,
            self_id: 99999,
            event_type: "friend_nudge",
            data: {
                user_id: 10001,
                is_self_send: true,
                is_self_receive: false,
                display_action: "拍了拍",
                display_suffix: "",
                display_action_img_url: "",
            },
        });

        // 自己 → 自己（单 qq 项）
        const selfToSelf = makeNudgeMsg({
            chatType: ChatType.C2C,
            peerUid: "u_self",
            peerUin: "99999",
            senderUid: "u_self",
            senderUin: "99999",
            grayTipElement: {
                subElementType: GrayTipSubType.JSON,
                jsonGrayTipElement: {
                    busiId: "1061",
                    jsonStr: JSON.stringify({
                        items: [
                            { type: "qq", uid: "u_self" },
                            { type: "nor", txt: "戳了戳自己" },
                        ],
                    }),
                },
            },
        });
        expect(toMilkyNoticeEvent(selfToSelf, { selfUin: "99999", uidToUin, logger })).toEqual({
            time: 1788971533,
            self_id: 99999,
            event_type: "friend_nudge",
            data: {
                user_id: 99999,
                is_self_send: true,
                is_self_receive: true,
                display_action: "戳了戳自己",
                display_suffix: "",
                display_action_img_url: "",
            },
        });

        expect(entries).toHaveLength(0);
    });

    it("缺失 items 或非 1061 busiId 安全返回 null 并记录未翻译警告", () => {
        const { entries, logger } = createWarnCapture();
        const missingItems = makeNudgeMsg({
            grayTipElement: {
                subElementType: GrayTipSubType.JSON,
                jsonGrayTipElement: { busiId: "1061", jsonStr: JSON.stringify({ items: "bad" }) },
            },
        });
        expect(
            toMilkyNoticeEvent(missingItems, { selfUin: "99999", uidToUin: new Map(), logger }),
        ).toBeNull();
        expect(entries).toHaveLength(1);
    });

    it("保留 aioOpGrayTipElement 兼容路径", () => {
        const { entries, logger } = createWarnCapture();
        const msg = makeNudgeMsg({
            chatType: ChatType.GROUP,
            peerUid: "880001",
            senderUid: "u_sender",
            grayTipElement: {
                subElementType: GrayTipSubType.GROUP_NOTIFY,
                aioOpGrayTipElement: { operateType: 1, peerUid: "u_peer" },
            },
        });
        expect(
            toMilkyNoticeEvent(msg, {
                selfUin: "99999",
                uidToUin: new Map([
                    ["u_sender", "10001"],
                    ["u_peer", "10002"],
                ]),
                logger,
            }),
        ).toEqual({
            time: 1788971533,
            self_id: 99999,
            event_type: "group_nudge",
            data: {
                group_id: 880001,
                sender_id: 10001,
                receiver_id: 10002,
                display_action: "",
                display_suffix: "",
                display_action_img_url: "",
            },
        });
        expect(entries).toHaveLength(1);
    });
});
