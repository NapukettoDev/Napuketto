/**
 * Milky 消息查询域动作：get_message / get_history_messages / get_forwarded_messages。
 * 入口是 message_seq（Milky ID 模型），经 seqIndex 反查 msgId；
 * get_forwarded_messages 经 seqIndex 转发索引（resId → peer）定位。
 */
import type { Friend, GroupMember, Peer, RawMessage } from "@napuketto/kernel";
import { ChatType, errorMessage, kernelError, toCanonicalElements } from "@napuketto/kernel";
import { z } from "zod";
import { hasGrayTip } from "../../internal/domain/gray-tip.js";
import { toUnixSeconds } from "../../internal/domain/raw-message.js";
import { firstNonEmptyString } from "../../internal/domain/text.js";
import type { MilkyApi } from "../api.js";
import {
    friendFallbackNickname,
    type ReceiveTranslateContext,
    toMessageReceiveEvent,
} from "../helper/event/translate.js";
import {
    groupListToEntity,
    toFriendEntity,
    toGroupEntity,
    toGroupMemberEntity,
} from "../helper/message/entities.js";
import { rawMessageToIncomingSegments } from "../helper/message/segments.js";
import type {
    FriendEntity,
    GetForwardedMessagesOutput,
    GetHistoryMessagesOutput,
    GetMessageOutput,
    GroupEntity,
    IncomingForwardedMessage,
    IncomingMessage,
    MessageScene,
} from "../types.js";
import { defineMilkyAction, type MilkyAction } from "./base-action.js";

/** get_message / mark_message_as_read 共入参（场景 + 对端 + seq）。 */
export const peerMessageFields = {
    message_scene: z.enum(["friend", "group", "temp"]),
    peer_id: z.number().int().min(10001),
    message_seq: z.number().int().min(0),
} as const;

/** 历史消息默认条数（规范 default 20）。 */
const HISTORY_DEFAULT_LIMIT = 20;
const HISTORY_MAX_LIMIT = 100;

interface HistoryGroupData {
    group: GroupEntity;
    members: Map<string, GroupMember>;
}

