/**
 * NodeIKernelMsgService：消息服务接口面（自研描述，非移植）。
 * 依据 getMsgService() 运行时反射 + wrapper 外部契约（接口签名是 QQ 的外部事实，零复制）；
 * 只收录 apis/msg 当前需要的方法，其余 200+ 方法按需探测后补齐。
 */
import type {
    FaceElement,
    FileElement,
    Peer,
    PicElement,
    PttElement,
    RawMessage,
    ReplyElement,
    TextElement,
    VideoElement,
} from "../entities.js";

/** 原生通用返回：result 非 0 即失败（errMsg 附原因）。 */
export interface GeneralCallResult {
    result: number;
    errMsg: string;
}

/** 语音富媒体下载参数（实测：elemId + downloadType=2 + thumbSize=0）。 */
export interface PttRichMediaDownloadParam {
    msgId: string;
    elemId: string;
    chatType: number;
    downloadType: number;
    thumbSize: number;
}

/** 图片原图富媒体下载参数（实测：elementId + peerUid + downloadType=1 + thumbSize=0）。 */
export interface PicRichMediaDownloadParam {
    msgId: string;
    elementId: string;
    chatType: number;
    peerUid: string;
    fileModelId: string;
    downloadSourceType: number;
    triggerType: number;
    downloadType: number;
    thumbSize: number;
    filePath: string;
}

/** 富媒体主动下载参数（语音与图片契约不同，按元素类型区分）。 */
export type RichMediaDownloadParam = PttRichMediaDownloadParam | PicRichMediaDownloadParam;

/** 消息元素类型枚举（QQ wrapper 外部契约，自研描述）。 */
export const ElementType = {
    UNKNOWN: 0,
    TEXT: 1,
    PIC: 2,
    FILE: 3,
    PTT: 4,
    VIDEO: 5,
    FACE: 6,
    REPLY: 7,
    GRAY_TIP: 8,
    WALLET: 9,
    ARK: 10,
    MFACE: 11,
    LIVE_GIFT: 12,
    STRUCT_LONG_MSG: 13,
    MARKDOWN: 14,
    GIPHY: 15,
    MULTI_FORWARD: 16,
    INLINE_KEYBOARD: 17,
    INTEXT_GIFT: 18,
    CALENDAR: 19,
} as const;
export type ElementType = (typeof ElementType)[keyof typeof ElementType];

/** 发送消息元素（session 发送用，elementType + 各子元素互斥）。 */
export interface SendMessageElement {
    elementType: ElementType;
    elementId?: string;
    textElement?: TextElement;
    faceElement?: FaceElement;
    replyElement?: ReplyElement;
    picElement?: PicElement;
    pttElement?: PttElement;
    videoElement?: VideoElement;
    /** ARK 卡片（小程序/分享卡片）；bytesData 为卡片 JSON 字符串（与接收侧 RawElement 同字段名，实测）。 */
    arkElement?: { bytesData: string };
    /** 文件（upload_private/group_file；字段值待探测校准，pic/ptt 同款发送链）。 */
    fileElement?: FileElement;
}

/** 语义 API 的戳一戳选项，会话由 Peer 单独指定。 */
export interface NudgeParam {
    /** 被戳者 QQ 号（数字 uin；群聊为目标成员 uin，私聊为好友 uin）。 */
    targetUin: string;
    /** 发起者 QQ 号（机器人自身 uin；私聊必填，群聊可省略）。 */
    callerUin?: string;
}

