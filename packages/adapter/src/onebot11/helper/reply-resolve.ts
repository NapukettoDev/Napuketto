/**
 * OB11 入站 reply 引用解析助手。
 *
 * QQNT 入站 replyElement 的 replayMsgId 即使非 `"0"`，也可能与同会话原消息的真实
 * msgId 不一致，直接 alloc 会分配出新的 OB11 message_id 并导致 get_msg 返回 102。
 * 本模块统一按以下优先级解析并登记：
 *  1. 命中同会话 MessageUnique seq 索引 → 直接复用原消息 OB11 ID；
 *  2. 命中同会话已登记的 msgId → 直接复用既有 OB11 ID；
 *  3. 未命中且含有效 msgSeq → fail-soft 拉取近段 60 条历史按同会话 msgSeq 精确匹配；
 *  4. 仍未命中且含有效 msgId → 回退到 MessageUnique.alloc(msgId, peer)。
 */
import type { Peer, RawMessage } from "@napuketto/kernel";
import { errorMessage } from "@napuketto/kernel";
import type { AdapterLoggerLike } from "../../internal/infra/log.js";
import type { ReceiveReplyRef } from "./data.js";
import type { MessageUnique } from "./message-unique.js";

const RECENT_HISTORY_LOOKUP_COUNT = 60;

export interface ReplyResolveDeps {
    messageUnique: MessageUnique;
    fetchMessages: (peer: Peer, query: { count: number }) => Promise<RawMessage[]>;
    logger?: AdapterLoggerLike | undefined;
}

function isSamePeer(a: Peer | undefined, b: Peer): boolean {
    return a !== undefined && a.chatType === b.chatType && a.peerUid === b.peerUid;
}

function isValidId(value: string | undefined): value is string {
    return value !== undefined && value !== "" && value !== "0";
}

function resolveReplyRefsLocally(
    peer: Peer,
    replyRefs: readonly ReceiveReplyRef[],
    messageUnique: MessageUnique,
): {
    replySeqToOb11Id: Map<string, number>;
    pendingSeqFallbacks: Map<string, string | undefined>;
} {
    const replySeqToOb11Id = new Map<string, number>();
    const pendingSeqFallbacks = new Map<string, string | undefined>();
    for (const ref of replyRefs) {
        if (ref.msgSeq !== undefined) {
            const indexedMsgId = messageUnique.getMsgIdBySeq(peer, ref.msgSeq);
            if (isValidId(indexedMsgId)) {
                replySeqToOb11Id.set(ref.msgSeq, messageUnique.alloc(indexedMsgId, peer));
                continue;
            }
        }
        if (
            ref.msgId !== undefined &&
            messageUnique.getMessageId(ref.msgId) !== undefined &&
            isSamePeer(messageUnique.getPeer(ref.msgId), peer)
        ) {
            continue;
        }
        if (ref.msgSeq !== undefined) {
            const existingFallback = pendingSeqFallbacks.get(ref.msgSeq);
            if (existingFallback === undefined) {
                pendingSeqFallbacks.set(ref.msgSeq, ref.msgId);
            }
            continue;
        }
        if (ref.msgId !== undefined) {
            messageUnique.alloc(ref.msgId, peer);
        }
    }
    return { replySeqToOb11Id, pendingSeqFallbacks };
}

async function resolvePendingReplySeqs(
    peer: Peer,
    pendingSeqFallbacks: Map<string, string | undefined>,
    replySeqToOb11Id: Map<string, number>,
    deps: ReplyResolveDeps,
): Promise<void> {
    const msgs = await deps
        .fetchMessages(peer, { count: RECENT_HISTORY_LOOKUP_COUNT })
        .catch((err: unknown) => {
            deps.logger?.debug(
                { peerUid: peer.peerUid, error: errorMessage(err) },
                "ob11: reply seq 反查近段历史拉取失败",
            );
            return [];
        });
    for (const m of msgs) {
        if (
            m.chatType !== peer.chatType ||
            m.peerUid !== peer.peerUid ||
            !pendingSeqFallbacks.has(m.msgSeq) ||
            !isValidId(m.msgId)
        ) {
            continue;
        }
        replySeqToOb11Id.set(m.msgSeq, deps.messageUnique.allocMessage(m));
        pendingSeqFallbacks.delete(m.msgSeq);
        if (pendingSeqFallbacks.size === 0) {
            return;
        }
    }
    for (const fallbackMsgId of pendingSeqFallbacks.values()) {
        if (fallbackMsgId !== undefined) {
            deps.messageUnique.alloc(fallbackMsgId, peer);
        }
    }
    deps.logger?.debug(
        { peerUid: peer.peerUid, missingSeqs: [...pendingSeqFallbacks.keys()] },
        "ob11: reply seq 未在近段历史命中",
    );
}

/**
 * 解析并登记消息中的 reply 引用，返回 msgSeq → OB11 message_id 映射表。
 * 无法在本地索引与近段历史命中的 seq，若携带备用 msgId 则回退幂等登记。
 */
export async function resolveReplyRefs(
    peer: Peer,
    replyRefs: readonly ReceiveReplyRef[],
    deps: ReplyResolveDeps,
): Promise<Map<string, number> | undefined> {
    if (replyRefs.length === 0) {
        return undefined;
    }
    const { replySeqToOb11Id, pendingSeqFallbacks } = resolveReplyRefsLocally(
        peer,
        replyRefs,
        deps.messageUnique,
    );
    if (pendingSeqFallbacks.size > 0) {
        await resolvePendingReplySeqs(peer, pendingSeqFallbacks, replySeqToOb11Id, deps);
    }
    return replySeqToOb11Id.size > 0 ? replySeqToOb11Id : undefined;
}
