/**
 * 消息读取域动作
 *
 * - get_msg：message_id → msgId + peer（MessageUnique 反查）→ 拉消息 → OB11 消息信息
 * - get_group_msg_history（go-cqhttp 扩展）/ get_friend_msg_history（NapCat 扩展）：
 *   拉取历史消息 → at uid 批量转换 → OB11 消息信息数组（共享 fetchAndTranslateHistory）
 */

import {
    ChatType,
    errorMessage,
    kernelError,
    type Peer,
    type RawMessage,
    toCanonicalElements,
} from "@napuketto/kernel";
import { z } from "zod";
import type { OneBotApi } from "../../api/onebot-api.js";
import {
    collectReceiveNeeds,
    type GroupSenderRole,
    type ReceiveReplyRef,
    type ReceiveTranslateContext,
    resolveReplyRefs,
    toOb11MessageInfo,
} from "../../helper/index.js";
import type { OB11MessageInfo } from "../../types/index.js";
import {
    defineOb11Action,
    fetchMsgById,
    type Ob11Action,
    positiveIdSchema,
    resolveUid,
} from "../base-action.js";

const getMsgSchema = z.object({
    message_id: z.union([z.number(), z.string()]),
});

/** 历史消息依赖（OneBotApi 视图，由装配方注入）。 */
export type MsgHistoryDeps = Pick<
    OneBotApi,
    "msgApi" | "messageUnique" | "uidToUin" | "groupMemberRoles" | "logger"
>;

/** 默认历史消息条数。 */
const DEFAULT_HISTORY_COUNT = 20;

/** 历史消息公共参数（message_seq / count / 反向排序）。 */
const msgHistoryParamsSchema = {
    /** 起始消息序号（message_seq，缺省从最新拉）。 */
    message_seq: z.union([z.number(), z.string()]).optional(),
    count: z.number().int().min(0).max(100).default(DEFAULT_HISTORY_COUNT),
    /** 是否反向排序（NapCat 扩展）。 */
    reverse_order: z.boolean().optional(),
    reverseOrder: z.boolean().optional(),
} as const;

const HISTORY_LOOKUP_LIMIT = 100;

async function findHistoryAnchor(peer: Peer, seq: string, deps: MsgHistoryDeps): Promise<string> {
    const { messageUnique, msgApi } = deps;
    const indexed = messageUnique.getMsgIdBySeq(peer, seq);
    if (indexed !== undefined) return indexed;

    const recent = await readHistoryPage(peer, HISTORY_LOOKUP_LIMIT, msgApi);
    const match = recent.find((msg) => msg.msgSeq === seq || msg.msgId === seq);
    if (match !== undefined) return match.msgId;

    const msgId = messageUnique.getMsgId(Number(seq));
    const messagePeer = msgId === undefined ? undefined : messageUnique.getPeer(msgId);
    if (
        msgId !== undefined &&
        messagePeer?.chatType === peer.chatType &&
        messagePeer.peerUid === peer.peerUid
    ) {
        return msgId;
    }
    // 早期客户端也会用原生 msgId 当作游标。
    const [raw] = await msgApi.fetchMsgsByMsgId(peer, [seq]);
    if (raw !== undefined) return raw.msgId;
    throw kernelError(`消息 ${seq} 不存在`, "NOT_FOUND");
}

async function readHistoryPage(
    peer: Peer,
    count: number,
    msgApi: MsgHistoryDeps["msgApi"],
    anchor?: string,
): Promise<RawMessage[]> {
    const messages: RawMessage[] =
        anchor === undefined ? [] : await msgApi.fetchMsgsByMsgId(peer, [anchor]);
    const seen = new Set(messages.map((msg) => msg.msgId));
    let cursor = anchor;
    while (messages.length < count) {
        const page = await msgApi.fetchMessages(peer, {
            // 部分原生响应可能包含游标本身。
            count: Math.min(
                count - messages.length + Number(cursor !== undefined),
                HISTORY_LOOKUP_LIMIT,
            ),
            ...(cursor === undefined ? {} : { msgId: cursor }),
        });
        const anchorIndex = page.findIndex(({ msgId }) => msgId === cursor);
        const older = page
            .slice(anchorIndex + 1)
            .filter(({ msgId }) => !seen.has(msgId) && msgId !== cursor);
        if (older.length === 0) break;
        for (const msg of older) {
            if (seen.has(msg.msgId)) continue;
            seen.add(msg.msgId);
            messages.push(msg);
        }
        cursor = messages.at(-1)?.msgId;
    }
    return messages.slice(0, count);
}

