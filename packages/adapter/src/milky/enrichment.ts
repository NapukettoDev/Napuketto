/**
 * Milky 收链路边界异步回填（自 adapter.ts 拆分）
 *
 * 翻译函数保持纯函数：uid→uin 批量转换、群实体（getGroupInfo / getGroupMember
 * 缓存优先）等翻译前的异步查询在此完成，结果经 ctx 注入翻译。查询全部
 * fail-soft，不阻塞事件上报。
 */
import type { CanonicalElement, Friend, RawMessage } from "@napuketto/kernel";
import { ChatType, errorMessage } from "@napuketto/kernel";
import { senderNickname } from "../internal/domain/raw-message.js";
import { firstNonEmptyString } from "../internal/domain/text.js";
import { resolveUidToUinWithFallback } from "../internal/domain/uid-uin.js";
import type { MilkyApi } from "./api.js";
import type { ReceiveTranslateContext } from "./helper/event/translate.js";
import { toFriendEntity, toGroupEntity, toGroupMemberEntity } from "./helper/message/entities.js";

const FRIEND_CACHE_TTL_MS = 60_000;

interface FriendLookupCache {
    byUid: Map<string, Friend>;
    byUin: Map<string, Friend>;
    expiresAt: number;
}

/** 回填器装配参数（api 由 adapter 注入）。 */
export interface MilkyEnrichmentDeps {
    api: MilkyApi;
}

/** uid→uin 解析选项。 */
export interface ResolveUidToUinOptions {
    /** 群口径未命中时用资料详情兜底（好友申请等弱身份场景；issue #122）。 */
    profileFallback?: boolean;
}

/** Milky 收链路异步回填器。 */
export class MilkyEnrichment {
    private readonly api: MilkyApi;
    private friendCache: FriendLookupCache | undefined;
    private friendListInFlight: Promise<FriendLookupCache | undefined> | undefined;

    constructor(deps: MilkyEnrichmentDeps) {
        this.api = deps.api;
    }

    /**
     * uid 批量 → uin（空集返回 undefined 语义：调用方据此决定是否展开 `uidToUin`
     * 属性，空 Map 与「未查询」在事件载荷上不同）。
     *
     * `profileFallback` 时才做资料详情兜底（issue #122）：好友申请的申请人通常不在
     * 任何群里，群口径必然命中不了；而 grayTip 一类高频路径不做兜底——群口径整体失败
     * 时逐 uid 打 IPC 会把收链路拖垮。批量 / 兜底的 fail-soft 留痕在共享原语内完成。
     */
    async resolveUidToUin(
        uids: string[],
        options: ResolveUidToUinOptions = {},
    ): Promise<Map<string, string> | undefined> {
        const unique = [...new Set(uids.filter((uid) => uid !== ""))];
        if (unique.length === 0) {
            return undefined;
        }
        return resolveUidToUinWithFallback(unique, {
            uidToUin: (batch) => this.api.uidToUin(batch),
            getUinByUid: (uid) => this.api.profileApi.getUinByUid(uid),
            logger: this.api.logger,
            scope: "milky",
            batchWarnMsg: "milky: uid→uin 批量转换失败，事件退用 uid",
            profileFallback: options.profileFallback === true,
        });
    }

    /** at uid → uin 批量转换（mention.user_id 用；失败 mention 段跳过）。 */
    async fillMentionUids(
        elements: CanonicalElement[],
        ctx: ReceiveTranslateContext,
    ): Promise<void> {
        const atUids = elements
            .filter(
                (el): el is Extract<CanonicalElement, { type: "at" }> =>
                    el.type === "at" && el.target !== "all",
            )
            .map((el) => el.target);
        if (atUids.length === 0) {
            return;
        }
        try {
            ctx.uidToUin = await this.api.uidToUin(atUids);
        } catch (err) {
            // 转换失败：mention 段跳过（warn 留痕）
            this.api.logger?.warn(
                { count: atUids.length, error: errorMessage(err) },
                "milky: at uid→uin 失败，mention 段跳过",
            );
        }
    }

    /** 群场景实体回填（GroupCache 缓存优先，失败最小实体兜底）。 */
    async fillGroupEntities(msg: RawMessage, ctx: ReceiveTranslateContext): Promise<void> {
        if (msg.chatType !== ChatType.GROUP || this.api.groupCache === undefined) {
            return;
        }
        const [detail, member] = await Promise.all([
            this.api.groupCache.getGroupDetail(msg.peerUid).catch((err) => {
                this.api.logger?.warn(
                    {
                        group: msg.peerUid,
                        error: errorMessage(err),
                    },
                    "milky: 群详情缓存读取失败，实体回填退化",
                );
                return undefined;
            }),
            this.api.groupCache.getMember(msg.peerUid, msg.senderUid).catch((err) => {
                this.api.logger?.debug(
                    {
                        group: msg.peerUid,
                        member: msg.senderUid,
                        error: errorMessage(err),
                    },
                    "milky: 群成员缓存读取失败，实体回填退化",
                );
                return undefined;
            }),
        ]);
        ctx.groupEntity = toGroupEntity(detail, msg.peerUid);
        ctx.groupMemberEntity = toGroupMemberEntity(member, msg.peerUid, msg.senderUin);
    }

    /** 好友场景实体回填（friendApi.getFriendList TTL 缓存 + 并发去重，失败 fail-soft 退化）。 */
    async fillFriendEntity(msg: RawMessage, ctx: ReceiveTranslateContext): Promise<void> {
        if (msg.chatType !== ChatType.C2C) {
            return;
        }
        const lookup = await this.getFriendLookup();
        if (lookup === undefined) {
            return;
        }
        const friend = this.findFriend(lookup, msg);
        if (friend === undefined) {
            return;
        }
        const fallbackNick = firstNonEmptyString(msg.peerName, senderNickname(msg)) ?? "";
        const uin = firstNonEmptyString(friend.uin, msg.peerUin, msg.senderUin) ?? "0";
        // toFriendEntity 直接读 friend.nickname 与 friend.uin；空串或 null 需先归一避免覆盖兜底值。
        ctx.friendEntity = toFriendEntity(
            {
                ...friend,
                uin,
                nickname: firstNonEmptyString(friend.nickname, fallbackNick) ?? "",
            },
            uin,
            fallbackNick,
        );
    }

    private findFriend(lookup: FriendLookupCache, msg: RawMessage): Friend | undefined {
        if (msg.peerUid !== "") {
            const byUid = lookup.byUid.get(msg.peerUid);
            if (byUid !== undefined) {
                return byUid;
            }
        }
        if (msg.peerUin !== "") {
            const byPeerUin = lookup.byUin.get(msg.peerUin);
            if (byPeerUin !== undefined) {
                return byPeerUin;
            }
        }
        if (msg.senderUin !== "") {
            return lookup.byUin.get(msg.senderUin);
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
            this.api.logger?.debug(
                { error: errorMessage(err) },
                "milky: 好友列表读取失败，实体回填退化",
            );
            return undefined;
        }
    }
}
