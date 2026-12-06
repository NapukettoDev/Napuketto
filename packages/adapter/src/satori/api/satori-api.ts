/**
 * SatoriApi：Satori 动作的统一依赖聚合（对齐 OB11 的 OneBotApi， 模式）
 *
 * 单类持有 kernel apis + 协议层共享状态（self / cacheDir / 元素转换依赖），
 * 动作只依赖一个聚合对象（或 Pick 视图），装配面只出现一个聚合对象。
 *
 * - 便捷方法 uinToUid / uidToUin 委托 groupApi（at 转换 / 私聊发送用）。
 * - cacheDir 供消息元素发方向资源下载（img/audio/video/file 的 http(s) src）。
 */
import { basename, dirname, join } from "node:path";
import type {
    FriendApi,
    GroupApi,
    GroupCache,
    GroupNotifyApi,
    MsgApi,
    ProfileApi,
    RawMessage,
} from "@napuketto/kernel";
import { ChatType, errorMessage, isKernelError, kernelError, type Peer } from "@napuketto/kernel";
import type { MediaOutboundPolicy } from "@napuketto/media";
import { hasGrayTip } from "../../internal/domain/gray-tip.js";
import { resolveUidToUinBatch, resolveUinToUidBatch } from "../../internal/domain/uid-uin.js";
import { bindLocalMediaRoots, exportQqMedia } from "../../internal/infra/local-media.js";
import type { AdapterLoggerLike } from "../../internal/infra/log.js";
import { MEDIA_TEMP_ROOT, MediaCache } from "../../internal/infra/media-cache.js";
import type { SatoriToCanonicalDeps } from "../helper/element/media-convert.js";
import { isValidChannelId } from "../helper/ids.js";
import { SatoriMessageIndex } from "../helper/message-index.js";

/** SatoriApi 构造参数。 */
export interface SatoriApiOptions {
    /** 相对 media.localMediaRoots 的可信基准目录，缺省为工作目录。 */
    localMediaBaseDir?: string | undefined;
    msgApi: MsgApi;
    groupApi: GroupApi;
    groupNotifyApi: GroupNotifyApi;
    friendApi: FriendApi;
    profileApi: ProfileApi;
    /** 登录身份（login.get / READY logins / 自身 uin↔uid 快捷映射用）。 */
    self: { uin: string; nickname: string; uid?: string | undefined };
    /** 媒体资源下载缓存目录（缺省为当前用户媒体临时根下的 satori 目录）。 */
    cacheDir?: string | undefined;
    mediaBaseDir?: string | undefined;
    /** 群/成员缓存（guild.member.get / user.get 读缓存用）。 */
    groupCache?: GroupCache | undefined;
    /** 媒体缓存清理失败的可观测出口。 */
    logger?: AdapterLoggerLike | undefined;
}

/** Satori 动作统一依赖聚合。 */
export class SatoriApi {
    readonly mediaCache: MediaCache;
    readonly getLocalMediaRoots?: (() => readonly string[]) | undefined;
    readonly msgApi: MsgApi;
    readonly groupApi: GroupApi;
    readonly groupNotifyApi: GroupNotifyApi;
    readonly friendApi: FriendApi;
    readonly profileApi: ProfileApi;
    readonly self: { uin: string; nickname: string; uid?: string | undefined };
    readonly selfUin: string;
    readonly cacheDir: string;
    readonly publishLocalAsset?: ((path: string) => Promise<string | undefined>) | undefined;
    readonly groupCache: GroupCache | undefined;
    /** 动作层可观测出口（媒体缓存/图片元数据探测降级留痕；缺省静默）。 */
    readonly logger: AdapterLoggerLike | undefined;

    /**
     * 群号和私聊 UIN 无法从数字规则区分，需从事件或查询确认归属。
     */
    private readonly channelTypeCache = new Map<string, { isGroup: boolean; uid?: string }>();
    readonly messageIndex = new SatoriMessageIndex();

    private readonly getMediaOutboundPolicy: (() => MediaOutboundPolicy | undefined) | undefined;