/**
 * 拉取历史消息并翻译为 OB11 消息信息数组。
 * 收集全部消息 at uid → 一次批量 uidToUin → 上下文注入。
 * 群聊另取发送者角色表（GroupCache 一次整表读取，失败回退缺省 member）。
 */
async function fetchAndTranslateHistory(
    peer: Peer,
    messageSeq: number | string | undefined,
    count: number,
    deps: MsgHistoryDeps,
): Promise<{ messages: OB11MessageInfo[] }> {
    if (count === 0) return { messages: [] };
    const seq = messageSeq === undefined ? "0" : String(messageSeq);
    const anchor = seq === "0" || seq === "" ? undefined : await findHistoryAnchor(peer, seq, deps);
    const msgs = await readHistoryPage(peer, count, deps.msgApi, anchor);
    // 收集全部消息 at uid → 一次批量 uidToUin；reply 优先复用同会话 seq 索引与本批历史 seq 映射，
    // 未命中再回退到 msgId 幂等登记。
    const atUids = new Set<string>();
    const replyRefs: ReceiveReplyRef[] = [];
    const seqToMsgId = new Map<string, string>();
    for (const m of msgs) {
        if (m.msgSeq !== "" && m.msgSeq !== "0" && m.msgId !== "" && m.msgId !== "0") {
            seqToMsgId.set(m.msgSeq, m.msgId);
        }
        const { atUids: uids, replyRefs: refs } = collectReceiveNeeds(toCanonicalElements(m));
        for (const u of uids) {
            atUids.add(u);
        }
        for (const ref of refs) {
            replyRefs.push(ref);
        }
    }
    const replySeqToOb11Id = new Map<string, number>();
    for (const ref of replyRefs) {
        if (ref.msgSeq !== undefined) {
            const hitMsgId =
                deps.messageUnique.getMsgIdBySeq(peer, ref.msgSeq) ?? seqToMsgId.get(ref.msgSeq);
            if (hitMsgId !== undefined && hitMsgId !== "" && hitMsgId !== "0") {
                replySeqToOb11Id.set(ref.msgSeq, deps.messageUnique.alloc(hitMsgId, peer));
                continue;
            }
        }
        if (ref.msgId !== undefined) {
            deps.messageUnique.alloc(ref.msgId, peer);
        }
    }
    let uidToUin: Map<string, string> | undefined;
    if (atUids.size > 0) {
        try {
            uidToUin = await deps.uidToUin([...atUids]);
        } catch (err) {
            deps.logger?.warn(
                { count: atUids.size, error: errorMessage(err) },
                "ob11: 历史消息 at uid→uin 失败",
            );
        }
    }
    const ctx: ReceiveTranslateContext = {
        ...(uidToUin !== undefined ? { uidToUin } : {}),
        ...(replySeqToOb11Id.size > 0 ? { replySeqToOb11Id } : {}),
        msgIdToOb11Id: (m) => deps.messageUnique.getMessageId(m),
    };
    let senderRoles: Map<string, GroupSenderRole> | undefined;
    if (peer.chatType === ChatType.GROUP) {
        senderRoles = await deps.groupMemberRoles(peer.peerUid);
    }
    return {
        messages: msgs.map((msg) => {
            const role = senderRoles?.get(msg.senderUid);
            return toOb11MessageInfo(msg, deps.messageUnique, {
                ...ctx,
                ...(role !== undefined ? { senderRole: role } : {}),
            });
        }),
    };
}

