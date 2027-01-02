/**
 * 消息转发域动作
 *
 * - send_group_forward_msg / send_private_forward_msg：
 *   1. 引用节点 `{ type: "node", data: { id } }`：经 MessageUnique 反查源 msgId + peer，
 *      直接调 MsgApi.sendForwardMessage
 *   2. 自定义节点 `{ type: "node", data: { content, nickname/name?, user_id/uin?, time? } }`：
 *      走 OB11 发送准备管线逐条发送临时消息（优先经机器人自聊 C2C 中转以减少目标会话刷屏，
 *      失败时回退目标会话）→ MsgApi.sendForwardMessage（透传 senderShowNames）→
 *      best-effort 撤回临时消息；不支持单次请求混用 id 与 content 节点，也不支持嵌套 forward
 * - forward_group_single_msg / forward_friend_single_msg：message_id 反查
 *   源 msgId + peer；group_id/user_id 为目标 → MsgApi.forwardSingleMessage
 * - get_forward_msg：message_id / id → fetchForwardMessage（getMultiMsg）
 *   → 每条 toOb11MessageInfo → { messages }
 */

import {
    type CanonicalElement,
    ChatType,
    errorMessage,
    kernelError,
    type Peer,
} from "@napuketto/kernel";
import { z } from "zod";
import type { OneBotApi } from "../../api/onebot-api.js";
import { toOb11MessageInfo } from "../../helper/index.js";
import { type MessageUnique, resolveMsgIdAndPeer } from "../../helper/message-unique.js";
import {
    defineOb11Action,
    type Ob11Action,
    positiveIdSchema,
    resolveTargetPeer,
    resolveUid,
} from "../base-action.js";
import { MAX_FORWARD_NODES, MAX_MESSAGE_SEGMENTS } from "../limits.js";
import { parseOb11SendSegments, prepareOb11SegmentsForSend, type SendMsgDeps } from "./send.js";

const forwardIdOrTimeSchema = z.union([z.number(), z.string()]);

const forwardNodeContentSchema = z.union([
    z.string().refine((value) => value.trim().length > 0, "自定义合并转发节点内容不能为空"),
    z.array(z.unknown()).min(1).max(MAX_MESSAGE_SEGMENTS),
]);

const forwardNodeSchema = z.object({
    type: z.literal("node").optional(),
    data: z
        .object({
            id: z.unknown().optional(),
            user_id: forwardIdOrTimeSchema.optional(),
            uin: forwardIdOrTimeSchema.optional(),
            nickname: z.string().optional(),
            name: z.string().optional(),
            time: forwardIdOrTimeSchema.optional(),
            content: z.unknown().optional(),
        })
        .optional(),
});

const sendGroupForwardMsgSchema = z.object({
    group_id: positiveIdSchema,
    // 上界见 action/limits.ts
    messages: z.array(z.unknown()).max(MAX_FORWARD_NODES).default([]),
});

const sendPrivateForwardMsgSchema = z.object({
    user_id: positiveIdSchema,
    // 上界见 action/limits.ts
    messages: z.array(z.unknown()).max(MAX_FORWARD_NODES).default([]),
});

const forwardSingleMsgSchema = z.object({
    message_id: z.union([z.number(), z.string()]),
    group_id: positiveIdSchema.optional(),
    user_id: positiveIdSchema.optional(),
});

type ForwardSingleMsgPayload = z.infer<typeof forwardSingleMsgSchema>;

const getForwardMsgSchema = z.object({
    message_id: z.union([z.number(), z.string()]).optional(),
    id: z.union([z.number(), z.string()]).optional(),
});

/** 合并转发依赖（OneBotApi 视图，由装配方注入）。 */
type ForwardMsgDeps = SendMsgDeps & Pick<OneBotApi, "selfUid" | "selfUin">;

interface ReferenceSourceMessage {
    msgId: string;
    peer: Peer;
}

interface CustomForwardNode {
    content: string | unknown[];
    senderShowName: string;
}

interface PreparedCustomForwardNode {
    elements: CanonicalElement[];
    senderShowName: string;
}

type ParsedForwardPlan =
    | { kind: "reference"; sources: ReferenceSourceMessage[] }
    | { kind: "custom"; nodes: CustomForwardNode[] };

function pickSenderShowName(nickname: string | undefined, name: string | undefined): string {
    const primary = nickname?.trim();
    if (primary !== undefined && primary !== "") {
        return primary;
    }
    return name?.trim() ?? "";
}

function isSamePeer(a: Peer, b: Peer): boolean {
    return a.chatType === b.chatType && a.peerUid === b.peerUid;
}

function resolveReferenceSource(
    id: unknown,
    unique: MessageUnique,
): ReferenceSourceMessage | undefined {
    if (typeof id !== "number" && typeof id !== "string") {
        return undefined;
    }
    const msgId = unique.getMsgId(Number(id));
    if (msgId === undefined) {
        return undefined;
    }
    const peer = unique.getPeer(msgId);
    return peer === undefined ? undefined : { msgId, peer };
}

