/**
 * MsgApi：消息语义化 API 门面（ADR-009 统一错误语义）：内部解包原生 `{ result, errMsg }`，
 * 成功返回纯业务值、失败抛 KernelError；协议层只维护 `KernelErrorCode → 协议错误码` 映射表。
 */
import {
    errorMessage,
    isKernelError,
    isRecord,
    kernelError,
    raceWithTimeout,
    requireKernelService,
} from "../../infra/index.js";
import type { MsgEventChannel } from "../../native/bridge/index.js";
import {
    type CanonicalElement,
    ChatType,
    type NodeIKernelMsgService,
    type NodeIQQNTWrapperSession,
    type NudgeParam,
    type Peer,
    type PicElement,
    type PttElement,
    type RawMessage,
} from "../../types/index.js";
import { checkLooseResult, unwrapResult } from "../result.js";
import {
    fetchForwardMessage,
    forwardSingleMessage,
    type SendForwardMessageOptions,
    sendForwardMessage,
} from "./forward.js";
import { MediaPreparer } from "./media-prep.js";
import { type DownloadImageOptions, downloadImage, ensureMessageImages } from "./pic.js";
import { downloadPtt, fetchPttText } from "./ptt.js";
import { fetchMessages, fetchMsgsByMsgId, fetchSingleMsg } from "./queries.js";
import { confirmSend, MsgIdSequencer, SEND_CONFIRM_TIMEOUT_MS } from "./send-confirm.js";

const QQ_EMOJI_ID_PATTERN = /^\d+$/;
const MESSAGE_SEQ_PATTERN = /^[1-9]\d*$/;

/** 收藏表情项 → url（字段名待校准，url/imageUrl/emojiUrl 逐个兜底）。 */
function extractFavEmojiUrls(list: unknown[]): string[] {
    const out: string[] = [];
    for (const item of list) {
        if (!isRecord(item)) {
            continue;
        }
        const url = item["url"] ?? item["imageUrl"] ?? item["emojiUrl"];
        if (typeof url === "string" && url !== "") {
            out.push(url);
        }
    }
    return out;
}

/**
 * 清洗撤回消息 id（防御外部脏参数）。
 *
 * 调用方（IPC / 协议层 / koishi 适配器）可能传 null、非数组、空字符串等——
 * 直接透传会让裸 TypeError 逃逸，或把脏值一路送到 wrapper.node 才失败
 * （原生层只回「无错误详情」，排查困难）。规则：
 *  - 非数组 → INVALID_PARAM
 *  - 过滤空字符串 / 纯空白 / 非字符串
 *  - 清洗后为空 → INVALID_PARAM
 */
function sanitizeRecallMsgIds(msgIds: string[]): string[] {
    if (!Array.isArray(msgIds)) {
        throw kernelError("recallMessage 的 msgIds 必须是数组", "INVALID_PARAM");
    }
    const ids = msgIds.filter((id) => typeof id === "string" && id.trim() !== "");
    if (ids.length === 0) {
        throw kernelError("recallMessage 需要至少一个非空 msgId", "INVALID_PARAM");
    }
    return ids;
}

/** 消息 API：从 session 拿 msg service，包装成语义化方法。 */
export class MsgApi {
    private readonly service: NodeIKernelMsgService;
    /** 消息事件通道（sendMsg 后等 onMsgInfoListUpdate 确认发送结果）。 */
    private readonly channel: MsgEventChannel | null;
    /** msgId 时间戳生成器（单调递增，防同毫秒并发碰撞）。 */
    private readonly ids = new MsgIdSequencer();
    /** 富媒体元素准备器（md5 / 目标路径 / copyFile 落盘）。 */
    private readonly media: MediaPreparer;
    /** 同实例内在途图片原图下载去重表（无全局单例）。 */
    private readonly inFlightPicDownloads = new Map<string, Promise<PicElement>>();

