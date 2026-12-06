/**
 * Satori 事件翻译（kernel RawMessage → Satori Event 内容，纯函数 + 注入转换）
 *
 * 第一版支持：
 *  - message-created：普通消息（Msg/onRecvMsg）
 *  - message-deleted：grayTip REVOKE（撤回）
 *  - guild-member-added / guild-member-removed：grayTip GROUP（TipGroupElement）
 * （friend-request / guild-request 事件留待后续：grayTip 的 jsonGrayTipElement
 *  结构待运行时探测，OB11 走主动查询 get_group_system_msg 不广播。）
 *
 * 收方向 ID 空间：uid → uin 批量转换（deps.uidToUin，与消息翻译同依赖）。
 */
import {
    ChatType,
    ElementType,
    type GrayTipElement,
    GrayTipSubType,
    type RawMessage,
    TipGroupElementType,
} from "@napuketto/kernel";
import { collectGrayTipUids } from "../../internal/domain/gray-tip.js";
import { toUnixSeconds } from "../../internal/domain/raw-message.js";
import { firstNonEmptyString } from "../../internal/domain/text.js";
import { MS_TO_SEC, toUinString } from "../../internal/domain/uid-uin.js";
import { type SatoriTranslateDeps, toSatoriMessage, toUser } from "../helper/index.js";
import type { Channel, Guild, GuildMember, Message, User } from "../types/index.js";

/** 事件内容（不含 sn/login，由 adapter 包一层完整 Event）。 */
export interface SatoriEventContent {
    type: string;
    timestamp: number;
    channel?: Channel;
    guild?: Guild;
    message?: Message;
    user?: User;
    member?: GuildMember;
    operator?: User;
}

/** 事件翻译依赖（selfUin + uidToUin）。 */
export interface SatoriEventDeps extends SatoriTranslateDeps {}

/** 灰条事件翻译附加选项。 */
export interface SatoriGrayTipEventOptions {
    selfUin?: string | undefined;
    /** 已映射或经历史反查得到的原消息 64 位 msgId（供 message-deleted 使用）。 */
    resolvedMsgId?: string | undefined;
}

/** 普通消息 → message-created 事件。 */
export async function toSatoriMessageEvent(
    raw: RawMessage,
    deps: SatoriEventDeps,
): Promise<SatoriEventContent> {
    const message = await toSatoriMessage(raw, deps);
    const content: SatoriEventContent = {
        type: "message-created",
        // Satori 规范 timestamp 为毫秒级（msgTime 先归一 Unix 秒再换算）
        timestamp: toUnixSeconds(raw.msgTime) * MS_TO_SEC,
    };
    if (message.channel !== undefined) {
        content.channel = message.channel;
    }
    if (message.guild !== undefined) {
        content.guild = message.guild;
    }
    if (message.user !== undefined) {
        content.user = message.user;
    }
    if (message.member !== undefined) {
        content.member = message.member;
    }
    content.message = message;
    return content;
}

/**
 * 检查消息是否含系统灰条（含撤回/群成员变动/戳一戳/公告/精华/通知等）。
 * 所有灰条消息均不可按普通聊天消息走 message-created 广播，避免产出空内容/id="0" 畸形事件。
 */
export function hasSatoriGrayTip(raw: RawMessage): boolean {
    return raw.elements.some(
        (el) => el.grayTipElement != null || el.elementType === ElementType.GRAY_TIP,
    );
}

/** 检查灰条消息是否包含 Satori 可翻译事件（撤回或群成员入/退群）。 */
export function isTranslatableSatoriGrayTip(raw: RawMessage): boolean {
    for (const el of raw.elements) {
        const g = el.grayTipElement;
        if (g == null) {
            continue;
        }
        if (g.revokeElement != null) {
            return true;
        }
        if (
            g.subElementType === GrayTipSubType.GROUP &&
            isGroupMessage(raw) &&
            g.groupElement?.type != null &&
            memberChangeType(g.groupElement.type) !== null
        ) {
            return true;
        }
    }
    return false;
}

/** 收集 grayTip 涉及的 uid（批量 uidToUin 用，core 共享实现）。 */
export const collectSatoriGrayTipUids = collectGrayTipUids;

/** 判断消息是否为群聊 grayTip（peerUid 是群号）。 */
function isGroupMessage(raw: RawMessage): boolean {
    return raw.chatType === ChatType.GROUP;
}

/** grayTip → 事件（撤回 / 群成员变动；无匹配返回 null）。 */
export async function toSatoriGrayTipEvent(
    raw: RawMessage,
    uidToUinMap: Map<string, string>,
    options?: SatoriGrayTipEventOptions,
): Promise<SatoriEventContent | null> {
    for (const el of raw.elements) {
        const g = el.grayTipElement;
        if (g == null) {
            continue;
        }
        if (g.subElementType === GrayTipSubType.REVOKE || g.revokeElement != null) {
            const revoked = toRevokeEvent(raw, uidToUinMap, options);
            if (revoked !== null) {
                return revoked;
            }
        }
        if (g.subElementType === GrayTipSubType.GROUP && isGroupMessage(raw)) {
            const member = toMemberChangeEvent(raw, uidToUinMap);
            if (member !== null) {
                return member;
            }
        }
    }
    return null;
}

