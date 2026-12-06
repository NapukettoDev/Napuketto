/**
 * Milky 撤回事件翻译（RawMessage grayTip REVOKE → message_recall）。
 */
import { ChatType, type RawMessage } from "@napuketto/kernel";
import { findRevokeElement } from "../../../internal/domain/gray-tip.js";
import { toUnixSeconds } from "../../../internal/domain/raw-message.js";
import { firstNonEmptyString } from "../../../internal/domain/text.js";
import { numericUin, resolveUin } from "../../../internal/domain/uid-uin.js";
import type { MessageRecallData, MessageScene, MilkyEvent } from "../../types.js";

function sceneOf(chatType: number): MessageScene {
    if (chatType === ChatType.GROUP) {
        return "group";
    }
    if (chatType === ChatType.C2C_TEMP) {
        return "temp";
    }
    return "friend";
}

function recallPeerId(
    msg: RawMessage,
    scene: MessageScene,
    uidToUin: ReadonlyMap<string, string> | undefined,
): number {
    if (scene === "group") {
        return Number(firstNonEmptyString(msg.peerUid, msg.peerUin) ?? 0) || 0;
    }
    return (
        (numericUin(msg.peerUin ?? null) ?? (uidToUin ? resolveUin(msg.peerUid, uidToUin) : 0)) ||
        Number(msg.peerUid) ||
        0
    );
}

/** 撤回 grayTip → message_recall 事件（非撤回 grayTip 返回 null）。 */
export function toMessageRecallEvent(
    msg: RawMessage,
    ctx: { selfUin: string; uidToUin?: Map<string, string> },
): MilkyEvent<MessageRecallData> | null {
    const revoke = findRevokeElement(msg);
    if (revoke === undefined) {
        return null;
    }
    const uidToUin = ctx.uidToUin ?? new Map<string, string>();
    const scene = sceneOf(msg.chatType);
    const senderId = numericUin(msg.senderUin ?? null) ?? resolveUin(msg.senderUid, uidToUin);
    const operatorId =
        revoke.isSelfOperate === true
            ? Number(ctx.selfUin)
            : resolveUin(revoke.operatorUid, uidToUin) ||
              (revoke.operatorUid === msg.senderUid ? senderId : 0);
    return {
        time: toUnixSeconds(msg.msgTime),
        self_id: Number(ctx.selfUin),
        event_type: "message_recall",
        data: {
            message_scene: scene,
            peer_id: recallPeerId(msg, scene, ctx.uidToUin),
            message_seq: Number(msg.msgSeq) || 0,
            sender_id: senderId,
            operator_id: operatorId,
            display_suffix: revoke.wording ?? "",
        },
    };
}