    constructor(session: NodeIQQNTWrapperSession, channel?: MsgEventChannel, util?: unknown) {
        this.service = requireKernelService(session.getMsgService(), "getMsgService", [
            "sendMsg",
            "recallMsg",
            "getMsgs",
        ]);
        this.channel = channel ?? null;
        this.media = new MediaPreparer(this.service, util);
    }

    /**
     * 发送消息：canonical 元素 → NT 发送元素 → sendMsg（NapCat 式）；返回 NT msgId（雪花 ID）。
     *
     * - 第一参固定传 '0'，生成的 msgId 塞 peer.guildId：传 msgId 作第一参时 wrapper 返回 result=5。
     * - ⚠️ 必须先注册事件监听再调 sendMsg（事件可能早于 sendMsg 返回触发）；结果以
     *   onMsgInfoListUpdate 的 sendStatus===2 为准，raw.result 非 0 不判失败（异步确认，反之亦然）。
     * - msgId 以确认事件里那条消息的 msgId 为准：自己 generateMsgUniqueId 的 id 只落在确认事件的
     *   guildId 字段，按它去 get_msg / recallMsg 查不到（消息其实已发出）。优先返回事件 msgId，
     *   缺失时回退生成值（Windows 侧行为不变）。
     */
    async sendMessage(target: Peer, elements: CanonicalElement[]): Promise<{ msgId: string }> {
        // NapCat 式富媒体预处理：PIC 元素补 md5/fileName/sourcePath 并放置文件
        // （getRichMediaFilePathForGuild → util.copyFile），否则发送器走未初始化
        // 的 FlashFileUploadService 导致 rich media transfer failed。
        const sendElements = await this.media.prepareSendElements(elements);
        const msgId = this.service.generateMsgUniqueId(target.chatType, this.ids.next());
        // NapCat 同款：msgId 塞 guildId，第一参 '0'
        const sendPeer: Peer = { ...target, guildId: msgId };
        // 无事件通道（老用法）：退化为看返回值
        const channel = this.channel;
        if (channel === null) {
            const raw = await raceWithTimeout(
                this.service.sendMsg("0", sendPeer, sendElements, new Map()),
                SEND_CONFIRM_TIMEOUT_MS,
                () => {
                    throw kernelError("sendMsg 原生调用超时", "SEND_FAILED");
                },
            );
            unwrapResult("sendMsg", raw);
            return { msgId };
        }
        // 有事件通道：先注册确认监听（NapCat 式，事件可能早于 sendMsg 返回触发），
        // 再调 sendMsg。最终结果以事件 sendStatus 为准（raw.result 非 0 不判失败）。
        const controller = new AbortController();
        const confirm = confirmSend(channel, msgId, target, controller.signal);
        try {
            // 原生回调可能晚于确认事件，也可能始终不返回。
            const native = Promise.resolve().then(() =>
                this.service.sendMsg("0", sendPeer, sendElements, new Map()),
            );
            const confirmed = await Promise.race([confirm, native.then(() => confirm)]);
            return { msgId: confirmed.msgId || msgId };
        } finally {
            controller.abort();
        }
    }

    /** 撤回消息（群聊管理员 / 私聊 2 分钟内）。 */
    async recallMessage(target: Peer, msgIds: string[]): Promise<void> {
        const raw = await this.service.recallMsg(target, sanitizeRecallMsgIds(msgIds));
        unwrapResult("recallMsg", raw);
    }

    /** 拉取历史消息（msgId 为空从最新拉；count 条，时间倒序）。 */
    async fetchMessages(
        target: Peer,
        opts: { count: number; msgId?: string },
    ): Promise<RawMessage[]> {
        return fetchMessages(this.service, target, opts);
    }

    /** 按 msgId 批量拉取消息（get_msg / 精华消息 / ptt 转文字共用）。 */
    async fetchMsgsByMsgId(target: Peer, ids: string[]): Promise<RawMessage[]> {
        return fetchMsgsByMsgId(this.service, target, ids);
    }

