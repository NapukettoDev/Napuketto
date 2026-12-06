/**
 * OB11 收链路边界异步回填（自 adapter.ts 拆分）
 *
 * 翻译函数保持纯函数：uid→uin 批量转换、群发送者角色查询、sysmsg uid 解析、
 * 精华 message_id 反查等翻译前的异步查询在此完成，结果经 ctx 注入翻译。
 * 除 notice 路径（失败上抛 → 调用方丢弃整个事件，原语义）外查询均 fail-soft。
 */
import type { Friend, Peer, RawMessage } from "@napuketto/kernel";
import { ChatType, errorMessage, toCanonicalElements } from "@napuketto/kernel";
import { senderNickname } from "../internal/domain/raw-message.js";
import { firstNonEmptyString } from "../internal/domain/text.js";
import { resolveUidToUinWithFallback } from "../internal/domain/uid-uin.js";
import type { AdapterLoggerLike } from "../internal/infra/log.js";
import type { OneBotApi } from "./api/onebot-api.js";
import { collectReceiveNeeds, type ReceiveTranslateContext } from "./helper/index.js";
import type { SysMsgEnvelope, SysMsgField, SysMsgKindRuleOB11 } from "./helper/sysmsg.js";

const FRIEND_CACHE_TTL_MS = 60_000;

interface FriendLookupCache {
    byUid: Map<string, Friend>;
    byUin: Map<string, Friend>;
    expiresAt: number;
}

/** 回填器装配参数（api / 校准日志由 adapter 注入）。 */
export interface Ob11EnrichmentDeps {
    api: OneBotApi;
    logger?: AdapterLoggerLike | undefined;
}

/** OB11 收链路异步回填器。 */
export class Ob11Enrichment {
    private readonly api: OneBotApi;
    private readonly calibLogger: AdapterLoggerLike | undefined;
    private friendCache: FriendLookupCache | undefined;
    private friendListInFlight: Promise<FriendLookupCache | undefined> | undefined;

    constructor(deps: Ob11EnrichmentDeps) {
        this.api = deps.api;
        this.calibLogger = deps.logger;
    }

    /**
     * uid 批量 → uin（失败退空 Map：翻译层退化为 uid 数值，不阻塞请求上报）。
     *
     * 群成员口径（`getUinByUids`）解析不到的 uid 用资料详情兜底（issue #122）：
     * 好友申请的申请人通常不在任何群里，群口径必然失败，不回退会让 `user_id` 恒 0。
     * 批量 / 兜底的 fail-soft 留痕在共享原语内完成。
     */
    async uidToUinMap(uids: string[]): Promise<Map<string, string>> {
        return resolveUidToUinWithFallback(uids, {
            uidToUin: (batch) => this.api.uidToUin(batch),
            getUinByUid: (uid) => this.api.profileApi.getUinByUid(uid),
            logger: this.calibLogger,
            scope: "ob11",
            batchWarnMsg: "ob11: 请求 uid→uin 批量转换失败，退用 uid",
            profileFallback: true,
        });
    }

    /**
     * notice uid 批量转换（空集退空 Map）。失败上抛不吞：grayTip 解析宽容但
     * uid 查询炸掉时整个 notice 丢弃（与原 adapter 行为一致，调用方 catch）。
     */
    async noticeUidMap(uids: string[]): Promise<Map<string, string>> {
        if (uids.length === 0) {
            return new Map();
        }
        return this.api.uidToUin(uids);
    }

