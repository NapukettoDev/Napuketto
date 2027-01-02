/**
 * 转发消息：合并转发（multiForwardMsgWithComment / buildMultiForwardMsg / getMultiMsg）
 * 与单条转发（forwardMsg）。
 */
import { isRecord, kernelError } from "../../infra/index.js";
import type { MsgEventChannel } from "../../native/bridge/index.js";
import type { NodeIKernelMsgService, Peer, RawMessage } from "../../types/index.js";
import { unwrapResult } from "../result.js";
import { fetchMessages, fetchMsgsByMsgId } from "./queries.js";
import { confirmSend, SEND_CONFIRM_TIMEOUT_MS } from "./send-confirm.js";

/** 原生发送成功状态（onMsgInfoListUpdate）。 */
const SEND_STATUS_SUCCESS = 2;

/** 从单条 RawMessage 提取合并转发 resId（兼容 MULTI_FORWARD 元素与 ARK com.tencent.multimsg）。 */
export function extractForwardResId(msg: RawMessage): string | null {
    for (const el of msg.elements) {
        const direct = el.multiForwardMsgElement?.resId;
        if (typeof direct === "string" && direct.trim() !== "") {
            return direct.trim();
        }
        const bytes = el.arkElement?.bytesData;
        if (typeof bytes === "string" && bytes.includes("com.tencent.multimsg")) {
            try {
                const parsed: unknown = JSON.parse(bytes);
                if (isRecord(parsed) && parsed["app"] === "com.tencent.multimsg") {
                    const meta = parsed["meta"];
                    const detail = isRecord(meta) ? meta["detail"] : undefined;
                    const resid = isRecord(detail) ? detail["resid"] : undefined;
                    if (typeof resid === "string" && resid.trim() !== "") {
                        return resid.trim();
                    }
                }
            } catch {
                // 非合法 JSON，忽略
            }
        }
    }
    return null;
}

/** 等待 multiForwardMsgWithComment 的 onMsgInfoListUpdate 确认（拿到真实服务端 msgId）。 */
function waitForwardConfirmed(
    channel: MsgEventChannel,
    target: Peer,
    signal: AbortSignal,
): Promise<{ msgId: string }> {
    return new Promise((resolve, reject) => {
        const cleanup = (): void => {
            clearTimeout(timer);
            unsub();
            signal.removeEventListener("abort", onAbort);
        };
        const onAbort = (): void => {
            cleanup();
            reject(kernelError("合并转发确认已取消", "SEND_FAILED"));
        };
        const timer = setTimeout(() => {
            cleanup();
            reject(kernelError("合并转发发送确认超时", "SEND_FAILED"));
        }, SEND_CONFIRM_TIMEOUT_MS);
        const unsub = channel.on("Msg/onMsgInfoListUpdate", (msgs) => {
            if (!Array.isArray(msgs)) {
                return;
            }
            for (const msg of msgs) {
                if (
                    msg.chatType === target.chatType &&
                    msg.peerUid === target.peerUid &&
                    msg.sendStatus === SEND_STATUS_SUCCESS &&
                    msg.msgId !== "" &&
                    extractForwardResId(msg) !== null
                ) {
                    cleanup();
                    resolve({ msgId: msg.msgId });
                    return;
                }
            }
        });
        signal.addEventListener("abort", onAbort, { once: true });
    });
}

/** 合并转发发送选项。 */
export interface SendForwardMessageOptions {
    /** 各源消息对应的展示发送者名（与 srcMsgIds 按下标对齐，缺省为空串）。 */
    senderShowNames?: readonly string[] | undefined;
}

/**
 * 发送合并转发（send_group/private_forward_msg）。
 * QQNT 9.9.37-54395 实测：优先调用 multiForwardMsgWithComment 上传合并包并回填真实 resid；
 * 服务缺失该方法时回退 buildMultiForwardMsg + sendMsg。
 */
