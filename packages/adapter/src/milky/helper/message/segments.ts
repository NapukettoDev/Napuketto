/**
 * Milky 消息段 ↔ canonical 元素转换（纯函数）
 *
 * 接收方向：canonical → IncomingSegment（规范 14 种中映射 13 种，含 forward；
 * market_face / markdown 无 canonical 对应，unknown 一律跳过——规范兼容性要求
 * 「数组中未知项跳过」）。合并转发由 kernel 统一映射为 canonical forward
 * （兼容 multiForwardMsgElement 与 com.tencent.multimsg ARK 卡片），并由
 * rawMessageToIncomingSegments 补充 multiForwardMsgElement.fileName 标题及去重。
 * 发送方向：OutgoingSegment → canonical（10 种全映射；forward 顶层段不走本转换器，
 * 由 sendMilkyMessage 分流到组装链——本转换器内 forward 报错只拦截混发/嵌套）。
 *
 * 入站载荷是不可信输入：入口 zod 只保证 `{type, data}` 形状，字段级类型由本文件的
 * `hasStringProp` / `hasNumberProp` 守卫逐项校验（缺失即 INVALID_PARAM），
 * 不再把入口值谎称成完整 OutgoingSegment 或 `seg.data.xxx` 盲取。
 */
import type { CanonicalElement, RawMessage } from "@napuketto/kernel";
import {
    hasNumberProp,
    hasStringProp,
    isRecord,
    kernelError,
    toCanonicalElements,
} from "@napuketto/kernel";
import type { IncomingSegment, OutgoingSegment } from "../../types.js";

/** 发送段的最小形状（入口只保证 type 为 string、data 为对象）。 */
export interface RawOutgoingSegment {
    type: string;
    data: Record<string, unknown>;
}

/** 发送段最小形状守卫（type + data 对象）。 */
export function isRawOutgoingSegment(val: unknown): val is RawOutgoingSegment {
    return isRecord(val) && hasStringProp(val, "type") && isRecord(val["data"]);
}

/** reply 段回填元信息（广播/action 路径异步取得，翻译纯函数消费）。 */
export interface ReplyMeta {
    messageSeq: number;
    senderId: number;
    time: number;
}

/** 接收段转换上下文（enrichment 产物）。 */
export interface ReceiveSegmentContext {
    /** at uid → uin（mention.user_id 需要 uin；缺省不转换，转换失败跳过该段）。 */
    uidToUin?: Map<string, string>;
    /** reply NT msgId → 引用消息元信息（回填 message_seq/sender_id/time）。 */
    replyMeta?: Map<string, ReplyMeta>;
}

/** uin 字符串 → Milky user_id（非有限正数 = 转换失败）。 */
function toUserId(uin: string): number | undefined {
    const n = Number(uin);
    return Number.isFinite(n) && n >= 10001 ? n : undefined;
}

/** canonical 元素 → IncomingSegment 列表（unknown / 转换失败段跳过）。 */
export function canonicalToIncomingSegments(
    elements: CanonicalElement[],
    ctx: ReceiveSegmentContext = {},
): IncomingSegment[] {
    const out: IncomingSegment[] = [];
    for (const el of elements) {
        const seg = canonicalToIncomingSegment(el, ctx);
        if (seg !== null) {
            out.push(seg);
        }
    }
    return out;
}

/** canonical image → image 段（resource_id = 本地路径优先，url 兜底）。 */
function imageToIncoming(el: Extract<CanonicalElement, { type: "image" }>): IncomingSegment {
    if (el.path === "" && !el.url) return { type: "text", data: { text: "[图片不可用]" } };
    return {
        type: "image",
        data: {
            resource_id: el.path !== "" ? el.path : (el.url ?? ""),
            temp_url: el.url ?? "",
            width: el.size?.width ?? 0,
            height: el.size?.height ?? 0,
            summary: "",
            sub_type: "normal",
        },
    };
}

/** canonical voice → record 段。 */
function voiceToIncoming(el: Extract<CanonicalElement, { type: "voice" }>): IncomingSegment {
    return {
        type: "record",
        data: {
            resource_id: el.path !== "" ? el.path : (el.url ?? ""),
            temp_url: el.url ?? "",
            duration: el.durationMs !== undefined ? Math.round(el.durationMs / 1000) : 0,
        },
    };
}

/** canonical video → video 段。 */
function videoToIncoming(el: Extract<CanonicalElement, { type: "video" }>): IncomingSegment {
    return {
        type: "video",
        data: {
            resource_id: el.path !== "" ? el.path : (el.url ?? ""),
            temp_url: el.url ?? "",
            width: el.width ?? 0,
            height: el.height ?? 0,
            duration: el.durationSec ?? 0,
        },
    };
}