    /**
     * 消息事件翻译上下文（接收方向 ID 转换）。
     * at uid → 一次批量 uidToUin；群消息另查发送者角色（GroupCache 缓存优先，
     * 失败回退缺省 member）；reply 有效 NT msgId 经 MessageUnique.alloc 幂等登记，
     * 缺失 msgId 但含 msgSeq 时 fail-soft 拉取近段 60 条历史反查并登记。
     */
    async messageContext(msg: RawMessage): Promise<ReceiveTranslateContext> {
        const peer: Peer = { chatType: msg.chatType, peerUid: msg.peerUid };
        const { atUids, replyMsgIds, replyMsgSeqs } = collectReceiveNeeds(toCanonicalElements(msg));
        for (const msgId of replyMsgIds) {
            this.api.messageUnique.alloc(msgId, peer);
        }
        let uidToUin: Map<string, string> | undefined;
        if (atUids.length > 0) {
            try {
                uidToUin = await this.api.uidToUin(atUids);
            } catch (err) {
                // uid 解析失败：at 原样（uid），不阻塞事件上报（warn 留痕）
                this.calibLogger?.warn(
                    {
                        count: atUids.length,
                        error: errorMessage(err),
                    },
                    "ob11: 消息 at uid→uin 失败，at 原样",
                );
            }
        }
        const [replySeqToOb11Id, senderRole, resolvedNickname] = await Promise.all([
            this.resolveReplySeqs(peer, replyMsgSeqs),
            msg.chatType === ChatType.GROUP
                ? this.api.groupMemberRole(msg.peerUid, msg.senderUid)
                : Promise.resolve(undefined),
            msg.chatType !== ChatType.GROUP
                ? this.resolvePrivateSenderNickname(msg)
                : Promise.resolve(undefined),
        ]);
        return {
            ...(uidToUin !== undefined ? { uidToUin } : {}),
            ...(senderRole !== undefined ? { senderRole } : {}),
            ...(replySeqToOb11Id !== undefined ? { replySeqToOb11Id } : {}),
            ...(resolvedNickname !== undefined ? { senderNickname: resolvedNickname } : {}),
            msgIdToOb11Id: (msgId) => this.api.messageUnique.getMessageId(msgId),
        };
    }

    /**
     * 私聊发送者昵称回填：原生消息已带非空昵称时跳过查询，自身消息取 self.nickname，
     * 好友私聊通过 friendApi.getFriendList（TTL 缓存 + 并发去重，fail-soft）与 peerName 补全。
     */
    private async resolvePrivateSenderNickname(msg: RawMessage): Promise<string | undefined> {
        if (senderNickname(msg) !== "") {
            return undefined;
        }
        if (
            this.api.selfUin !== undefined &&
            this.api.selfUin !== "" &&
            String(msg.senderUin) === this.api.selfUin
        ) {
            return firstNonEmptyString(this.api.self?.nickname);
        }
        if (msg.chatType !== ChatType.C2C) {
            return firstNonEmptyString(msg.peerName);
        }
        const lookup = await this.getFriendLookup();
        const friend = lookup !== undefined ? this.findFriend(lookup, msg) : undefined;
        return firstNonEmptyString(friend?.nickname, msg.peerName);
    }

    private findFriend(lookup: FriendLookupCache, msg: RawMessage): Friend | undefined {
        if (msg.senderUid !== "") {
            const bySenderUid = lookup.byUid.get(msg.senderUid);
            if (bySenderUid !== undefined) {
                return bySenderUid;
            }
        }
        if (msg.senderUin !== "") {
            const bySenderUin = lookup.byUin.get(msg.senderUin);
            if (bySenderUin !== undefined) {
                return bySenderUin;
            }
        }
        if (msg.peerUid !== "") {
            const byPeerUid = lookup.byUid.get(msg.peerUid);
            if (byPeerUid !== undefined) {
                return byPeerUid;
            }
        }
        if (msg.peerUin !== "") {
            return lookup.byUin.get(msg.peerUin);
        }
        return undefined;
    }

    private getFriendLookup(): Promise<FriendLookupCache | undefined> {
        if (this.friendCache !== undefined && Date.now() < this.friendCache.expiresAt) {
            return Promise.resolve(this.friendCache);
        }
        if (typeof this.api.friendApi?.getFriendList !== "function") {
            return Promise.resolve(undefined);
        }
        if (this.friendListInFlight === undefined) {
            this.friendListInFlight = this.fetchFriendLookup().finally(() => {
                this.friendListInFlight = undefined;
            });
        }
        return this.friendListInFlight;
    }