export async function sendForwardMessage(
    service: NodeIKernelMsgService,
    target: Peer,
    sourcePeer: Peer,
    srcMsgIds: string[],
    channel: MsgEventChannel | null = null,
    options?: SendForwardMessageOptions,
): Promise<{ msgId: string }> {
    if (srcMsgIds.length === 0) {
        throw kernelError("sendForwardMessage 需要至少一条源消息", "INVALID_PARAM");
    }
    const dstPeer: Peer = { ...target, guildId: target.guildId ?? "" };
    const srcPeer: Peer = { ...sourcePeer, guildId: sourcePeer.guildId ?? "" };
    if (service.multiForwardMsgWithComment !== undefined) {
        const senderShowNames = options?.senderShowNames;
        const msgInfos = srcMsgIds.map((msgId, index) => ({
            msgId,
            senderShowName: senderShowNames?.[index] ?? "",
        }));
        if (channel !== null) {
            const controller = new AbortController();
            const confirm = waitForwardConfirmed(channel, dstPeer, controller.signal);
            try {
                const raw = await service.multiForwardMsgWithComment(
                    msgInfos,
                    srcPeer,
                    dstPeer,
                    [],
                    new Map(),
                );
                unwrapResult("multiForwardMsgWithComment", raw);
                return await confirm;
            } finally {
                controller.abort();
            }
        }
        const raw = await service.multiForwardMsgWithComment(
            msgInfos,
            srcPeer,
            dstPeer,
            [],
            new Map(),
        );
        unwrapResult("multiForwardMsgWithComment", raw);
        const recent = await fetchMessages(service, dstPeer, { count: 5 });
        const hit = recent.find((m) => extractForwardResId(m) !== null);
        if (hit !== undefined && hit.msgId !== "") {
            return { msgId: hit.msgId };
        }
        throw kernelError("合并转发已发送，但未回查到目标消息 ID", "SEND_FAILED");
    }
    const built = await service.buildMultiForwardMsg({
        srcMsgIds,
        srcContact: srcPeer,
    });
    unwrapResult("buildMultiForwardMsg", built);
    const elements = built.rspInfo?.elements;
    // 原生组装成功时，返回的 elements 仍可能为 null。
    if (elements == null || elements.length === 0) {
        throw kernelError("合并转发组装失败：无元素", "UNKNOWN");
    }
    const msgId = service.generateMsgUniqueId(dstPeer.chatType, String(Date.now()));
    const sendPeer: Peer = { ...dstPeer, guildId: msgId };
    if (channel !== null) {
        const controller = new AbortController();
        const confirm = confirmSend(channel, msgId, dstPeer, controller.signal);
        try {
            const native = Promise.resolve().then(() =>
                service.sendMsg("0", sendPeer, elements, new Map()),
            );
            const confirmed = await Promise.race([confirm, native.then(() => confirm)]);
            return { msgId: confirmed.msgId || msgId };
        } finally {
            controller.abort();
        }
    }
    const raw = await service.sendMsg("0", sendPeer, elements, new Map());
    unwrapResult("sendMsg", raw);
    return { msgId };
}

/**
 * 获取合并转发内容（get_forward_msg）。
 * QQNT 9.9.37-54395 实测：getMultiMsg(peer, rootMsgId, parentMsgId) 顶层合并转发第三参传 msgId 本身。
 */
export async function fetchForwardMessage(
    service: NodeIKernelMsgService,
    peer: Peer,
    msgId: string,
): Promise<RawMessage[]> {
    const msgs = await fetchMsgsByMsgId(service, peer, [msgId]);
    const [first] = msgs;
    if (first === undefined || extractForwardResId(first) === null) {
        throw kernelError("消息不包含合并转发内容", "NOT_FOUND");
    }
    const raw = await service.getMultiMsg(peer, msgId, msgId);
    unwrapResult("getMultiMsg", raw);
    return raw.msgList ?? [];
}

/** 单条转发（forward_group/friend_single_msg；srcMsgIds 源、dstPeer 目标）。 */
export async function forwardSingleMessage(
    service: NodeIKernelMsgService,
    sourcePeer: Peer,
    srcMsgIds: string[],
    dstPeer: Peer,
): Promise<void> {
    if (srcMsgIds.length === 0) {
        throw kernelError("forwardSingleMessage 需要至少一条源消息", "INVALID_PARAM");
    }
    const raw = await service.forwardMsg(srcMsgIds, sourcePeer, [dstPeer], undefined);
    unwrapResult("forwardMsg", raw);
}
