/**
 * 图片消息按需下载辅助（downloadImage / ensureMessageImages）：
 * 在原生未自动落盘且无完整 URL 时，按元素 ID 触发原图 downloadRichMedia 并轮询重拉消息，
 * 校验 transferStatus 与本地文件非空/预期大小后返回，规避半写入文件。
 */
import { kernelError, sleep } from "../../infra/index.js";
import {
    buildPicDownloadParam,
    collectDownloadablePics,
    hasReadyLocalPic,
} from "../../native/bridge/pic-path-grace.js";
import type {
    NodeIKernelMsgService,
    Peer,
    PicElement,
    RawElement,
    RawMessage,
} from "../../types/index.js";
import { fetchMsgsByMsgId } from "./queries.js";

/** 图片下载默认轮询参数（300ms 间隔，上限 10s）。 */
const PIC_POLL_INTERVAL_MS = 300;
const PIC_POLL_TIMEOUT_MS = 10_000;

/** 图片按需下载选项。 */
export interface DownloadImageOptions {
    /** 外部取消信号（如适配器停止时中断等待）。 */
    signal?: AbortSignal | undefined;
    /** 轮询总超时（毫秒，默认 10s）。 */
    timeoutMs?: number | undefined;
    /** 轮询间隔（毫秒，默认 300ms）。 */
    pollIntervalMs?: number | undefined;
}

function findPicElement(msgs: RawMessage[], elementId: string): RawElement | null {
    const [first] = msgs;
    if (first === undefined) {
        return null;
    }
    if (elementId !== "") {
        return (
            first.elements.find((el) => el.elementId === elementId && el.picElement != null) ?? null
        );
    }
    return first.elements.find((el) => el.picElement != null) ?? null;
}

function isPicDownloadComplete(
    latest: PicElement | null | undefined,
    isLastPoll: boolean,
): latest is PicElement {
    if (latest == null || !hasReadyLocalPic(latest)) {
        return false;
    }
    const status = latest.transferStatus;
    const transferDone = status == null || status === 2 || status === 4;
    return transferDone || isLastPoll;
}

function abortError(): Error {
    return kernelError("图片下载已取消", "INVALID_STATE");
}

async function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (signal === undefined) {
        return promise;
    }
    if (signal.aborted) {
        throw abortError();
    }
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(abortError());
        signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
        return await Promise.race([promise, aborted]);
    } finally {
        if (onAbort !== undefined) {
            signal.removeEventListener("abort", onAbort);
        }
    }
}

async function runPicDownload(
    service: NodeIKernelMsgService,
    msgId: string,
    elementId: string,
    target: Peer,
    timeoutMs: number,
    pollIntervalMs: number,
): Promise<PicElement> {
    const msgs = await fetchMsgsByMsgId(service, target, [msgId]);
    const el = findPicElement(msgs, elementId);
    const pic = el?.picElement;
    if (el === null || pic == null) {
        throw kernelError("消息中不包含图片", "NOT_FOUND");
    }
    if (hasReadyLocalPic(pic) && pic.transferStatus !== 0 && pic.transferStatus !== 3) {
        return pic;
    }
    const resolvedElementId = el.elementId ?? "";
    if (resolvedElementId === "") {
        throw kernelError("图片元素缺少原生标识", "NOT_FOUND");
    }
    // 处于下载中（transferStatus=3）时无需重复发下载请求，直接进入轮询观察完成。
    if (pic.transferStatus !== 3) {
        await service.downloadRichMedia(buildPicDownloadParam(msgId, resolvedElementId, target));
    }
    const deadline = Date.now() + timeoutMs;
    while (true) {
        await sleep(pollIntervalMs);
        const again = await fetchMsgsByMsgId(service, target, [msgId]);
        const latest = findPicElement(again, resolvedElementId)?.picElement;
        const isLastPoll = Date.now() >= deadline;
        if (isPicDownloadComplete(latest, isLastPoll)) {
            return latest;
        }
        if (isLastPoll) {
            break;
        }
    }
    throw kernelError("图片下载未完成（超时）", "TIMEOUT");
}

/**
 * 图片原图按需下载（按会话+消息+元素并发去重）。
 * 多个调用方同时请求同一张图时共享单次原生下载，但各自独立响应自身 signal 取消。
 */
export async function downloadImage(
    service: NodeIKernelMsgService,
    inFlight: Map<string, Promise<PicElement>>,
    msgId: string,
    elementId: string,
    target: Peer,
    opts?: DownloadImageOptions,
): Promise<PicElement> {
    if (opts?.signal?.aborted) {
        throw abortError();
    }
    const timeoutMs = opts?.timeoutMs ?? PIC_POLL_TIMEOUT_MS;
    const pollIntervalMs = opts?.pollIntervalMs ?? PIC_POLL_INTERVAL_MS;
    const key = `${target.chatType}:${target.peerUid}:${msgId}:${elementId}`;
    let task = inFlight.get(key);
    if (task === undefined) {
        const created = runPicDownload(
            service,
            msgId,
            elementId,
            target,
            timeoutMs,
            pollIntervalMs,
        );
        task = created.finally(() => {
            if (inFlight.get(key) === task) {
                inFlight.delete(key);
            }
        });
        inFlight.set(key, task);
    }
    return await raceWithSignal(task, opts?.signal);
}

/**
 * 对单条消息中「本地文件与完整 URL 均缺失」的图片尝试按需下载，并返回刷新后的消息。
 * 单张下载失败不抛错，避免阻断其余图片与消息读取。
 */
export async function ensureMessageImages(
    service: NodeIKernelMsgService,
    inFlight: Map<string, Promise<PicElement>>,
    msg: RawMessage,
    opts?: DownloadImageOptions,
): Promise<RawMessage> {
    const targets = collectDownloadablePics([msg]);
    if (targets.length === 0) {
        return msg;
    }
    const peer: Peer = { chatType: msg.chatType, peerUid: msg.peerUid };
    await Promise.allSettled(
        targets.map((target) =>
            downloadImage(service, inFlight, target.msgId, target.elementId, peer, opts),
        ),
    );
    const [refreshed] = await fetchMsgsByMsgId(service, peer, [msg.msgId]);
    return refreshed ?? msg;
}
