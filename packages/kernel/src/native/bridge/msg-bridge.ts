/**
 * MsgBridge：把 msg service 的原生回调（onRecvMsg 等）推入类型化事件通道
 * `NTEventChannel<MsgListener, "Msg">`；每个 Service 只注册一次原生监听（ADR-003），
 * 缓存维护与协议翻译都订阅 channel。
 */

import type { NTEventChannel } from "../../infra/event-channel.js";
import { requireKernelService } from "../../infra/type-guards.js";
import type {
    MsgListener,
    NodeIKernelMsgService,
    NodeIQQNTWrapperSession,
    RawMessage,
} from "../../types/index.js";
import type { RichMediaMsgListener } from "../../types/listeners/msg.js";
import {
    ACTIVE_DOWNLOAD_TIMEOUT_MS,
    awaitPicLocalPaths,
    buildPicDownloadParam,
    collectDownloadablePics,
    type DownloadablePicTarget,
    hasPendingPicPaths,
} from "./pic-path-grace.js";

/** 实时入站主动下载去重表容量上限（防重复 onRecvMsg 反复触发下载）。 */
const MAX_TRIGGERED_DOWNLOADS = 256;

/** 消息事件通道的固定类型（事件名前缀 "Msg"）。 */
export type MsgEventChannel = NTEventChannel<MsgListener, "Msg">;
export type RichMediaEventChannel = NTEventChannel<RichMediaMsgListener, "Msg">;

/**
 * 消息事件桥：注册原生监听 → 回调 emit 到 channel。
 * 无全局单例（ADR-015 推论）——每进程每 session 实例化一份。
 */
export class MsgBridge {
    private readonly service: NodeIKernelMsgService;
    private readonly channel: MsgEventChannel;
    private readonly richMediaChannel: RichMediaEventChannel | undefined;
    private readonly triggeredDownloads = new Set<string>();
    private listenerId: number | null = null;

    constructor(
        session: NodeIQQNTWrapperSession,
        channel: MsgEventChannel,
        richMediaChannel?: RichMediaEventChannel,
    ) {
        this.service = requireKernelService(session.getMsgService(), "getMsgService", [
            "addKernelMsgListener",
        ]);
        this.channel = channel;
        this.richMediaChannel = richMediaChannel;
    }

    /**
     * 对缺失本地文件且无完整 URL 的入站图片触发原图下载（按元素去重，失败不影响事件发射）。
     * 返回是否有实际发起下载请求。
     */
    private triggerPicDownloads(targets: readonly DownloadablePicTarget[]): Promise<void>[] {
        if (typeof this.service.downloadRichMedia !== "function") {
            return [];
        }
        const tasks: Promise<void>[] = [];
        for (const target of targets) {
            const key = `${target.chatType}:${target.peerUid}:${target.msgId}:${target.elementId}`;
            if (this.triggeredDownloads.has(key)) {
                continue;
            }
            if (this.triggeredDownloads.size >= MAX_TRIGGERED_DOWNLOADS) {
                const oldest = this.triggeredDownloads.values().next().value;
                if (oldest !== undefined) {
                    this.triggeredDownloads.delete(oldest);
                }
            }
            this.triggeredDownloads.add(key);
            const param = buildPicDownloadParam(target.msgId, target.elementId, target);
            // 原生下载失败不应阻塞或丢弃同批入站消息，交由后续宽限超时与协议层兜底。
            tasks.push(
                Promise.resolve()
                    .then(() => this.service.downloadRichMedia(param))
                    .catch(() => undefined),
            );
        }
        return tasks;
    }