    /** 按 msgSeq 直查单条消息（历史超近段反查兜底）。 */
    async fetchSingleMsg(target: Peer, msgSeq: string): Promise<RawMessage | undefined> {
        return fetchSingleMsg(this.service, target, msgSeq);
    }

    /** 消息表情表态（set_msg_emoji_like；like=true 点赞，false 取消）。 */
    async setMsgEmojiLike(
        target: Peer,
        opts: { msgSeq: string; emojiId: string; emojiType: string; like: boolean },
    ): Promise<void> {
        const raw = await this.service.setMsgEmojiLikes(
            target,
            opts.msgSeq,
            opts.emojiId,
            opts.emojiType,
            opts.like,
        );
        unwrapResult("setMsgEmojiLikes", raw);
    }

    /** 按原生消息 ID 添加或移除 QQ 系统表情表态。 */
    async setMsgEmojiLikeById(
        target: Peer,
        { msgId, emojiId, like }: { msgId: string; emojiId: string; like: boolean },
    ): Promise<void> {
        if (typeof msgId !== "string" || msgId.trim() === "") {
            throw kernelError("缺少原生消息 ID", "INVALID_PARAM");
        }
        if (typeof emojiId !== "string" || !QQ_EMOJI_ID_PATTERN.test(emojiId)) {
            throw kernelError("表情 ID 必须是 QQ 系统表情索引的十进制字符串", "INVALID_PARAM");
        }

        const messages = await this.fetchMsgsByMsgId(target, [msgId]);
        const message = messages.find(
            (msg) =>
                msg.msgId === msgId &&
                msg.chatType === target.chatType &&
                msg.peerUid === target.peerUid,
        );
        if (message === undefined) {
            throw kernelError("会话中找不到指定消息", "NOT_FOUND");
        }

        const { msgSeq } = message;
        if (typeof msgSeq !== "string" || !MESSAGE_SEQ_PATTERN.test(msgSeq)) {
            throw kernelError("消息缺少可用的序号", "INVALID_STATE");
        }
        await this.setMsgEmojiLike(target, { msgSeq, emojiId, emojiType: "1", like });
    }

    /** 语音转文字（fetch_ptt_text）。 */
    async fetchPttText(msgId: string, target: Peer): Promise<string> {
        return fetchPttText(this.service, msgId, target);
    }

    /** 标记会话已读。 */
    async markRead(target: Peer): Promise<void> {
        const raw = await this.service.setMsgRead(target);
        unwrapResult("setMsgRead", raw);
    }

    /** 语音主动下载（get_record 本地未命中兜底）。 */
    async downloadPtt(msgId: string, target: Peer): Promise<PttElement> {
        return downloadPtt(this.service, msgId, target);
    }

    /** 图片原图主动下载（get_image 本地文件与完整 URL 均缺失时兜底）。 */
    async downloadImage(
        msgId: string,
        elementId: string,
        target: Peer,
        opts?: DownloadImageOptions,
    ): Promise<PicElement> {
        return downloadImage(
            this.service,
            this.inFlightPicDownloads,
            msgId,
            elementId,
            target,
            opts,
        );
    }

    /** 对单条消息缺失本地文件与完整 URL 的图片尝试按需下载，并返回刷新后的消息。 */
    async ensureMessageImages(msg: RawMessage, opts?: DownloadImageOptions): Promise<RawMessage> {
        return ensureMessageImages(this.service, this.inFlightPicDownloads, msg, opts);
    }

    /** 发送输入状态（set_input_status；eventType=1 输入中，0 停止）。 */
    async setInputStatus(target: Peer, eventType: number): Promise<void> {
        await this.service.sendShowInputStatusReq(target.chatType, eventType, target.peerUid);
    }