    constructor(
        opts: SatoriApiOptions,
        getMediaOutboundPolicy?: () => MediaOutboundPolicy | undefined,
        getLocalMediaRoots?: () => readonly string[] | undefined,
    ) {
        this.getMediaOutboundPolicy = getMediaOutboundPolicy;
        this.getLocalMediaRoots = bindLocalMediaRoots(opts.localMediaBaseDir, getLocalMediaRoots);
        this.msgApi = opts.msgApi;
        this.groupApi = opts.groupApi;
        this.groupNotifyApi = opts.groupNotifyApi;
        this.friendApi = opts.friendApi;
        this.profileApi = opts.profileApi;
        this.self = opts.self;
        this.selfUin = opts.self.uin;
        this.cacheDir = opts.cacheDir ?? join(MEDIA_TEMP_ROOT, "satori");
        this.logger = opts.logger;
        this.mediaCache = new MediaCache({
            root: this.cacheDir,
            logger: opts.logger,
            owner: { protocol: "satori", account: opts.self.uin },
        });
        const mediaBaseDir = opts.mediaBaseDir;
        if (mediaBaseDir !== undefined) {
            this.publishLocalAsset = async (source) => {
                try {
                    const file = await exportQqMedia(source, mediaBaseDir, this.cacheDir);
                    if (file === undefined) return undefined;
                    return `internal:qq/${this.selfUin}/_tmp/${basename(dirname(file))}/${basename(file)}`;
                } catch (err) {
                    opts.logger?.warn({ error: errorMessage(err) }, "satori: 媒体导出失败");
                    return undefined;
                }
            };
        }
        this.groupCache = opts.groupCache;
    }

    /** 记录收方向或拉取到的真实消息（供撤回事件 msgSeq → msgId 反查）。 */
    recordMessage(msg: RawMessage): void {
        this.messageIndex.record(msg);
    }

    /** 记录主动发送返回的原消息 msgId（供发送消息撤回时确认原 ID）。 */
    recordSentMessage(peer: Peer, msgId: string): void {
        this.messageIndex.recordSent(peer, msgId);
    }

    /**
     * 解析撤回灰条对应的原消息 64 位 msgId：
     * 1. 命中近期会话 msgSeq → msgId 索引
     * 2. 灰条携带的 msgId 本身属于本会话已知真实消息（如发送确认后的同 ID 更新）
     * 3. 含非零 msgSeq 时 fail-soft 反查近段历史（60 条）与单条直查
     * 均未命中返回 undefined，由上层按契约回退。
     */
    async resolveRevokedMsgId(raw: RawMessage): Promise<string | undefined> {
        const peer: Peer = { chatType: raw.chatType, peerUid: raw.peerUid };
        const seq = typeof raw.msgSeq === "string" ? raw.msgSeq.trim() : "";
        const hasValidSeq = seq !== "" && seq !== "0";

        if (hasValidSeq) {
            const indexed = this.messageIndex.getMsgIdBySeq(peer, seq);
            if (indexed !== undefined) {
                return indexed;
            }
        }
        if (raw.msgId !== "" && raw.msgId !== "0" && this.messageIndex.hasMsgId(peer, raw.msgId)) {
            return raw.msgId;
        }
        if (!hasValidSeq) {
            return undefined;
        }
        const byHistory = await this.lookupMsgIdInHistory(peer, seq);
        if (byHistory !== undefined) {
            return byHistory;
        }
        return this.lookupMsgIdBySingle(peer, seq);
    }

    private async lookupMsgIdInHistory(peer: Peer, seq: string): Promise<string | undefined> {
        if (typeof this.msgApi.fetchMessages !== "function") {
            return undefined;
        }
        try {
            const msgs = await this.msgApi.fetchMessages(peer, { count: 60 });
            const hit =
                msgs.find(
                    (m) => m.msgSeq === seq && m.msgId !== "" && m.msgId !== "0" && !hasGrayTip(m),
                ) ?? msgs.find((m) => m.msgSeq === seq && m.msgId !== "" && m.msgId !== "0");
            if (hit !== undefined) {
                this.messageIndex.record(hit);
                return hit.msgId;
            }
        } catch (err) {
            this.logger?.debug(
                { peer: peer.peerUid, seq, error: errorMessage(err) },
                "satori: 撤回 msgSeq 反查近段历史失败",
            );
        }
        return undefined;
    }

    private async lookupMsgIdBySingle(peer: Peer, seq: string): Promise<string | undefined> {
        if (typeof this.msgApi.fetchSingleMsg !== "function") {
            return undefined;
        }
        try {
            const single = await this.msgApi.fetchSingleMsg(peer, seq);
            if (single !== undefined && single.msgId !== "" && single.msgId !== "0") {
                this.messageIndex.record(single);
                return single.msgId;
            }
        } catch (err) {
            this.logger?.debug(
                { peer: peer.peerUid, seq, error: errorMessage(err) },
                "satori: 撤回 msgSeq 单条直查失败",
            );
        }
        return undefined;
    }

