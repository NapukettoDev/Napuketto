/**
 * RawMessage 工具（跨协议共用）：onRecvMsg 参数规范化 + msgTime 单位归一 +
 * 启动前历史消息拦截。
 *
 * onRecvMsg 回调参数运行时实证为消息数组，但兼容单条对象传入——统一规范化
 * 为数组并过滤无效项后逐条回调。
 *
 * 启动前历史消息：登录 / 重连时 QQNT 会把离线与历史消息全量同步进
 * 回调，直接上报会让下游误回复几天前甚至几周前的消息。订阅时取一次基准时刻
 * （`startupBaselineSec`），早于基准的视为历史积压丢弃。
 */
import type { MsgEventChannel, RawMessage } from "@napuketto/kernel";
import { hasNumberProp, hasStringProp, isRecord } from "@napuketto/kernel";
import type { AdapterLoggerLike } from "../infra/log.js";
import { findRevokeElement } from "./gray-tip.js";
import { startupBaselineSec } from "./startup-cutoff.js";
import { firstNonEmptyString } from "./text.js";

/**
 * 发送者显示名（跨平台字段名不同，Linux 原生 wrapper 实测）：
 *  - Windows：`sendNickName` = 昵称，`sendMemberName` = 群名片（可空）；
 *  - Linux：`sendNickName` 为空串，显示名放在 `sendMemberName`。
 * 优先昵称，空则回退群名片——否则 Linux 入站 `sender.nickname` 恒为空。
 */
export function senderNickname(msg: RawMessage): string {
    return firstNonEmptyString(msg.sendNickName, msg.sendMemberName) ?? "";
}

/**
 * RawMessage 形状守卫（onRecvMsg 参数是不可信的原生回调载荷）：
 * msgId / peerUid 为字符串、chatType 为有限数字、elements 为数组。
 */
export function isRawMessage(val: unknown): val is RawMessage {
    return (
        isRecord(val) &&
        hasStringProp(val, "msgId") &&
        hasStringProp(val, "peerUid") &&
        hasNumberProp(val, "chatType") &&
        Array.isArray(val["elements"])
    );
}

/** 逐条处理消息（自动规范化数组 + 逐项过 isRawMessage 过滤）。 */
export function forEachRawMessage(msgs: unknown, handler: (msg: RawMessage) => void): void {
    const list = Array.isArray(msgs) ? msgs : [msgs];
    for (const msg of list) {
        if (!isRawMessage(msg)) {
            continue;
        }
        handler(msg);
    }
}

/** 订阅 Msg/onRecvMsg 选项。 */
export interface SubscribeRawMessagesOptions {
    /** 日志出口（缺省静默）：拦截条数按 debug 留痕。 */
    logger?: AdapterLoggerLike | undefined;
    /**
     * 是否同时订阅 `Msg/onMsgInfoListUpdate` 中的撤回 grayTip（默认 false）。
     * 仅放行含 `revokeElement` 且通过启动时间基准的更新；普通发送状态更新直接丢弃，
     * 并与 `Msg/onRecvMsg` 共享有界去重表避免同一撤回重复广播。
     */
    includeRevokeUpdates?: boolean | undefined;
}

/** 撤回消息跨通道去重表的最大键容量（每条撤回最多占 id + seq 两键）。 */
const MAX_REVOKE_DEDUP_KEYS = 512;

function revokeDedupKeys(msg: RawMessage): string[] {
    const keys: string[] = [];
    if (msg.msgId !== "") {
        keys.push(JSON.stringify(["id", msg.chatType, msg.peerUid, msg.msgId]));
    }
    if (typeof msg.msgSeq === "string" && msg.msgSeq !== "" && msg.msgSeq !== "0") {
        keys.push(JSON.stringify(["seq", msg.chatType, msg.peerUid, msg.msgSeq]));
    }
    return keys;
}

/**
 * 撤回消息有界 FIFO 去重集。
 *
 * QQNT 同一撤回可能同时经 `Msg/onRecvMsg` 与 `Msg/onMsgInfoListUpdate` 到达，
 * 且两通道的 `msgId` 或 `msgSeq` 可能仅有一侧齐备或一致；同时以非空 `msgId`
 * 与非零 `msgSeq` 建键，命中任一键即判重，超上限按插入序淘汰最早键。
 */