/**
 * canonical → IncomingSegment 单元素分发（可辨识联合 switch）。
 * 未映射类型（unknown / 规范无对应）→ null（规范兼容性要求跳过）。
 */
function canonicalToIncomingSegment(
    el: CanonicalElement,
    ctx: ReceiveSegmentContext,
): IncomingSegment | null {
    switch (el.type) {
        case "at":
            return atToIncoming(el, ctx);
        case "reply":
            return replyToIncoming(el, ctx);
        case "text":
            return { type: "text", data: { text: el.text } };
        case "face":
            return { type: "face", data: { face_id: el.id, is_large: false } };
        case "file":
            return fileToIncoming(el);
        case "image":
            return imageToIncoming(el);
        case "voice":
            return voiceToIncoming(el);
        case "video":
            return videoToIncoming(el);
        case "forward":
            return forwardToIncoming(el);
        case "json":
            return {
                type: "light_app",
                data: { app_name: parseAppName(el.raw), json_payload: rawToPayload(el.raw) },
            };
        case "xml":
            return { type: "xml", data: { service_id: 0, xml_payload: rawToPayload(el.raw) } };
        default:
            return null;
    }
}

/** canonical at → mention / mention_all（uid→uin 失败跳过该段）。 */
function atToIncoming(
    el: Extract<CanonicalElement, { type: "at" }>,
    ctx: ReceiveSegmentContext,
): IncomingSegment | null {
    if (el.target === "all") {
        return { type: "mention_all", data: {} };
    }
    const uin = ctx.uidToUin?.get(el.target) ?? el.target;
    const userId = toUserId(uin);
    if (userId === undefined) {
        return null;
    }
    return { type: "mention", data: { user_id: userId, name: el.display ?? "" } };
}