/** 解析 node 元素列表：分流为纯 id 引用或纯 content 自定义节点（禁止混用）。 */
function parseForwardPlan(messages: unknown[], unique: MessageUnique): ParsedForwardPlan {
    const sources: ReferenceSourceMessage[] = [];
    const customNodes: CustomForwardNode[] = [];
    let hasReferenceNode = false;

    for (const [index, raw] of messages.entries()) {
        const parsed = forwardNodeSchema.safeParse(raw);
        const data = parsed.success ? parsed.data.data : undefined;
        if (data === undefined) {
            continue;
        }
        const hasId = data.id !== undefined;
        const hasContent = data.content !== undefined;
        if (hasId && hasContent) {
            throw kernelError("合并转发节点不能同时包含 id 与 content", "INVALID_PARAM");
        }
        if (hasContent) {
            const contentParsed = forwardNodeContentSchema.safeParse(data.content);
            if (!contentParsed.success) {
                throw kernelError(
                    `自定义合并转发第 ${index + 1} 个节点 content 必须是非空消息段数组或非空字符串`,
                    "INVALID_PARAM",
                );
            }
            customNodes.push({
                content: contentParsed.data,
                senderShowName: pickSenderShowName(data.nickname, data.name),
            });
            continue;
        }
        if (hasId) {
            hasReferenceNode = true;
            const resolved = resolveReferenceSource(data.id, unique);
            if (resolved !== undefined) {
                sources.push(resolved);
            }
        }
    }

    if (customNodes.length > 0 && hasReferenceNode) {
        throw kernelError(
            "合并转发暂不支持混用 node.data.id 与 node.data.content",
            "INVALID_PARAM",
        );
    }
    if (customNodes.length > 0) {
        return { kind: "custom", nodes: customNodes };
    }
    return { kind: "reference", sources };
}

/** 解析自定义合并转发临时消息中转会话：优先机器人自聊 C2C，缺失时回退目标会话。 */
async function resolveStagingPeer(target: Peer, deps: ForwardMsgDeps): Promise<Peer> {
    const selfUid = deps.selfUid?.trim();
    if (selfUid !== undefined && selfUid !== "") {
        return { chatType: ChatType.C2C, peerUid: selfUid };
    }
    const selfUin = deps.selfUin?.trim();
    if (selfUin !== undefined && selfUin !== "") {
        try {
            const resolved = (await deps.uinToUid([selfUin])).get(selfUin)?.trim();
            if (resolved !== undefined && resolved !== "") {
                return { chatType: ChatType.C2C, peerUid: resolved };
            }
        } catch (err) {
            // 自聊 uid 查询失败时回退目标会话中转，不阻塞发送
            deps.logger?.warn(
                { selfUin, error: errorMessage(err) },
                "ob11: 自定义合并转发解析自身 uid 失败，回退目标会话中转",
            );
        }
    }
    return target;
}

/** 临时消息清理（best-effort：不覆盖合并转发本身的成功或失败结果）。 */
async function recallTempMessages(
    peer: Peer,
    msgIds: string[],
    deps: Pick<OneBotApi, "msgApi" | "logger">,
): Promise<void> {
    try {
        await deps.msgApi.recallMessage(peer, msgIds);
    } catch (err) {
        deps.logger?.warn(
            {
                peer: peer.peerUid,
                count: msgIds.length,
                error: errorMessage(err),
            },
            "ob11: forward 临时消息撤回失败",
        );
    }
}

/** 在指定中转会话逐条发送临时消息 → 打包合并转发 → best-effort 撤回临时消息。 */
async function stageAndForward(
    stagingPeer: Peer,
    target: Peer,
    preparedNodes: readonly PreparedCustomForwardNode[],
    deps: ForwardMsgDeps,
): Promise<{ msgId: string }> {
    const srcMsgIds: string[] = [];
    try {
        for (const node of preparedNodes) {
            const sent = await deps.msgApi.sendMessage(stagingPeer, node.elements);
            srcMsgIds.push(sent.msgId);
        }
        const senderShowNames = preparedNodes.map((node) => node.senderShowName);
        return await deps.msgApi.sendForwardMessage(target, stagingPeer, srcMsgIds, {
            senderShowNames,
        });
    } finally {
        if (srcMsgIds.length > 0) {
            await recallTempMessages(stagingPeer, srcMsgIds, deps);
        }
    }
}