const getGroupMsgHistorySchema = z.object({
    group_id: positiveIdSchema,
    ...msgHistoryParamsSchema,
});

const getFriendMsgHistorySchema = z.object({
    user_id: positiveIdSchema,
    ...msgHistoryParamsSchema,
});

/** 消息读取域动作工厂（get_msg / get_group_msg_history / get_friend_msg_history）。 */
async function ensureGetMsgImages(msg: RawMessage, api: OneBotApi): Promise<RawMessage> {
    if (typeof api.msgApi.ensureMessageImages !== "function") {
        return msg;
    }
    try {
        return await api.msgApi.ensureMessageImages(msg, {
            signal: api.mediaCache.downloadSignal,
        });
    } catch (err) {
        // 补下载失败不阻断 get_msg，回退返回原消息（由 canonical 层按缺失裁决）。
        api.logger?.warn(
            { msgId: msg.msgId, error: errorMessage(err) },
            "ob11: get_msg 原生图片补下载失败，回退原消息",
        );
        return msg;
    }
}

export function createHistoryActions(api: OneBotApi): Ob11Action[] {
    return [
        defineOb11Action({
            name: "get_msg",
            schema: getMsgSchema,
            handle: async (payload): Promise<OB11MessageInfo> => {
                const fetched = await fetchMsgById(
                    payload.message_id,
                    api.messageUnique,
                    api.msgApi,
                );
                const msg = await ensureGetMsgImages(fetched.msg, api);
                // 收集 at uid → 批量 uidToUin；reply 优先按同会话 seq 索引/近段历史校准，再回退 msgId 登记
                const elements = toCanonicalElements(msg);
                const { atUids, replyRefs } = collectReceiveNeeds(elements);
                const peer = { chatType: msg.chatType, peerUid: msg.peerUid };
                const replySeqToOb11Id = await resolveReplyRefs(peer, replyRefs, {
                    messageUnique: api.messageUnique,
                    fetchMessages: (targetPeer, query) =>
                        api.msgApi.fetchMessages(targetPeer, query),
                    logger: api.logger,
                });
                let uidToUin: Map<string, string> | undefined;
                if (atUids.length > 0) {
                    try {
                        uidToUin = await api.uidToUin(atUids);
                    } catch (err) {
                        api.logger?.warn(
                            {
                                count: atUids.length,
                                error: errorMessage(err),
                            },
                            "ob11: get_msg at uid→uin 失败",
                        );
                    }
                }
                // 群消息查发送者角色（GroupCache 缓存优先；失败回退缺省 member）
                const senderRole =
                    msg.chatType === ChatType.GROUP
                        ? await api.groupMemberRole(msg.peerUid, msg.senderUid)
                        : undefined;
                const ctx: ReceiveTranslateContext = {
                    ...(uidToUin !== undefined ? { uidToUin } : {}),
                    ...(senderRole !== undefined ? { senderRole } : {}),
                    ...(replySeqToOb11Id !== undefined ? { replySeqToOb11Id } : {}),
                    msgIdToOb11Id: (m) => api.messageUnique.getMessageId(m),
                };
                return toOb11MessageInfo(msg, api.messageUnique, ctx);
            },
        }),
        defineOb11Action({
            name: "get_group_msg_history",
            schema: getGroupMsgHistorySchema,
            handle: async (payload) => {
                const peer = { chatType: ChatType.GROUP, peerUid: String(payload.group_id) };
                return await fetchAndTranslateHistory(
                    peer,
                    payload.message_seq,
                    payload.count,
                    api,
                );
            },
        }),
        defineOb11Action({
            name: "get_friend_msg_history",
            schema: getFriendMsgHistorySchema,
            handle: async (payload) => {
                const uid = await resolveUid(String(payload.user_id), api.uinToUid);
                const peer = { chatType: ChatType.C2C, peerUid: uid };
                return await fetchAndTranslateHistory(
                    peer,
                    payload.message_seq,
                    payload.count,
                    api,
                );
            },
        }),
    ];
}
