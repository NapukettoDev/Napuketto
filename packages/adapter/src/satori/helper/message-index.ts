/**
 * Satori 会话消息索引：维护 (chatType, peerUid, msgSeq) → msgId 与已见 msgId → peer。
 *
 * 撤回灰条经 Msg/onRecvMsg 到达时自身 msgId 可能是灰条 ID，需通过 msgSeq 反查
 * 原消息 64 位 msgId，保证 message-deleted.message.id 与 message-created / message.get 一致。
 * 仅保留近期有界窗口（FIFO 淘汰）。
 */
import type { ChatType, Peer, RawMessage } from "@napuketto/kernel";

/** 单个索引表最大容量（FIFO 淘汰，覆盖近期消息撤回窗口）。 */
export const MAX_MESSAGE_INDEX_ENTRIES = 4096;

interface MsgPeer {
    chatType: ChatType;
    peerUid: string;
}

/** Satori 近期消息 msgSeq ↔ msgId 索引。 */
export class SatoriMessageIndex {
    private readonly seqToMsgId = new Map<string, string>();
    private readonly msgIdToSeqKey = new Map<string, string>();
    private readonly msgIdToPeer = new Map<string, MsgPeer>();

    /** 登记收发/拉取到的真实消息（过滤空/占位 ID）。 */
    record(msg: RawMessage): void {
        if (msg.msgId === "" || msg.msgId === "0") {
            return;
        }
        const peer: MsgPeer = { chatType: msg.chatType, peerUid: msg.peerUid };
        this.recordPeer(msg.msgId, peer);
        const seq = typeof msg.msgSeq === "string" ? msg.msgSeq.trim() : "";
        if (seq !== "" && seq !== "0") {
            const key = seqKey(peer, seq);
            // 刷新插入序，避免高频相同 seq 过早被 FIFO 淘汰
            this.seqToMsgId.delete(key);
            this.seqToMsgId.set(key, msg.msgId);
            this.msgIdToSeqKey.set(msg.msgId, key);
            this.evictSeqMap();
        }
    }

    /** 登记主动发送返回的原消息 msgId（sendMessage 仅返回 msgId，无 msgSeq）。 */
    recordSent(peer: Peer, msgId: string): void {
        if (msgId === "" || msgId === "0") {
            return;
        }
        this.recordPeer(msgId, { chatType: peer.chatType, peerUid: peer.peerUid });
    }

    /** 按会话与 msgSeq 反查原消息 msgId。 */
    getMsgIdBySeq(peer: MsgPeer, seq: string): string | undefined {
        const trimmed = seq.trim();
        if (trimmed === "" || trimmed === "0") {
            return undefined;
        }
        return this.seqToMsgId.get(seqKey(peer, trimmed));
    }

    /** 检查 msgId 是否已登记为同一会话的真实消息 ID。 */
    hasMsgId(peer: MsgPeer, msgId: string): boolean {
        const recorded = this.msgIdToPeer.get(msgId);
        return (
            recorded !== undefined &&
            recorded.chatType === peer.chatType &&
            recorded.peerUid === peer.peerUid
        );
    }

    private recordPeer(msgId: string, peer: MsgPeer): void {
        this.msgIdToPeer.delete(msgId);
        this.msgIdToPeer.set(msgId, peer);
        while (this.msgIdToPeer.size > MAX_MESSAGE_INDEX_ENTRIES) {
            const oldest = this.msgIdToPeer.keys().next().value;
            if (oldest === undefined) {
                break;
            }
            this.msgIdToPeer.delete(oldest);
            const seqK = this.msgIdToSeqKey.get(oldest);
            if (seqK !== undefined) {
                if (this.seqToMsgId.get(seqK) === oldest) {
                    this.seqToMsgId.delete(seqK);
                }
                this.msgIdToSeqKey.delete(oldest);
            }
        }
    }

    private evictSeqMap(): void {
        while (this.seqToMsgId.size > MAX_MESSAGE_INDEX_ENTRIES) {
            const oldest = this.seqToMsgId.keys().next().value;
            if (oldest === undefined) {
                break;
            }
            this.seqToMsgId.delete(oldest);
        }
    }
}

function seqKey(peer: MsgPeer, seq: string): string {
    return JSON.stringify([peer.chatType, peer.peerUid, seq]);
}