function resolveRevokeOperatorUin(
    raw: RawMessage,
    revoke: NonNullable<GrayTipElement["revokeElement"]>,
    uidToUinMap: Map<string, string>,
    selfUin: string | undefined,
): string {
    if (revoke.isSelfOperate === true) {
        return (
            firstNonEmptyString(
                selfUin,
                revoke.operatorUid ? uidToUinMap.get(revoke.operatorUid) : undefined,
                revoke.operatorUid,
            ) ?? ""
        );
    }
    const opUid = revoke.operatorUid ?? "";
    if (opUid !== "") {
        return (
            firstNonEmptyString(
                uidToUinMap.get(opUid),
                opUid === raw.senderUid ? raw.senderUin : undefined,
                opUid,
            ) ?? ""
        );
    }
    return (
        firstNonEmptyString(
            raw.senderUin,
            raw.senderUid ? uidToUinMap.get(raw.senderUid) : undefined,
        ) ?? ""
    );
}

/** 撤回 → message-deleted 事件。 */
function toRevokeEvent(
    raw: RawMessage,
    uidToUinMap: Map<string, string>,
    options?: SatoriGrayTipEventOptions,
): SatoriEventContent | null {
    for (const el of raw.elements) {
        const revoke = el.grayTipElement?.revokeElement;
        if (revoke == null) {
            continue;
        }
        const operatorUin = resolveRevokeOperatorUin(raw, revoke, uidToUinMap, options?.selfUin);
        const isGroup = isGroupMessage(raw);
        const peerUin = isGroup
            ? (firstNonEmptyString(raw.peerUin, raw.peerUid) ?? "")
            : (firstNonEmptyString(
                  raw.peerUin,
                  raw.peerUid ? uidToUinMap.get(raw.peerUid) : undefined,
                  raw.peerUid,
              ) ?? "");
        const content: SatoriEventContent = {
            type: "message-deleted",
            timestamp: toUnixSeconds(raw.msgTime) * MS_TO_SEC,
        };
        content.channel = {
            id: peerUin,
            type: isGroup ? 0 : 1,
        };
        if (isGroup) {
            content.guild = toGroupGuild(peerUin, raw.peerName);
        }
        // 优先使用索引或历史反查得到的原消息 64 位 msgId（与 message-created / message.get 一致）；
        // 未命中索引且历史反查不可用时，回退灰条非零 msgSeq → raw.msgId。
        const fallbackSeq = raw.msgSeq !== "0" ? raw.msgSeq : undefined;
        content.message = {
            id: firstNonEmptyString(options?.resolvedMsgId, fallbackSeq, raw.msgId) ?? "",
        };
        content.operator = toUser(operatorUin, revoke.operatorNick);
        return content;
    }
    return null;
}

/** 群成员变动 → guild-member-added / guild-member-removed 事件。 */
function toMemberChangeEvent(
    raw: RawMessage,
    uidToUinMap: Map<string, string>,
): SatoriEventContent | null {
    for (const el of raw.elements) {
        const grp = el.grayTipElement?.groupElement;
        if (grp == null || grp.type == null) {
            continue;
        }
        const type = memberChangeType(grp.type);
        if (type === null) {
            return null;
        }
        const memberUid = grp.memberUid ?? "";
        const adminUid = grp.adminUid ?? "";
        const peerUin = String(raw.peerUin ?? "");
        const content: SatoriEventContent = {
            type,
            timestamp: toUnixSeconds(raw.msgTime) * MS_TO_SEC,
            guild: toGroupGuild(peerUin, raw.peerName),
            channel: { id: peerUin, type: 0 },
            member: toMember(memberUid, grp.memberNick, grp.memberRemark, uidToUinMap),
            user: toUser(toUinString(memberUid, uidToUinMap), grp.memberNick),
        };
        if (adminUid !== "" && adminUid !== memberUid) {
            content.operator = toUser(toUinString(adminUid, uidToUinMap), grp.adminNick);
        }
        return content;
    }
    return null;
}

/** 成员变动类型（MEMBER_ADD=added / QUIT=removed；其余 null）。 */
function memberChangeType(
    type: TipGroupElementType,
): "guild-member-added" | "guild-member-removed" | null {
    if (type === TipGroupElementType.MEMBER_ADD) {
        return "guild-member-added";
    }
    if (type === TipGroupElementType.QUIT) {
        return "guild-member-removed";
    }
    return null;
}

/** 构造群组（带可选群名）。 */
function toGroupGuild(id: string, name: string | undefined): Guild {
    const guild: Guild = { id };
    if (name !== undefined && name !== "") {
        guild.name = name;
    }
    return guild;
}

/** 构造群成员（user + 可选备注 nick）。 */
function toMember(
    uid: string,
    nick: string | null | undefined,
    remark: string | null | undefined,
    uidToUinMap: Map<string, string>,
): GuildMember {
    const member: GuildMember = { user: toUser(toUinString(uid, uidToUinMap), nick) };
    if (remark != null && remark !== "" && remark !== nick) {
        member.nick = remark;
    }
    return member;
}
