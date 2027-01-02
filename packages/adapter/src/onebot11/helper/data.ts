/**
 * OB11 消息翻译（翻译层，拆分）
 *
 * - 单元素 segment 转换（canonicalToSegment / segmentToCanonical）与 CQ 码
 *   构建（CQ_SEGMENT_BUILDERS / cqCodeToSegment / segmentsToCqMessage）→ segment.ts
 * - 本文件保留：批量转换（canonicalToSegments / segmentsToCanonical）与
 *   接收方向 ID 空间翻译（collectReceiveNeeds / applyReceiveContext）
 *
 * 纯函数：只读入参、无副作用，翻译只做结构映射，不调 API、不读缓存。
 * NT 实体 ↔ canonical 在 kernel（types/message-element.ts），本文件只做
 * canonical ↔ OB11（segment / CQ 码）的薄映射。
 */

import type { CanonicalElement } from "@napuketto/kernel";
import { kernelError } from "@napuketto/kernel";
import { NUMERIC_RE } from "../../internal/domain/uid-uin.js";
import type { OB11MessageSegment } from "../types/index.js";
import {
    canonicalToSegment,
    cqCodeToSegment,
    parseCqMessage,
    segmentsToCqMessage,
    segmentToCanonical,
} from "./codec/index.js";

/** canonical 元素数组 → OB11 segment 数组（无法表达的元素静默跳过）。 */
export function canonicalToSegments(elements: CanonicalElement[]): OB11MessageSegment[] {
    const segments: OB11MessageSegment[] = [];
    for (const el of elements) {
        const seg = canonicalToSegment(el);
        if (seg !== null) {
            segments.push(seg);
        }
    }
    return segments;
}

/** OB11 segment 数组 → canonical 元素数组。 */
export function segmentsToCanonical(segments: OB11MessageSegment[]): CanonicalElement[] {
    const elements: CanonicalElement[] = [];
    for (const seg of segments) {
        const el = segmentToCanonical(seg);
        if (el !== null) {
            elements.push(el);
        }
    }
    return elements;
}

/**
 * 接收方向翻译上下文（ID 空间转换）。
 * 翻译核心保持纯函数，调用方在协议边界准备上下文注入：
 * canonical 的 at.target 是 NT uid、reply.messageId 是 NT 雪花 msgId，
 * OB11 需要 uin / OB11 message_id。
 */
/** OB11 sender.role 值域（群聊；私聊 sender 无 role）。 */
export type GroupSenderRole = "owner" | "admin" | "member";

export interface ReceiveTranslateContext {
    /** uid → uin 映射（at 段目标转换；缺省不转换）。 */
    uidToUin?: Map<string, string>;
    /** NT msgId → OB11 message_id（reply 段转换；缺省不转换）。 */
    msgIdToOb11Id?: (msgId: string) => number | undefined;
    /** reply msgSeq → OB11 message_id（messageId 缺失时按 seq 兜底反查结果）。 */
    replySeqToOb11Id?: Map<string, number>;
    /** 群消息发送者角色（owner/admin，来自 GroupCache；缺省 member）。私聊忽略。 */
    senderRole?: GroupSenderRole;
    /** 私聊发送者昵称回填（原生消息昵称为空时从好友缓存/API 补全；群聊忽略）。 */
    senderNickname?: string;
}

/** 入站 reply 引用线索（NT msgId 与同会话 msgSeq 均可选，至少保留一项有效值）。 */
export interface ReceiveReplyRef {
    msgId?: string;
    msgSeq?: string;
}

/** 引用 ID / seq 是否有效（非空且非占位 `"0"`）。 */
function isValidReplyRef(value: string | undefined): value is string {
    return value !== undefined && value !== "" && value !== "0";
}