    /**
     * 图片落盘宽限发射：候选路径全缺失的 pic 才进异步等待，其余同步发射（保持既有事件时序）。
     * onRecvMsg 若发现本地文件与完整 URL 均缺失的 pic，先主动触发原图下载再等待宽限；
     * 超时后原样放行（canonical 层置空裁决，协议层可通过 get_image / get_msg 按需补取）。
     */
    private emitPicAware(
        event: "Msg/onRecvMsg" | "Msg/onMsgInfoListUpdate",
        msgs: RawMessage[],
    ): void {
        let pending: boolean;
        try {
            pending = hasPendingPicPaths(msgs);
        } catch {
            // 候选路径判定失败时立即发出事件，避免单条畸形元素阻断整批消息。
            pending = false;
        }
        let downloadTasks: Promise<void>[] = [];
        if (event === "Msg/onRecvMsg") {
            try {
                downloadTasks = this.triggerPicDownloads(collectDownloadablePics(msgs));
            } catch {
                // 下载目标收集失败时不阻断整批消息。
                downloadTasks = [];
            }
        }
        if (!pending && downloadTasks.length === 0) {
            this.channel.emit(event, msgs);
            return;
        }
        const graceOptions =
            downloadTasks.length > 0 ? { timeoutMs: ACTIVE_DOWNLOAD_TIMEOUT_MS } : {};
        // 落盘等待失败不改变事件契约：catch 后照常发射（canonical 层按缺失裁决）。
        void Promise.allSettled(downloadTasks)
            .then(() => awaitPicLocalPaths(msgs, graceOptions))
            .catch(() => undefined)
            .then(() => this.channel.emit(event, msgs));
    }

    /** 注册原生监听（幂等）。 */
    register(): void {
        if (this.listenerId !== null) {
            return;
        }
        // listener 为普通 JS 对象（NAPI 反射读取方法回调）
        // onRecvMsg 透传原生回调参数（运行时实证为消息数组）。
        // 图片消息先经落盘宽限（pic-path-grace，有界并行）：原生补丁放行自动
        // 下载后，事件先于落盘到达——不等待则下游拿到尚未存在的路径，被
        // canonical 层置空后变成"有图无文件"。快速路径（无 pic / 路径已在）
        // 保持同步发射；缺失时异步等待，原生侧 fire-and-forget 不消费返回值。
        const listener: MsgListener & RichMediaMsgListener = {
            onRecvMsg: (msgs) => this.emitPicAware("Msg/onRecvMsg", msgs),
            onRecvMsgReadReport: (reports) => this.channel.emit("Msg/onRecvMsgReadReport", reports),
            onRecvMsgReceipt: (receipts) => this.channel.emit("Msg/onRecvMsgReceipt", receipts),
            // 发送状态更新（sendMsg 结果以此为准，NapCat 同款）
            onMsgInfoListUpdate: (msgs) => this.emitPicAware("Msg/onMsgInfoListUpdate", msgs),
            // 离线文件 / sys msg（方法名证据见 listeners/msg.ts 头注释）；
            // onRecvOfflineFileMsg 载荷为 RawMessage[]，onFileMsgCome 录制实证与离线文件
            // 同载荷（friend_file_upload 第二源）
            onRecvOfflineFileMsg: (msgs) => this.channel.emit("Msg/onRecvOfflineFileMsg", msgs),
            onFileMsgCome: (msgs) => this.channel.emit("Msg/onFileMsgCome", msgs),
            onRecvOnlineFileMsg: (arg) => this.channel.emit("Msg/onRecvOnlineFileMsg", arg),
            onRecvSysMsg: (arg) => this.channel.emit("Msg/onRecvSysMsg", arg),
            onGroupFileInfoUpdate: (update) =>
                this.richMediaChannel?.emit("Msg/onGroupFileInfoUpdate", update),
            onRichMediaUploadComplete: (update) =>
                this.richMediaChannel?.emit("Msg/onRichMediaUploadComplete", update),
        };
        this.listenerId = this.service.addKernelMsgListener(listener);
    }

    /** 注销原生监听（幂等）。 */
    unregister(): void {
        if (this.listenerId === null) {
            return;
        }
        this.service.removeKernelMsgListener(this.listenerId);
        this.listenerId = null;
    }

    /** 释放（等价 unregister，幂等）。 */
    dispose(): void {
        this.unregister();
    }

    /** `using bridge = ...` 自动释放。 */
    [Symbol.dispose](): void {
        this.unregister();
    }
}