/** 自定义合并转发发送：预准备所有节点 → 优先自聊中转（失败回退目标会话）→ 映射 message_id。 */
async function sendCustomForward(
    nodes: readonly CustomForwardNode[],
    target: Peer,
    deps: ForwardMsgDeps,
): Promise<{ message_id: number }> {
    const preparedNodes: PreparedCustomForwardNode[] = [];
    for (const [index, node] of nodes.entries()) {
        const segments = parseOb11SendSegments({ message: node.content });
        if (segments.some((segment) => segment.type === "forward")) {
            throw kernelError("自定义合并转发节点不支持嵌套 forward 段", "INVALID_PARAM");
        }
        const elements = await prepareOb11SegmentsForSend(segments, target, deps);
        if (elements.length === 0) {
            throw kernelError(`自定义合并转发第 ${index + 1} 个节点无可用消息段`, "INVALID_PARAM");
        }
        preparedNodes.push({ elements, senderShowName: node.senderShowName });
    }

    const stagingPeer = await resolveStagingPeer(target, deps);
    let sent: { msgId: string };
    if (isSamePeer(stagingPeer, target)) {
        sent = await stageAndForward(target, target, preparedNodes, deps);
    } else {
        try {
            sent = await stageAndForward(stagingPeer, target, preparedNodes, deps);
        } catch (err) {
            // 部分 QQNT 版本可能拒绝自聊发消息或跨会话合并转发，回退目标会话中转
            deps.logger?.warn(
                {
                    stagingPeer: stagingPeer.peerUid,
                    targetPeer: target.peerUid,
                    error: errorMessage(err),
                },
                "ob11: 自定义合并转发自聊中转失败，回退目标会话中转",
            );
            sent = await stageAndForward(target, target, preparedNodes, deps);
        }
    }
    return { message_id: deps.messageUnique.alloc(sent.msgId, target) };
}

/** 合并转发发送（群/私聊共用：分流自定义节点与引用节点 → 发送 → 映射 message_id）。 */
async function sendForward(
    messages: unknown[],
    target: Peer,
    deps: ForwardMsgDeps,
): Promise<{ message_id: number }> {
    const plan = parseForwardPlan(messages, deps.messageUnique);
    if (plan.kind === "custom") {
        return await sendCustomForward(plan.nodes, target, deps);
    }
    const [firstSource] = plan.sources;
    if (firstSource === undefined) {
        throw kernelError(
            "合并转发需要至少一条可解析的源消息（node.id 或 node.content）",
            "INVALID_PARAM",
        );
    }
    const { msgId } = await deps.msgApi.sendForwardMessage(
        target,
        firstSource.peer,
        plan.sources.map((s) => s.msgId),
    );
    return { message_id: deps.messageUnique.alloc(msgId, target) };
}

/** 单条转发共用实现：message_id 反查源消息 + 目标 Peer 解析 → forwardSingleMessage。 */
async function forwardSingleMsg(
    payload: ForwardSingleMsgPayload,
    deps: ForwardMsgDeps,
): Promise<null> {
    const { msgId, peer: sourcePeer } = resolveMsgIdAndPeer(payload.message_id, deps.messageUnique);
    const dstPeer = await resolveTargetPeer(payload, deps, "单条转发需要 group_id 或 user_id");
    await deps.msgApi.forwardSingleMessage(sourcePeer, [msgId], dstPeer);
    return null;
}

/** 消息转发域动作工厂（合并转发 ×2 / get_forward_msg / 单条转发 ×2）。 */
export function createForwardActions(api: OneBotApi): Ob11Action[] {
    return [
        defineOb11Action({
            name: "send_group_forward_msg",
            schema: sendGroupForwardMsgSchema,
            handle: async (payload) => {
                const target: Peer = {
                    chatType: ChatType.GROUP,
                    peerUid: String(payload.group_id),
                };
                return await sendForward(payload.messages, target, api);
            },
        }),
        defineOb11Action({
            name: "send_private_forward_msg",
            schema: sendPrivateForwardMsgSchema,
            handle: async (payload) => {
                const uid = await resolveUid(String(payload.user_id), api.uinToUid);
                const target: Peer = { chatType: ChatType.C2C, peerUid: uid };
                return await sendForward(payload.messages, target, api);
            },
        }),
        defineOb11Action({
            name: "get_forward_msg",
            schema: getForwardMsgSchema,
            handle: async (payload) => {
                const id = payload.message_id ?? payload.id;
                if (id === undefined) {
                    throw kernelError("get_forward_msg 需要 message_id 或 id", "INVALID_PARAM");
                }
                const byResId = api.messageUnique.resolveForward(String(id));
                const { msgId, peer } = byResId ?? resolveMsgIdAndPeer(id, api.messageUnique);
                const msgs = await api.msgApi.fetchForwardMessage(peer, msgId);
                return {
                    messages: msgs.map((msg) => toOb11MessageInfo(msg, api.messageUnique)),
                };
            },
        }),
        defineOb11Action({
            name: "forward_group_single_msg",
            schema: forwardSingleMsgSchema,
            handle: (payload) => forwardSingleMsg(payload, api),
        }),
        defineOb11Action({
            name: "forward_friend_single_msg",
            schema: forwardSingleMsgSchema,
            handle: (payload) => forwardSingleMsg(payload, api),
        }),
    ];
}
