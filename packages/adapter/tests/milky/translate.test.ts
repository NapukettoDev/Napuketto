import { ChatType, type RawMessage } from "@napuketto/kernel";
import { describe, expect, it } from "vitest";
import { toMessageReceiveEvent } from "../../src/milky/helper/event/translate.js";
import type { FriendEntity } from "../../src/milky/types.js";

function createFriendMessage(overrides: Partial<RawMessage> = {}): RawMessage {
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
        sendNickName: "好友昵称",
        sendMemberName: "",
        elements: [{ elementType: 1, textElement: { content: "hello" } }],
        ...overrides,
    };
}

describe("toMessageReceiveEvent 好友昵称兜底", () => {
    it("自发好友消息且 peerName 为空时，不回退到 sendNickName / sendMemberName", () => {
        const msg = createFriendMessage({
            senderUid: "u_self",
            senderUin: "10000",
            sendNickName: "机器人昵称",
            sendMemberName: "机器人名片",
            peerName: "",
        });

        const event = toMessageReceiveEvent(msg, { selfUin: "10000" });

        expect(event.data).toMatchObject({
            message_scene: "friend",
            peer_id: 20002,
            sender_id: 10000,
            friend: {
                user_id: 20002,
                nickname: "",
            },
        });
    });

    it("自发好友消息且 peerName 非空时，使用 peerName 作为 friend.nickname", () => {
        const msg = createFriendMessage({
            senderUid: "u_self",
            senderUin: "10000",
            sendNickName: "机器人昵称",
            peerName: "对端好友名",
        });

        const event = toMessageReceiveEvent(msg, { selfUin: "10000" });

        expect(event.data).toMatchObject({
            message_scene: "friend",
            peer_id: 20002,
            sender_id: 10000,
            friend: {
                user_id: 20002,
                nickname: "对端好友名",
            },
        });
    });

    it("对端发送的好友消息且 peerName 为空时，仍回退到 senderNickname", () => {
        const msg = createFriendMessage({
            senderUid: "u_friend_1",
            senderUin: "20002",
            sendNickName: "好友发送昵称",
            peerName: "",
        });

        const event = toMessageReceiveEvent(msg, { selfUin: "10000" });

        expect(event.data).toMatchObject({
            message_scene: "friend",
            peer_id: 20002,
            sender_id: 20002,
            friend: {
                user_id: 20002,
                nickname: "好友发送昵称",
            },
        });
    });

    it("注入 ctx.friendEntity 时直接采用实体信息", () => {
        const msg = createFriendMessage({
            senderUid: "u_self",
            senderUin: "10000",
            sendNickName: "机器人昵称",
            peerName: "",
        });
        const friendEntity: FriendEntity = {
            user_id: 20002,
            nickname: "好友列表昵称",
            sex: "unknown",
            qid: "",
            remark: "好友备注",
            category: { category_id: 0, category_name: "" },
        };

        const event = toMessageReceiveEvent(msg, { selfUin: "10000", friendEntity });

        expect(event.data).toMatchObject({
            message_scene: "friend",
            peer_id: 20002,
            sender_id: 10000,
            friend: friendEntity,
        });
    });
});