    /**
     * 戳一戳发送（send_friend/group_nudge）。
     * QQNT 9.9.37-54395 原生签名 `(peer, targetUin, peerUin)`：
     * - 群聊：`(groupPeer, targetUin, groupCode)`
     * - 私聊：戳好友传 `(friendPeer, friendUin, friendUin)`；`isSelf=true` 戳自己传 `(friendPeer, callerUin, friendUin)`
     */
    async sendNudge(
        target: Peer,
        opts: NudgeParam & { isSelf?: boolean; peerUin?: string },
    ): Promise<void> {
        const targetUin = opts.targetUin.trim();
        if (targetUin === "") {
            throw kernelError("sendNudge 需要非空的 targetUin", "INVALID_PARAM");
        }
        const isSelf = opts.isSelf === true;
        const callerUin = opts.callerUin?.trim() ?? "";
        if (isSelf && callerUin === "") {
            throw kernelError("isSelf sendNudge 需要非空的 callerUin", "INVALID_PARAM");
        }
        const peer = { ...target, guildId: target.guildId ?? "" };
        const nudgeTargetUin = isSelf ? callerUin : targetUin;
        const peerUin =
            target.chatType === ChatType.GROUP ? target.peerUid : opts.peerUin?.trim() || targetUin;
        try {
            const raw = await this.service.sendNudge(peer, nudgeTargetUin, peerUin);
            unwrapResult("sendNudge", raw);
        } catch (e) {
            if (isKernelError(e)) {
                throw e;
            }
            throw kernelError(`sendNudge 调用失败: ${errorMessage(e)}`, "UNKNOWN");
        }
    }

    /** 会话置顶（set_peer_pin；setContactLocalTop 参数待探测校准）。 */
    async setContactTop(target: Peer, isTop: boolean): Promise<void> {
        try {
            checkLooseResult(
                "setContactLocalTop",
                await this.service.setContactLocalTop(target, isTop),
            );
        } catch (e) {
            if (isKernelError(e)) {
                throw e;
            }
            throw kernelError(`setContactLocalTop 调用失败: ${errorMessage(e)}`, "UNKNOWN");
        }
    }

    /** 收藏表情列表（get_custom_face_url_list；queryFavEmojiByDesc 形状待校准）。 */
    async queryFavEmojis(): Promise<string[]> {
        let raw: unknown;
        try {
            raw = await this.service.queryFavEmojiByDesc("");
        } catch (e) {
            throw kernelError(`queryFavEmojiByDesc 调用失败: ${errorMessage(e)}`, "UNKNOWN");
        }
        checkLooseResult("queryFavEmojiByDesc", raw);
        if (!isRecord(raw)) {
            return [];
        }
        const list = raw["emojiInfoList"];
        if (!Array.isArray(list)) {
            return [];
        }
        return extractFavEmojiUrls(list);
    }

    /** 发送合并转发（send_group/private_forward_msg）。 */
    async sendForwardMessage(
        target: Peer,
        sourcePeer: Peer,
        srcMsgIds: string[],
        options?: SendForwardMessageOptions,
    ): Promise<{ msgId: string }> {
        return sendForwardMessage(
            this.service,
            target,
            sourcePeer,
            srcMsgIds,
            this.channel,
            options,
        );
    }

    /** 获取合并转发内容（get_forward_msg；resId 取自 multiForwardMsgElement）。 */
    async fetchForwardMessage(peer: Peer, msgId: string): Promise<RawMessage[]> {
        return fetchForwardMessage(this.service, peer, msgId);
    }

    /** 单条转发（forward_group/friend_single_msg；srcMsgIds 源、dstPeer 目标）。 */
    async forwardSingleMessage(
        sourcePeer: Peer,
        srcMsgIds: string[],
        dstPeer: Peer,
    ): Promise<void> {
        return forwardSingleMessage(this.service, sourcePeer, srcMsgIds, dstPeer);
    }

    /** 设置在线状态（set_online_status；customStatus 为自定义状态）。 */
    async setOnlineStatus(opts: {
        status: number;
        extStatus: number;
        batteryStatus: number;
        customStatus?: { faceId: string; wording: string; faceType: string };
    }): Promise<void> {
        const raw = await this.service.setStatus(opts);
        unwrapResult("setStatus", raw);
    }
}