/** 消息服务：apis/msg 用到的核心方法面。 */
export interface NodeIKernelMsgService {
    addKernelMsgListener(listener: unknown): number;
    removeKernelMsgListener(listenerId: number): void;
    generateMsgUniqueId(chatType: number, time: string): string;
    sendMsg(
        msgId: string,
        peer: Peer,
        elements: SendMessageElement[],
        map: Map<number, unknown>,
    ): Promise<GeneralCallResult>;
    recallMsg(peer: Peer, msgIds: string[]): Promise<GeneralCallResult>;
    getMsgs(
        peer: Peer,
        msgId: string,
        count: number,
        queryOrder: boolean,
    ): Promise<GeneralCallResult & { msgList?: RawMessage[] }>;
    /** 按 msgId 批量拉取消息（get_msg / 精华消息 / ptt 转文字共用）。 */
    getMsgsByMsgId(
        peer: Peer,
        ids: string[],
    ): Promise<GeneralCallResult & { msgList?: RawMessage[] }>;
    /** 按 msgSeq 直查单条消息（QQNT 9.9.37-54395 实测 2 参，历史超 60 条反查兜底）。 */
    getSingleMsg?(
        peer: Peer,
        msgSeq: string,
    ): Promise<GeneralCallResult & { msgList?: RawMessage[] }>;
    /**
     * 富媒体主动下载（语音 / 图片按需下载；实测：单参数对象，resolve undefined
     * ——结果只能经重拉消息元素或磁盘文件观察；参数残缺时静默 no-op 不抛错；
     * 语音用 `PttRichMediaDownloadParam`，图片原图用 `PicRichMediaDownloadParam`）。
     */
    downloadRichMedia(param: RichMediaDownloadParam): Promise<void>;
    setMsgRead(peer: Peer): Promise<GeneralCallResult>;
    /** 消息表情表态（set_msg_emoji_like；setOrCancel=true 点赞，false 取消）。 */
    setMsgEmojiLikes(
        peer: Peer,
        msgSeq: string,
        emojiId: string,
        emojiType: string,
        setOrCancel: boolean,
    ): Promise<GeneralCallResult>;
    /** 语音转文字（fetch_ptt_text；异步转写，结果写回 pttElement.text）。 */
    translatePtt2Text(msgId: string, peer: Peer, msgElement: unknown): Promise<GeneralCallResult>;
    /** 输入状态（set_input_status；eventType=1 输入中，0 停止）。 */
    sendShowInputStatusReq(chatType: number, eventType: number, toUid: string): Promise<unknown>;
    /**
     * 富媒体文件目标路径（NapCat 式发送图片前置：md5+文件名 → QQ 内部 Ori/Thumb 路径）。
     * 返回纯文件名（相对 QQ 数据根），需配合 NodeQQNTWrapperUtil.copyFile 放置文件。
     */
    getRichMediaFilePathForGuild(req: {
        md5HexStr: string;
        fileName: string;
        elementType: number;
        elementSubType: number;
        thumbSize: number;
        needCreate: boolean;
        downloadType: number;
        file_uuid: string;
    }): string;
    /** 合并转发组装（buildMultiForwardMsg；部分版本需配合 multiForwardMsgWithComment 上传）。 */
    buildMultiForwardMsg(req: {
        srcMsgIds: string[];
        srcContact: Peer;
    }): Promise<GeneralCallResult & { rspInfo?: { elements?: SendMessageElement[] } }>;
    /** 发送合并转发（QQNT 9.9.37-54395 实测 5 参，由服务端回填 arkElement.bytesData 的 resid）。 */
    multiForwardMsgWithComment?(
        msgInfos: Array<{ msgId: string; senderShowName: string }>,
        srcContact: Peer,
        dstContact: Peer,
        commentElements: SendMessageElement[],
        msgAttrs: Map<number, unknown>,
    ): Promise<GeneralCallResult>;
    /** 获取合并转发内容（get_forward_msg；顶层合并转发第三参传 rootMsgId 本身）。 */
    getMultiMsg(
        peer: Peer,
        rootMsgId: string,
        parentMsgId: string,
    ): Promise<GeneralCallResult & { msgList?: RawMessage[] }>;
    /** 单条转发（forward_group/friend_single_msg；msgIds 源、dstPeers 目标）。 */
    forwardMsg(
        msgIds: string[],
        peer: Peer,
        dstPeers: Peer[],
        commentElements: unknown,
    ): Promise<GeneralCallResult>;
    /** 设置在线状态（set_online_status；customStatus 为自定义状态）。 */
    setStatus(args: {
        status: number;
        extStatus: number;
        batteryStatus: number;
        customStatus?: {
            faceId: string;
            wording: string;
            faceType: string;
        };
    }): Promise<GeneralCallResult>;
    /**
     * 戳一戳发送（QQNT 9.9.37-54395 实测 3 参，第二、三参为数字 QQ 号/群号字符串）：
     * - 私聊（chatType=1）：(friendPeer, selfUin, friendUin)
     * - 群聊（chatType=2）：(groupPeer, targetUin, groupCode)
     */
    sendNudge(peer: Peer, actorOrTargetUin: string, peerUin: string): Promise<GeneralCallResult>;
    /** 会话置顶（set_peer_pin；参数待探测校准）。 */
    setContactLocalTop(peer: Peer, isTop: boolean): Promise<unknown>;
    /** 收藏表情查询（get_custom_face_url_list；desc 空串 = 全量，形状待校准）。 */
    queryFavEmojiByDesc(desc: string): Promise<GeneralCallResult & { emojiInfoList?: unknown }>;
}