/** 消息查询域动作工厂（get_message / get_history_messages / get_forwarded_messages）。 */
export function createMessageQueryActions(api: MilkyApi): MilkyAction[] {
    return [
        defineMilkyAction({
            name: "get_message",
            schema: z.object({ ...peerMessageFields }),
            handle: async (payload: {
                message_scene: MessageScene;
                peer_id: number;
                message_seq: number;
            }): Promise<GetMessageOutput> => {
                const peer = await api.resolvePeer(payload.message_scene, payload.peer_id);
                const msgId = await api.resolveMsgIdBySeq(peer, payload.message_seq, peer.chatType);
                if (msgId === undefined) {
                    throw kernelError(`消息 ${payload.message_seq} 不存在`, "NOT_FOUND");
                }
                const [msg] = await api.msgApi.fetchMsgsByMsgId(peer, [msgId]);
                if (msg === undefined) {
                    throw kernelError(`消息 ${payload.message_seq} 不存在`, "NOT_FOUND");
                }
                api.seqIndex.record(msg);
                return {
                    message: await translateWithEntities(
                        api,
                        payload.message_scene,
                        peer,
                        payload.peer_id,
                        msg,
                    ),
                };
            },
        }),
        defineMilkyAction({
            name: "get_history_messages",
            schema: z.object({
                message_scene: z.enum(["friend", "group", "temp"]),
                peer_id: z.number().int().min(10001),
                start_message_seq: z.number().int().min(0).nullable().optional(),
                limit: z.number().int().min(0).max(HISTORY_MAX_LIMIT).nullable().optional(),
            }),
            handle: async (payload: {
                message_scene: MessageScene;
                peer_id: number;
                start_message_seq?: number | null | undefined;
                limit?: number | null | undefined;
            }): Promise<GetHistoryMessagesOutput> => {
                const limit = payload.limit ?? HISTORY_DEFAULT_LIMIT;
                if (limit === 0) {
                    return { messages: [], next_message_seq: null };
                }
                const peer = await api.resolvePeer(payload.message_scene, payload.peer_id);
                const anchor = await resolveAnchor(api, peer, payload.start_message_seq);
                const page = await fetchHistoryPage(api, peer, anchor, limit + 1);
                const delivered = page.slice(0, limit);
                const next = page[limit];
                const groupData =
                    delivered.length > 0 && payload.message_scene === "group"
                        ? await loadGroupData(api, peer.peerUid)
                        : null;
                const friendData =
                    delivered.length > 0 && payload.message_scene === "friend"
                        ? await loadFriend(api, peer.peerUid, String(payload.peer_id), delivered[0])
                        : undefined;
                delivered.sort((a, b) => Number(a.msgSeq) - Number(b.msgSeq));
                return {
                    messages: delivered.map((msg) =>
                        translateHistoryMessage(
                            api,
                            msg,
                            peer.peerUid,
                            String(payload.peer_id),
                            groupData,
                            friendData,
                        ),
                    ),
                    next_message_seq: next === undefined ? null : Number(next.msgSeq),
                };
            },
        }),
        defineMilkyAction({
            name: "get_forwarded_messages",
            schema: z.object({ forward_id: z.string().min(1) }),
            handle: async (payload: {
                forward_id: string;
            }): Promise<GetForwardedMessagesOutput> => {
                const entry = api.seqIndex.resolveForward(payload.forward_id);
                if (entry === undefined) {
                    throw kernelError(
                        `转发消息 ${payload.forward_id} 不存在（未登记）`,
                        "NOT_FOUND",
                    );
                }
                const peer: Peer = { chatType: entry.chatType, peerUid: entry.peerUid };
                const msgs = await api.msgApi.fetchForwardMessage(peer, entry.msgId);
                for (const m of msgs) {
                    api.seqIndex.record(m);
                }
                const uidToUin = await collectAtUidToUin(api, msgs);
                const messages: IncomingForwardedMessage[] = [];
                for (const m of msgs) {
                    messages.push({
                        message_seq: Number(m.msgSeq),
                        sender_name: await senderNameOf(api, m),
                        avatar_url: avatarUrlOf(m.senderUin),
                        time: toUnixSeconds(m.msgTime),
                        segments: rawMessageToIncomingSegments(
                            m,
                            uidToUin.size > 0 ? { uidToUin } : {},
                        ),
                    });
                }
                return { messages };
            },
        }),
    ];
}

/** ---------- 内部辅助 ---------- */

/** 实体回填（group/friend 场景补全实体）→ IncomingMessage。 */
async function translateWithEntities(
    api: MilkyApi,
    scene: MessageScene,
    peer: Peer,
    peerId: number,
    msg: RawMessage,
): Promise<IncomingMessage> {
    const ctx: ReceiveTranslateContext = { selfUin: api.self.uin };
    if (scene === "group") {
        const [group, member] = await Promise.all([
            loadGroupEntity(api, peer.peerUid),
            api.groupCache?.getMember(peer.peerUid, msg.senderUid).catch((err) => {
                api.logger?.debug(
                    {
                        group: peer.peerUid,
                        member: msg.senderUid,
                        error: errorMessage(err),
                    },
                    "milky: 群成员缓存读取失败，实体回填退化",
                );
                return undefined;
            }),
        ]);
        ctx.groupEntity = group;
        ctx.groupMemberEntity = toGroupMemberEntity(member, peer.peerUid, msg.senderUin);
    } else if (scene === "friend") {
        const peerUin = String(peerId);
        const friend = await loadFriend(api, peer.peerUid, peerUin, msg);
        if (friend !== undefined) {
            ctx.friendEntity = buildFriendEntity(friend, msg, api.self.uin, peerUin);
        }
    }
    return toMessageReceiveEvent(msg, ctx).data;
}