function extractReplyRef(el: Extract<CanonicalElement, { type: "reply" }>): ReceiveReplyRef | null {
    const msgId = isValidReplyRef(el.messageId) ? el.messageId : undefined;
    const msgSeq = isValidReplyRef(el.msgSeq) ? el.msgSeq : undefined;
    if (msgId === undefined && msgSeq === undefined) {
        return null;
    }
    return {
        ...(msgId !== undefined ? { msgId } : {}),
        ...(msgSeq !== undefined ? { msgSeq } : {}),
    };
}

/**
 * 收集 canonical 元素里需要转换的 at uid / reply 引用线索（接收方向）。
 * 调用方据此批量 uidToUin、优先按同会话 seq 复用/校准 reply 或幂等登记 msgId。
 */
export function collectReceiveNeeds(elements: CanonicalElement[]): {
    atUids: string[];
    replyMsgIds: string[];
    replyMsgSeqs: string[];
    replyRefs: ReceiveReplyRef[];
} {
    const atUids = new Set<string>();
    const replyMsgIds = new Set<string>();
    const replyMsgSeqs = new Set<string>();
    const replyRefs: ReceiveReplyRef[] = [];
    const seenReplyKeys = new Set<string>();
    for (const el of elements) {
        if (
            el.type === "at" &&
            el.target !== "all" &&
            el.uin === undefined &&
            !NUMERIC_RE.test(el.target)
        ) {
            atUids.add(el.target);
        } else if (el.type === "reply") {
            const ref = extractReplyRef(el);
            if (ref === null) continue;
            if (ref.msgId !== undefined) replyMsgIds.add(ref.msgId);
            if (ref.msgSeq !== undefined) replyMsgSeqs.add(ref.msgSeq);
            const key = `${ref.msgId ?? ""}\0${ref.msgSeq ?? ""}`;
            if (!seenReplyKeys.has(key)) {
                seenReplyKeys.add(key);
                replyRefs.push(ref);
            }
        }
    }
    return {
        atUids: [...atUids],
        replyMsgIds: [...replyMsgIds],
        replyMsgSeqs: [...replyMsgSeqs],
        replyRefs,
    };
}

/**
 * 接收方向 reply 段 ID 映射。
 * 优先采用同会话 msgSeq 精确解析出的 OB11 ID（规避 QQNT 漂移 replayMsgId），
 * 再查 NT msgId 映射，彻底无法解析时绝不透传 `"0"`。
 */
function applyReceiveReply(
    el: Extract<CanonicalElement, { type: "reply" }>,
    ctx: ReceiveTranslateContext,
): CanonicalElement {
    if (isValidReplyRef(el.msgSeq)) {
        const seqId = ctx.replySeqToOb11Id?.get(el.msgSeq);
        if (seqId !== undefined) {
            return { ...el, messageId: String(seqId) };
        }
    }
    if (isValidReplyRef(el.messageId)) {
        const id = ctx.msgIdToOb11Id?.(el.messageId);
        if (id !== undefined) {
            return { ...el, messageId: String(id) };
        }
        return el;
    }
    return el.messageId === "" ? el : { ...el, messageId: "" };
}

/**
 * canonical 元素数组 → 应用接收方向 ID 转换（at uid→uin、reply NT msgId/seq→OB11 id）。
 * 无法解析的 at 按文本保留显示内容，无法解析的 reply 由 canonicalToSegment 跳过。
 */
export function applyReceiveContext(
    elements: CanonicalElement[],
    ctx: ReceiveTranslateContext,
): CanonicalElement[] {
    const out: CanonicalElement[] = [];
    for (const el of elements) {
        if (el.type === "at" && el.target !== "all") {
            const uin = el.uin ?? ctx.uidToUin?.get(el.target) ?? recoverAtUin(el.target);
            out.push(
                uin !== undefined && uin !== "0" && NUMERIC_RE.test(uin)
                    ? { ...el, target: uin }
                    : { type: "text", text: `@${el.display ?? ""}` },
            );
            continue;
        }
        if (el.type === "reply") {
            out.push(applyReceiveReply(el, ctx));
            continue;
        }
        out.push(el);
    }
    return out;
}