    private async fetchFriendLookup(): Promise<FriendLookupCache | undefined> {
        try {
            const friends = await this.api.friendApi.getFriendList();
            const byUid = new Map<string, Friend>();
            const byUin = new Map<string, Friend>();
            for (const friend of friends) {
                if (friend.uid !== "") {
                    byUid.set(friend.uid, friend);
                }
                if (friend.uin !== null && friend.uin !== "") {
                    byUin.set(friend.uin, friend);
                }
            }
            const cache: FriendLookupCache = {
                byUid,
                byUin,
                expiresAt: Date.now() + FRIEND_CACHE_TTL_MS,
            };
            this.friendCache = cache;
            return cache;
        } catch (err) {
            this.calibLogger?.debug(
                { error: errorMessage(err) },
                "ob11: 好友列表读取失败，私聊发送者昵称回填退化",
            );
            return undefined;
        }
    }

    /**
     * reply 仅有 msgSeq 时，通过近段 60 条历史消息反查 NT msgId 并幂等分配 OB11 ID。
     * fail-soft：拉取失败或未命中不阻塞消息事件上报，未命中项由翻译层跳过不发 `"0"`。
     */
    private async resolveReplySeqs(
        peer: Peer,
        replyMsgSeqs: string[],
    ): Promise<Map<string, number> | undefined> {
        if (replyMsgSeqs.length === 0) {
            return undefined;
        }
        const msgs = await this.api.msgApi.fetchMessages(peer, { count: 60 }).catch((err) => {
            this.calibLogger?.debug(
                { peerUid: peer.peerUid, error: errorMessage(err) },
                "ob11: reply seq 反查近段历史拉取失败",
            );
            return [];
        });
        if (msgs.length === 0) {
            return undefined;
        }
        const pending = new Set(replyMsgSeqs);
        const out = new Map<string, number>();
        for (const m of msgs) {
            if (!pending.has(m.msgSeq) || m.msgId === "" || m.msgId === "0") {
                continue;
            }
            out.set(m.msgSeq, this.api.messageUnique.alloc(m.msgId, peer));
            pending.delete(m.msgSeq);
            if (pending.size === 0) {
                break;
            }
        }
        if (pending.size > 0) {
            this.calibLogger?.debug(
                { peerUid: peer.peerUid, missingSeqs: [...pending] },
                "ob11: reply seq 未在近段历史命中",
            );
        }
        return out.size > 0 ? out : undefined;
    }

    /** sysmsg 规则的 uid→uin 解析器（collectUids 声明才批量转换；失败/缺省恒 0）。 */
    async sysMsgUinResolver(
        rule: SysMsgKindRuleOB11,
        tree: readonly SysMsgField[],
        env: SysMsgEnvelope,
    ): Promise<(uid: string) => number> {
        if (rule.collectUids === undefined) {
            return () => 0;
        }
        const uids = rule.collectUids(tree, env).filter((uid) => uid !== "");
        if (uids.length === 0) {
            return () => 0;
        }
        try {
            const map = await this.api.uidToUin(uids);
            return (uid: string) => Number(map.get(uid) ?? 0);
        } catch (err) {
            this.calibLogger?.warn(
                {
                    msgType: env.msgType,
                    subType: env.subType,
                    count: uids.length,
                    error: errorMessage(err),
                },
                "ob11: sysmsg uid→uin 失败，实体 uin 恒 0",
            );
            return () => 0;
        }
    }

    /**
     * 精华 message_id 反查：msgSeq → 近段历史扫描（60 条，对齐 milky
     * resolveMsgIdBySeq fallback 层）→ MessageUnique.alloc 幂等分配（可被 get_msg
     * 反查的正确空间，对照 recall 的 msgSeq 错位）。未命中返回 null（跳过事件）。
     */
    async resolveEssenceMsgId(
        groupCode: string,
        seq: number,
        signal?: AbortSignal,
    ): Promise<number | null> {
        const peer = { chatType: ChatType.GROUP, peerUid: groupCode };
        const msgs = await this.api.msgApi.fetchMessages(peer, { count: 60 }).catch((err) => {
            this.calibLogger?.debug(
                { group: groupCode, error: errorMessage(err) },
                "ob11: 精华反查近段历史拉取失败",
            );
            return [];
        });
        if (signal?.aborted === true) {
            return null;
        }
        const hit = msgs.find((m) => Number(m.msgSeq) === seq);
        if (hit === undefined) {
            this.calibLogger?.warn(
                { group: groupCode, seq },
                "ob11: 精华 message_id 反查未命中（跳过事件）",
            );
            return null;
        }
        return this.api.messageUnique.alloc(hit.msgId, peer);
    }
}
