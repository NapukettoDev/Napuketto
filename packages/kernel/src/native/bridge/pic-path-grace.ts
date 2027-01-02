/**
 * pic-path-grace：入站图片落盘宽限等待与原图下载触发辅助。
 * 入站事件常先于原图落盘到达，关闭收图补丁时原生也可能交付未下载的 picElement。
 * 本模块提供：
 *  - 本地文件完整度判定（非空普通文件，且达到声明的 fileSize）；
 *  - 原图 downloadRichMedia 参数构造与需下载元素收集；
 *  - 有界轮询宽限等待（超时原样放行，交由 canonical 层裁决或协议层按需补取）。
 */

import { statSync } from "node:fs";
import {
    type ChatType,
    ElementType,
    type Peer,
    type PicElement,
    type PicRichMediaDownloadParam,
    type RawMessage,
} from "../../types/index.js";
import { picLocalCandidates, receivedImageUrl } from "../message-codec.js";

/** 默认被动宽限上限（毫秒）：覆盖原生自动下载耗时，坏路径最多拖慢发射 2s。 */
const DEFAULT_TIMEOUT_MS = 2000;
/** 主动触发原图下载时的宽限上限（毫秒）：覆盖常见群图下载耗时，超时仍放行。 */
export const ACTIVE_DOWNLOAD_TIMEOUT_MS = 6000;
/** 轮询间隔（毫秒）。 */
const DEFAULT_INTERVAL_MS = 250;
/** 原图下载契约常量（实测：downloadType=1 原图 / thumbSize=0）。 */
const PIC_DOWNLOAD_TYPE_ORIGINAL = 1;
const PIC_THUMB_SIZE_ORIGINAL = 0;

/** 需主动触发原图下载的图片元素定位信息。 */
export interface DownloadablePicTarget {
    msgId: string;
    elementId: string;
    chatType: ChatType;
    peerUid: string;
}

/** 解析原生 fileSize 字段为正整数预期字节数；缺失或非法返回 undefined。 */
export function parseExpectedPicBytes(fileSize: string | null | undefined): number | undefined {
    if (fileSize == null || !/^[1-9]\d*$/.test(fileSize.trim())) {
        return undefined;
    }
    const parsed = Number(fileSize.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** 校验本地图片文件是否为非空普通文件，且满足声明的最小字节数（防半写入）。 */
export function isReadyLocalPicFile(path: string, expectedBytes?: number): boolean {
    try {
        const st = statSync(path, { throwIfNoEntry: false });
        if (st?.isFile() !== true || st.size <= 0) {
            return false;
        }
        return expectedBytes === undefined || st.size >= expectedBytes;
    } catch {
        // 权限错误和异常文件状态不应阻塞同批消息。
        return false;
    }
}

/** 判断 picElement 是否已存在可直接读取的本地非空图片文件。 */
export function hasReadyLocalPic(pic: PicElement | null | undefined): boolean {
    if (pic == null) {
        return false;
    }
    const expectedBytes = parseExpectedPicBytes(pic.fileSize);
    return picLocalCandidates(pic).some((path) => isReadyLocalPicFile(path, expectedBytes));
}

/** 构造图片原图 downloadRichMedia 参数（与语音下载参数契约分离）。 */
export function buildPicDownloadParam(
    msgId: string,
    elementId: string,
    target: Pick<Peer, "chatType" | "peerUid">,
): PicRichMediaDownloadParam {
    return {
        msgId,
        elementId,
        chatType: target.chatType,
        peerUid: target.peerUid,
        fileModelId: "0",
        downloadSourceType: 0,
        triggerType: 1,
        downloadType: PIC_DOWNLOAD_TYPE_ORIGINAL,
        thumbSize: PIC_THUMB_SIZE_ORIGINAL,
        filePath: "",
    };
}

/** 收集本批消息中「本地文件与完整 URL 均缺失」且可触发原生下载的图片元素。 */
export function collectDownloadablePics(msgs: readonly RawMessage[]): DownloadablePicTarget[] {
    const seen = new Set<string>();
    const out: DownloadablePicTarget[] = [];
    for (const msg of msgs) {
        if (msg.msgId === "" || msg.peerUid === "") {
            continue;
        }
        for (const element of msg.elements ?? []) {
            if (element.elementType !== ElementType.PIC || element.picElement == null) {
                continue;
            }
            const elementId = element.elementId;
            if (elementId == null || elementId === "") {
                continue;
            }
            if (receivedImageUrl(element.picElement) !== undefined) {
                continue;
            }
            if (hasReadyLocalPic(element.picElement)) {
                continue;
            }
            const key = `${msg.chatType}:${msg.peerUid}:${msg.msgId}:${elementId}`;
            if (!seen.has(key)) {
                seen.add(key);
                out.push({
                    msgId: msg.msgId,
                    elementId,
                    chatType: msg.chatType,
                    peerUid: msg.peerUid,
                });
            }
        }
    }
    return out;
}

export interface PicGraceOptions {
    /** 等待上限（毫秒），超时放行由 canonical 层置空兜底。 */
    timeoutMs?: number;
    /** 轮询间隔（毫秒）。 */
    intervalMs?: number;
}

/**
 * 是否存在「有本地候选路径但尚未落盘就绪」的 pic（= 需要宽限等待）。
 * 按元素逐一判定，避免多图消息中已缓存图片掩盖未落盘图片。
 */
export function hasPendingPicPaths(msgs: RawMessage[]): boolean {
    for (const msg of msgs) {
        for (const element of msg.elements ?? []) {
            // 只处理 PIC 元素：Linux 3.2.x 原生对象会在所有非 PIC 元素上显式携带
            // `picElement: null`（Windows 为省略）。既按 elementType 过滤，也判空兜底。
            if (element.elementType !== ElementType.PIC || element.picElement == null) {
                continue;
            }
            const candidates = picLocalCandidates(element.picElement);
            if (candidates.length === 0) {
                continue;
            }
            const expectedBytes = parseExpectedPicBytes(element.picElement.fileSize);
            if (!candidates.some((path) => isReadyLocalPicFile(path, expectedBytes))) {
                return true;
            }
        }
    }
    return false;
}

/**
 * 等待本批消息的 pic 本地路径落盘（有界轮询）。
 * 无待落盘候选 → 立即返回（快速路径零开销）。
 */
export async function awaitPicLocalPaths(
    msgs: RawMessage[],
    options: PicGraceOptions = {},
): Promise<void> {
    if (!hasPendingPicPaths(msgs)) {
        return;
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    const deadline = Date.now() + timeoutMs;
    while (true) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
        if (!hasPendingPicPaths(msgs)) {
            return;
        }
        if (Date.now() >= deadline) {
            return;
        }
    }
}