function recoverAtUin(target: string): string | undefined {
    if (NUMERIC_RE.test(target)) return target;
    // QQNT can return a placeholder NT UID followed by the original UIN.
    return /^u_[a-zA-Z0-9*_-]+_(\d+)$/.exec(target)?.[1];
}

/**
 * 发送方向翻译上下文（ID 空间转换）。
 * OB11 的 at.qq 是 uin、reply.id 是 OB11 message_id，canonical 需要 uid / NT msgId。
 */
export interface SendTranslateContext {
    /** uin → uid 映射（at 段目标转换；缺省不转换）。 */
    uinToUid?: Map<string, string>;
    /** OB11 message_id → NT msgId（reply 段转换；缺省原样透传）。 */
    ob11IdToMsgId?: (id: number) => string | undefined;
}

/**
 * at 段：uin → uid（缺省不转换）。
 * `u_...` 已是 NT UID：直通（不再查映射，与 loader ipc-actions 的 at 归一化同契约）。
 */
function translateAtElement(
    el: Extract<CanonicalElement, { type: "at" }>,
    ctx: SendTranslateContext,
): CanonicalElement {
    if (el.target.startsWith("u_")) {
        return el;
    }
    const uid = ctx.uinToUid?.get(el.target);
    return uid !== undefined && NUMERIC_RE.test(el.target)
        ? { ...el, target: uid, uin: el.target }
        : el;
}

/** reply 段：OB11 message_id → NT msgId（反查不到原样透传）。 */
function translateReplyElement(
    el: Extract<CanonicalElement, { type: "reply" }>,
    ctx: SendTranslateContext,
): CanonicalElement {
    const num = Number(el.messageId);
    if (Number.isNaN(num)) {
        return el;
    }
    const msgId = ctx.ob11IdToMsgId?.(num);
    return msgId !== undefined ? { ...el, messageId: msgId } : el;
}

/**
 * canonical 元素数组 → 应用发送方向 ID 转换（at uin→uid、reply OB11 id→NT msgId）。
 * reply 反查不到时原样透传（兼容客户端直接给 NT msgId 的输入，不报错）。
 */
export function applySendContext(
    elements: CanonicalElement[],
    ctx: SendTranslateContext,
): CanonicalElement[] {
    if (ctx.uinToUid === undefined && ctx.ob11IdToMsgId === undefined) {
        return elements;
    }
    const out: CanonicalElement[] = [];
    for (const el of elements) {
        if (el.type === "at" && el.target !== "all") {
            out.push(translateAtElement(el, ctx));
            continue;
        }
        if (el.type === "reply") {
            out.push(translateReplyElement(el, ctx));
            continue;
        }
        out.push(el);
    }
    return out;
}

/** CQ 码字符串 → OB11 segment 数组（未知 CQ 类型保留为 text 段原文）。 */
export function cqMessageToSegments(text: string, maxSegments = Infinity): OB11MessageSegment[] {
    const parts = parseCqMessage(text);
    if (parts.length > maxSegments) {
        throw kernelError(`消息段数超过 ${maxSegments}`, "INVALID_PARAM");
    }
    const segments: OB11MessageSegment[] = [];
    for (const part of parts) {
        if (typeof part === "string") {
            if (part.length > 0) {
                segments.push({ type: "text", data: { text: part } });
            }
        } else {
            const seg = cqCodeToSegment(part);
            if (seg !== null) {
                segments.push(seg);
            }
        }
    }
    return segments;
}

/** canonical 元素数组 → CQ 码字符串。 */
export function canonicalToCqMessage(elements: CanonicalElement[]): string {
    return segmentsToCqMessage(canonicalToSegments(elements));
}

/** CQ 码字符串 → canonical 元素数组。 */
export function cqMessageToCanonical(text: string): CanonicalElement[] {
    return segmentsToCanonical(cqMessageToSegments(text));
}