class RevokeDedupSet {
    private readonly seen = new Set<string>();

    markAndCheckDuplicate(msg: RawMessage): boolean {
        const keys = revokeDedupKeys(msg);
        if (keys.length === 0) {
            return false;
        }
        for (const key of keys) {
            if (this.seen.has(key)) {
                return true;
            }
        }
        for (const key of keys) {
            if (this.seen.size >= MAX_REVOKE_DEDUP_KEYS) {
                const oldest = this.seen.values().next().value;
                if (oldest !== undefined) {
                    this.seen.delete(oldest);
                }
            }
            this.seen.add(key);
        }
        return false;
    }
}

/**
 * 订阅 Msg/onRecvMsg（回调参数数组规范化为逐条 + 启动前历史消息拦截；
 * 返回退订函数，各协议适配器共用同一入口）。
 *
 * 基准时刻在订阅时算一次（含 5s 容差），因此 stop → start / 重连后退订重订会自然
 * 刷新基准，不会因进程跑得久而把新消息当历史。
 */
export function subscribeRawMessages(
    channel: MsgEventChannel,
    handler: (msg: RawMessage) => void,
    options: SubscribeRawMessagesOptions = {},
): () => void {
    const minMsgTimeSec = startupBaselineSec();
    const includeRevokeUpdates = options.includeRevokeUpdates === true;
    const revokeDedup = includeRevokeUpdates ? new RevokeDedupSet() : undefined;

    const handleLive = (msg: RawMessage): boolean => {
        if (!isLiveMessage(msg, minMsgTimeSec)) {
            return false;
        }
        if (
            revokeDedup !== undefined &&
            findRevokeElement(msg) !== undefined &&
            revokeDedup.markAndCheckDuplicate(msg)
        ) {
            return true;
        }
        handler(msg);
        return true;
    };

    const offRecv = channel.on("Msg/onRecvMsg", (msgs) => {
        let skipped = 0;
        forEachRawMessage(msgs, (msg) => {
            if (!handleLive(msg)) {
                skipped++;
            }
        });
        if (skipped > 0) {
            options.logger?.debug(
                { skipped, minMsgTimeSec },
                "adapter: 启动前历史消息已拦截（不计入收链路）",
            );
        }
    });

    if (!includeRevokeUpdates) {
        return offRecv;
    }

    using subscriptions = new DisposableStack();
    subscriptions.defer(offRecv);
    const offUpdate = channel.on("Msg/onMsgInfoListUpdate", (msgs) => {
        let skipped = 0;
        forEachRawMessage(msgs, (msg) => {
            if (findRevokeElement(msg) === undefined) {
                return;
            }
            if (!handleLive(msg)) {
                skipped++;
            }
        });
        if (skipped > 0) {
            options.logger?.debug(
                { skipped, minMsgTimeSec },
                "adapter: 启动前历史撤回通知已拦截（不计入收链路）",
            );
        }
    });

    subscriptions.defer(offUpdate);
    const active = subscriptions.move();
    return () => active.dispose();
}

/** 毫秒阈值：1e12 秒 ≈ 公元 33658 年，真实毫秒时间戳必然大于它。 */
const MS_THRESHOLD = 1e12;

/**
 * msgTime → Unix 秒（按量级自动识别秒 / 毫秒）。
 * `RawMessage.msgTime` 的单位随平台 / wrapper 版本不一致：Windows QQNT 是
 * 毫秒字符串（13 位），Linux 3.2.x 原生 wrapper 是秒字符串（10 位）——不归一
 * 会让 Linux 事件时间再除一次 1000 退化成 1970。非法 / 空 / 非正 → 0
 * （调用方自行决定兜底策略）。
 */
export function toUnixSeconds(raw: string | number | undefined): number {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) {
        return 0;
    }
    return n >= MS_THRESHOLD ? Math.floor(n / 1000) : Math.floor(n);
}

/**
 * 消息是否为实时数据（早于基准 = 启动前历史积压）。
 * `msgTime` 缺失 / 非法（0）时放行：宁可多报一条，也不错杀实时消息。
 */
export function isLiveMessage(msg: RawMessage, minMsgTimeSec: number): boolean {
    const msgTimeSec = toUnixSeconds(msg.msgTime);
    return msgTimeSec === 0 || msgTimeSec >= minMsgTimeSec;
}