    /** 记录频道类型（消息事件翻译时回填：chatType GROUP → true）。 */
    setChannelType(channelId: string, isGroup: boolean, uid?: string): void {
        const knownUid = isGroup ? undefined : uid || this.channelTypeCache.get(channelId)?.uid;
        this.channelTypeCache.set(
            channelId,
            knownUid === undefined ? { isGroup } : { isGroup, uid: knownUid },
        );
    }

    async resolvePeer(channelId: string): Promise<Peer> {
        if (!isValidChannelId(channelId)) {
            throw kernelError(`无效的频道 ID: ${channelId}`, "INVALID_PARAM");
        }
        const cached = this.channelTypeCache.get(channelId);
        if (cached?.isGroup === true || this.groupCache?.hasGroup(channelId)) {
            return { chatType: ChatType.GROUP, peerUid: channelId };
        }
        if (cached?.isGroup === false) {
            return cached.uid === undefined
                ? this.toC2cPeer(channelId)
                : { chatType: ChatType.C2C, peerUid: cached.uid };
        }

        try {
            await (this.groupCache?.getGroupDetail(channelId) ??
                this.groupApi.getGroupInfo(channelId));
        } catch (cause) {
            return this.resolveAfterGroupDetailFailure(channelId, cause);
        }
        this.setChannelType(channelId, true);
        return { chatType: ChatType.GROUP, peerUid: channelId };
    }

    private async resolveAfterGroupDetailFailure(channelId: string, cause: unknown): Promise<Peer> {
        const group = await this.groupCache?.getGroup(channelId).catch((err) => {
            this.logger?.debug({ error: errorMessage(err) }, "satori: 群列表查询失败");
            return undefined;
        });
        if (group !== undefined || this.channelTypeCache.get(channelId)?.isGroup === true) {
            this.setChannelType(channelId, true);
            return { chatType: ChatType.GROUP, peerUid: channelId };
        }

        const friends = await this.friendApi.getFriendList();
        const friend = friends.find(({ uin }) => uin === channelId);
        if (friend !== undefined) {
            this.setChannelType(channelId, false, friend.uid);
            return { chatType: ChatType.C2C, peerUid: friend.uid };
        }
        if (isKernelError(cause) && cause.code === "NOT_FOUND") {
            const uid = (await this.uinToUid([channelId])).get(channelId);
            if (uid !== undefined) {
                this.setChannelType(channelId, false, uid);
                return { chatType: ChatType.C2C, peerUid: uid };
            }
            throw cause;
        }
        if (isKernelError(cause) && cause.code === "INVALID_PARAM") {
            throw cause;
        }
        throw kernelError(`无法确认频道 ${channelId} 的类型`, "UNKNOWN", { cause });
    }

    /** uin → 私聊 Peer（uin→uid 转换；转换失败原样 uin 兜底）。 */
    private async toC2cPeer(uin: string): Promise<Peer> {
        const map = await this.uinToUid([uin]);
        const uid = map.get(uin) ?? uin;
        return { chatType: ChatType.C2C, peerUid: uid };
    }

    /** uin → uid（带自身快捷路径，委托 groupApi；私聊发送 / at 目标用）。 */
    uinToUid(uins: string[]): Promise<Map<string, string>> {
        return resolveUinToUidBatch(uins, this.self, (batch) => this.groupApi.uinToUid(batch));
    }

    /** uid → uin（带自身快捷路径，委托 groupApi；收方向 at / 用户 ID 用）。 */
    uidToUin(uids: string[]): Promise<Map<string, string>> {
        return resolveUidToUinBatch(uids, this.self, (batch) => this.groupApi.uidToUin(batch));
    }

    /** 发方向元素转换依赖（at uin→uid + 资源下载目录）。 */
    toCanonicalDeps(): SatoriToCanonicalDeps {
        return {
            uinToUid: (uins) => this.uinToUid(uins),
            cacheDir: this.cacheDir,
            outboundPolicy: this.getMediaOutboundPolicy?.(),
            localMediaRoots: this.getLocalMediaRoots?.(),
            account: this.selfUin,
        };
    }
}