/** start_message_seq → 锚点 msgId（给了 seq 却反查不到 = NOT_FOUND）。 */
async function resolveAnchor(
    api: MilkyApi,
    peer: Peer,
    startSeq: number | null | undefined,
): Promise<string | undefined> {
    if (startSeq === undefined || startSeq === null) {
        return undefined;
    }
    const msgId = await api.resolveMsgIdBySeq(peer, startSeq, peer.chatType);
    if (msgId === undefined) {
        throw kernelError(`起始消息 ${startSeq} 不存在`, "NOT_FOUND");
    }
    return msgId;
}

/** 原生可返回短页，也可把游标消息放进响应；跳过 grayTip 占位避免 seq 重复游标。 */
async function fetchHistoryPage(
    api: MilkyApi,
    peer: Peer,
    start: string | undefined,
    count: number,
): Promise<RawMessage[]> {
    const messages = new Map<string, RawMessage>();
    const seen = new Set<string>();
    let cursor = start;
    while (messages.size < count) {
        const remaining = count - messages.size;
        const raw = await api.msgApi.fetchMessages(peer, {
            count: Math.min(remaining + (cursor === undefined ? 0 : 1), HISTORY_MAX_LIMIT),
            ...(cursor === undefined ? {} : { msgId: cursor }),
        });
        if (
            start !== undefined &&
            cursor === start &&
            messages.size === 0 &&
            !raw.some(({ msgId }) => msgId === start)
        ) {
            const [anchor] = await api.msgApi.fetchMsgsByMsgId(peer, [start]);
            if (anchor?.msgId === start) {
                seen.add(start);
                if (!hasGrayTip(anchor)) {
                    messages.set(start, anchor);
                }
            }
        }
        const anchor = raw.findIndex(({ msgId }) => msgId === cursor);
        const offset = cursor === start && messages.size === 0 ? 0 : 1;
        let advanced = false;
        for (const msg of raw.slice(Math.max(0, anchor + offset))) {
            if (msg.msgId === "" || seen.has(msg.msgId)) {
                continue;
            }
            seen.add(msg.msgId);
            cursor = msg.msgId;
            advanced = true;
            if (!hasGrayTip(msg)) {
                messages.set(msg.msgId, msg);
            }
        }
        if (!advanced) {
            break;
        }
    }
    const page = [...messages.values()].slice(0, count);
    for (const msg of page) {
        api.seqIndex.record(msg);
    }
    return page;
}

async function loadGroupEntity(api: MilkyApi, groupCode: string): Promise<GroupEntity> {
    try {
        const detail = await (api.groupCache?.getGroupDetail(groupCode) ??
            api.groupApi.getGroupInfo(groupCode));
        return toGroupEntity(detail, groupCode);
    } catch (err) {
        api.logger?.debug({ group: groupCode, error: errorMessage(err) }, "milky: 群详情不可用");
        const summary = await api.groupCache?.getGroup(groupCode).catch((error) => {
            api.logger?.warn(
                { group: groupCode, error: errorMessage(error) },
                "milky: 群列表查询失败",
            );
            return undefined;
        });
        return summary === undefined
            ? toGroupEntity(undefined, groupCode)
            : groupListToEntity(summary);
    }
}

async function loadGroupData(api: MilkyApi, groupCode: string): Promise<HistoryGroupData> {
    const [group, members] = await Promise.all([
        loadGroupEntity(api, groupCode),
        (api.groupCache?.getMembers(groupCode) ?? api.groupApi.getGroupMemberList(groupCode)).catch(
            (err) => {
                api.logger?.warn(
                    { group: groupCode, error: errorMessage(err) },
                    "milky: 群成员列表查询失败",
                );
                return [];
            },
        ),
    ]);
    return { group, members: new Map(members.map((member) => [member.uid, member])) };
}