/** 正整数字符串解析（Milky message_seq 兜底用）。 */
function toPositiveInt(raw: string | undefined): number | undefined {
    if (raw === undefined || raw === "") {
        return undefined;
    }
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** canonical reply → reply 段（引用元信息经 ctx 回填，未命中时回退 canonical msgSeq/senderUin，仍无则 0 兜底）。 */
function replyToIncoming(
    el: Extract<CanonicalElement, { type: "reply" }>,
    ctx: ReceiveSegmentContext,
): IncomingSegment {
    const meta = ctx.replyMeta?.get(el.messageId);
    const fallbackSeq = toPositiveInt(el.msgSeq) ?? 0;
    const fallbackSender = el.senderUin !== undefined ? (toUserId(el.senderUin) ?? 0) : 0;
    return {
        type: "reply",
        data: {
            message_seq: meta?.messageSeq ?? fallbackSeq,
            sender_id: meta?.senderId ?? fallbackSender,
            sender_name: null,
            time: meta?.time ?? 0,
            segments: [],
        },
    };
}

/** canonical file → file 段。 */
function fileToIncoming(el: Extract<CanonicalElement, { type: "file" }>): IncomingSegment {
    return {
        type: "file",
        data: {
            file_id: el.path,
            file_name: el.name ?? "",
            file_size: el.size ?? 0,
        },
    };
}

/** canonical forward → forward 段（缺失有效 forward_id 时跳过）。 */
function forwardToIncoming(
    el: Extract<CanonicalElement, { type: "forward" }>,
): IncomingSegment | null {
    const forwardId = el.messageIds[0]?.trim();
    if (forwardId === undefined || forwardId === "") {
        return null;
    }
    return incomingForwardSegment(forwardId, "");
}

/** 合并转发 → forward 段；title 取 NT fileName（ARK 卡片无 fileName 时为空串）。 */
export function incomingForwardSegment(resId: string, title: string): IncomingSegment {
    return {
        type: "forward",
        data: {
            forward_id: resId,
            title,
            preview: [],
            summary: "",
        },
    };
}

/** RawMessage 中的合并转发元素形状。 */
export type MultiForwardElement = NonNullable<
    RawMessage["elements"][number]["multiForwardMsgElement"]
>;

/** 提取出的合并转发元信息（已按 resId 去重，优先保留 multiForwardMsgElement 标题）。 */
interface ForwardEntryMeta {
    resId: string;
    title: string;
    xmlContent: string;
}

/** 解析 com.tencent.multimsg ARK 卡片中的非空 resid（与 kernel arkToCanonical 判定一致）。 */
function parseMultimsgArkResId(bytes: string | null | undefined): string | undefined {
    if (typeof bytes !== "string" || !bytes.includes("com.tencent.multimsg")) {
        return undefined;
    }
    try {
        const parsed: unknown = JSON.parse(bytes);
        if (!isRecord(parsed) || parsed["app"] !== "com.tencent.multimsg") {
            return undefined;
        }
        const meta = parsed["meta"];
        const detail = isRecord(meta) ? meta["detail"] : undefined;
        const resid = isRecord(detail) ? detail["resid"] : undefined;
        if (typeof resid === "string" && resid.trim() !== "") {
            return resid.trim();
        }
        return undefined;
    } catch {
        return undefined;
    }
}

/**
 * 从 RawMessage 提取合并转发元信息（兼容 multiForwardMsgElement 与
 * com.tencent.multimsg ARK 卡片，按 resId 去重并保留 fileName 标题）。
 */
function extractForwardEntries(msg: RawMessage): ForwardEntryMeta[] {
    if (!Array.isArray(msg.elements)) {
        return [];
    }
    const byResId = new Map<string, ForwardEntryMeta>();
    for (const el of msg.elements) {
        const multi = el.multiForwardMsgElement;
        if (multi != null) {
            const resId = multi.resId?.trim() ?? "";
            if (resId !== "") {
                byResId.set(resId, {
                    resId,
                    title: multi.fileName ?? "",
                    xmlContent: multi.xmlContent ?? "",
                });
            }
        }
        const arkResId = parseMultimsgArkResId(el.arkElement?.bytesData);
        if (arkResId !== undefined && !byResId.has(arkResId)) {
            byResId.set(arkResId, {
                resId: arkResId,
                title: "",
                xmlContent: "",
            });
        }
    }
    return Array.from(byResId.values());
}

/** 从 RawMessage 查找首个合并转发元素（兼容 com.tencent.multimsg ARK 卡片）。 */
export function findMultiForwardElement(msg: RawMessage): MultiForwardElement | undefined {
    const first = extractForwardEntries(msg)[0];
    if (first === undefined) {
        return undefined;
    }
    return {
        resId: first.resId,
        fileName: first.title,
        xmlContent: first.xmlContent,
    };
}

/** 从 RawMessage 提取合并转发 resId 列表（已去重，供索引登记使用）。 */
export function extractForwardResIds(msg: RawMessage): string[] {
    return extractForwardEntries(msg).map((entry) => entry.resId);
}

/** 从 RawMessage 提取合并转发接收段（已去重；无则返回空数组）。 */
export function extractForwardSegments(msg: RawMessage): IncomingSegment[] {
    return extractForwardEntries(msg).map((entry) =>
        incomingForwardSegment(entry.resId, entry.title),
    );
}

/** 对 canonical 产出的 forward 段按 forward_id 去重，并回填 multiForwardMsgElement 标题。 */
function finalizeForwardSegments(
    segments: IncomingSegment[],
    titlesByResId: Map<string, string>,
): IncomingSegment[] {
    const seen = new Set<string>();
    const out: IncomingSegment[] = [];
    for (const seg of segments) {
        if (seg.type !== "forward") {
            out.push(seg);
            continue;
        }
        const forwardId = seg.data.forward_id;
        if (seen.has(forwardId)) {
            continue;
        }
        seen.add(forwardId);
        const title = titlesByResId.get(forwardId) ?? seg.data.title;
        out.push(title === seg.data.title ? seg : incomingForwardSegment(forwardId, title));
    }
    return out;
}

/** RawMessage → 接收段转换上下文（支持预构建 forward 段覆写）。 */
export interface RawReceiveSegmentContext extends ReceiveSegmentContext {
    /** 合并转发段覆写：缺省时由 canonical 转换并补全 multiForwardMsgElement 标题。 */
    forwardSegments?: IncomingSegment[];
}

/** RawMessage → IncomingSegment 列表（canonical 映射 + forward 标题补全与去重）。 */
export function rawMessageToIncomingSegments(
    msg: RawMessage,
    ctx: RawReceiveSegmentContext = {},
): IncomingSegment[] {
    const receiveCtx: ReceiveSegmentContext = {
        ...(ctx.uidToUin !== undefined ? { uidToUin: ctx.uidToUin } : {}),
        ...(ctx.replyMeta !== undefined ? { replyMeta: ctx.replyMeta } : {}),
    };
    const canonical = toCanonicalElements(msg);
    if (ctx.forwardSegments !== undefined) {
        const segments = canonicalToIncomingSegments(
            canonical.filter((el) => el.type !== "forward"),
            receiveCtx,
        );
        segments.push(...ctx.forwardSegments);
        return segments;
    }
    const titlesByResId = new Map(
        extractForwardEntries(msg).map((entry) => [entry.resId, entry.title]),
    );
    return finalizeForwardSegments(
        canonicalToIncomingSegments(canonical, receiveCtx),
        titlesByResId,
    );
}

/** json 载荷 → 小程序名（spec app_name：JSON 顶层 app 字段，取不到空串）。 */
function parseAppName(raw: unknown): string {
    let obj: unknown = raw;
    if (typeof raw === "string") {
        try {
            obj = JSON.parse(raw);
        } catch {
            return "";
        }
    }
    if (!isRecord(obj)) {
        return "";
    }
    const app = obj["app"];
    return typeof app === "string" ? app : "";
}

/** canonical json/xml raw → 字符串载荷（字符串原样，其余 JSON 序列化）。 */
function rawToPayload(raw: unknown): string {
    if (typeof raw === "string") {
        return raw;
    }
    try {
        return JSON.stringify(raw) ?? "";
    } catch {
        return "";
    }
}

/**
 * OutgoingSegment 数组 → canonical 元素（同步映射；媒体 URI 解析与 at uin→uid
 * 由调用方在返回值上继续处理）。
 *
 * 入参兼容 `RawOutgoingSegment`（HTTP 载荷只保证 {type,data} 形状）：已知类型的
 * 必填字段逐项守卫，缺失/类型错误立即抛 INVALID_PARAM；未知 type 按协议跳过。
 * forward 在此报错：顶层 forward 已由 sendMilkyMessage 分流到组装链（message.ts），
 * 命中本分支 = forward 与其他段混发漏网或嵌套 forward（组装链内逐项转换经过此处）
 * ——均显式拒绝。
 */
export function outgoingSegmentsToCanonical(
    segments: readonly (OutgoingSegment | RawOutgoingSegment)[],
): {
    elements: CanonicalElement[];
    atUins: string[];
    replySeqs: number[];
} {
    const elements: CanonicalElement[] = [];
    const atUins: string[] = [];
    const replySeqs: number[] = [];
    for (const seg of segments) {
        const converted = outgoingSegmentToCanonical(seg);
        if (converted === null) {
            continue;
        }
        elements.push(converted.element);
        if (converted.atUin !== undefined) {
            atUins.push(converted.atUin);
        }
        if (converted.replySeq !== undefined) {
            replySeqs.push(converted.replySeq);
        }
    }
    return { elements, atUins, replySeqs };
}

/** 单段转换结果（附带回填所需的 at uin / reply seq）。 */
interface OutgoingConversion {
    element: CanonicalElement;
    atUin?: string;
    replySeq?: number;
}

/** 已知段缺必填字段 / 类型错误 → INVALID_PARAM。 */
function invalidSegment(type: string): never {
    throw kernelError(`Milky 消息段 ${type} 参数不合法`, "INVALID_PARAM");
}

/** 媒体段（image/record/video，必填 uri: string）。 */
function mediaSegment(
    type: "image" | "record" | "video",
    data: Record<string, unknown>,
): OutgoingConversion {
    if (!hasStringProp(data, "uri")) {
        return invalidSegment(type);
    }
    const path = data["uri"];
    if (type === "record") {
        return { element: { type: "voice", path } };
    }
    return { element: { type: type === "image" ? "image" : "video", path } };
}

/** 单段分派（可辨识联合 switch）：已知类型逐项守卫，未知段跳过（规范兼容性要求）。 */
function outgoingSegmentToCanonical(
    seg: OutgoingSegment | RawOutgoingSegment,
): OutgoingConversion | null {
    const data: Record<string, unknown> = isRecord(seg.data) ? seg.data : {};
    switch (seg.type) {
        case "text":
            if (!hasStringProp(data, "text")) {
                return invalidSegment("text");
            }
            return { element: { type: "text", text: data["text"] } };
        case "mention": {
            if (!hasNumberProp(data, "user_id")) {
                return invalidSegment("mention");
            }
            const uin = String(data["user_id"]);
            return { element: { type: "at", target: uin }, atUin: uin };
        }
        case "mention_all":
            return { element: { type: "at", target: "all" } };
        case "face":
            if (!hasStringProp(data, "face_id")) {
                return invalidSegment("face");
            }
            return { element: { type: "face", id: data["face_id"] } };
        case "reply":
            if (!hasNumberProp(data, "message_seq")) {
                return invalidSegment("reply");
            }
            return {
                element: { type: "reply", messageId: String(data["message_seq"]) },
                replySeq: data["message_seq"],
            };
        case "image":
            return mediaSegment("image", data);
        case "record":
            return mediaSegment("record", data);
        case "video":
            return mediaSegment("video", data);
        case "light_app": {
            const payload = data["json_payload"];
            return { element: { type: "json", raw: typeof payload === "string" ? payload : "" } };
        }
        case "forward":
            throw kernelError(
                "forward 段不可与其他消息段混发或嵌套（顶层 forward 须单独发送）",
                "INVALID_PARAM",
            );
        default:
            // 未知段：跳过（规范兼容性要求）
            return null;
    }
}