async function loadFriend(
    api: MilkyApi,
    peerUid: string,
    peerUin: string,
    msg?: RawMessage,
): Promise<Friend | undefined> {
    if (typeof api.friendApi?.getFriendList !== "function") {
        return undefined;
    }
    try {
        const friends = await api.friendApi.getFriendList();
        const uidSet = new Set([peerUid, msg?.peerUid ?? ""].filter((v) => v !== ""));
        if (uidSet.size > 0) {
            const byUid = friends.find((friend) => friend.uid !== "" && uidSet.has(friend.uid));
            if (byUid !== undefined) {
                return byUid;
            }
        }
        const uinSet = new Set([msg?.peerUin ?? "", peerUin].filter((v) => v !== ""));
        if (uinSet.size > 0) {
            return friends.find(
                (friend) => friend.uin !== null && friend.uin !== "" && uinSet.has(friend.uin),
            );
        }
        return undefined;
    } catch (err) {
        api.logger?.debug(
            { peerUid, peerUin, error: errorMessage(err) },
            "milky: 好友列表读取失败，实体回填退化",
        );
        return undefined;
    }
}

function buildFriendEntity(
    friend: Friend,
    msg: RawMessage,
    selfUin: string,
    peerUin: string,
): FriendEntity {
    const fallbackNick = friendFallbackNickname(msg, selfUin);
    const uin = firstNonEmptyString(friend.uin, msg.peerUin, peerUin) ?? "0";
    // toFriendEntity 直接读 friend.nickname 与 friend.uin；空串或 null 需先归一避免覆盖兜底值。
    return toFriendEntity(
        {
            ...friend,
            uin,
            nickname: firstNonEmptyString(friend.nickname, fallbackNick) ?? "",
        },
        uin,
        fallbackNick,
    );
}

/** 单条历史消息 → IncomingMessage（群/好友场景注入实体，fail-soft）。 */
function translateHistoryMessage(
    api: MilkyApi,
    msg: RawMessage,
    peerUid: string,
    peerUin: string,
    groupData: HistoryGroupData | null,
    friendData: Friend | undefined,
): IncomingMessage {
    const ctx: ReceiveTranslateContext = { selfUin: api.self.uin };
    if (groupData !== null) {
        ctx.groupEntity = groupData.group;
        const member = groupData.members.get(msg.senderUid);
        if (member !== undefined) {
            ctx.groupMemberEntity = toGroupMemberEntity(member, peerUid, msg.senderUin);
        }
    } else if (friendData !== undefined) {
        ctx.friendEntity = buildFriendEntity(friendData, msg, api.self.uin, peerUin);
    }
    return toMessageReceiveEvent(msg, ctx).data;
}

/** at 段 uid → uin 批量转换（mention 翻译；失败退空 Map）。 */
async function collectAtUidToUin(api: MilkyApi, msgs: RawMessage[]): Promise<Map<string, string>> {
    const uids = new Set<string>();
    for (const m of msgs) {
        for (const el of toCanonicalElements(m)) {
            if (el.type === "at" && el.target !== "all") {
                uids.add(el.target);
            }
        }
    }
    if (uids.size === 0) {
        return new Map();
    }
    return await api.uidToUin([...uids]).catch((err) => {
        api.logger?.warn(
            { count: uids.size, error: errorMessage(err) },
            "milky: 历史 at uid→uin 失败，mention 段跳过",
        );
        return new Map<string, string>();
    });
}

/** 发送者名（群场景成员缓存昵称/名片，失败退 uin 字符串）。 */
async function senderNameOf(api: MilkyApi, msg: RawMessage): Promise<string> {
    if (api.groupCache !== undefined && msg.chatType === ChatType.GROUP) {
        const member = await api.groupCache.getMember(msg.peerUid, msg.senderUid).catch((err) => {
            api.logger?.debug(
                {
                    group: msg.peerUid,
                    member: msg.senderUid,
                    error: errorMessage(err),
                },
                "milky: 发送者成员缓存读取失败，退 uin 字符串",
            );
            return undefined;
        });
        const name =
            member?.cardName !== undefined && member.cardName !== ""
                ? member.cardName
                : member?.nick;
        if (name !== undefined && name !== "") {
            return name;
        }
    }
    return msg.senderUin;
}

/** QQ 头像 URL（公开头像服务，640px）。 */
function avatarUrlOf(uin: string): string {
    return uin === "" ? "" : `https://q1.qlogo.cn/g?b=qq&nk=${uin}&s=640`;
}
