/**
 * kurobridge-ws 1.0.0 协议 schema（本地独立定义，上游协议已冻结）。
 *
 * 仅暴露 WS 对端可见的元信息、帧工具与消息 schema。
 */
import { z } from "zod";

const TYPE_PATTERN = /^[a-z][a-z0-9_]*$/;
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const PLAYER_UUID_PATTERN = /^[\x21-\x7E]{1,64}$/;
const PROTOCOL_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;

/** 协议名。 */
export const PROTOCOL_NAME = "kurobridge-ws";

/** 协议语义化版本（1.0.0 冻结）。 */
export const PROTOCOL_VERSION = "1.0.0";

/** WS 子协议（握手期 Sec-WebSocket-Protocol）。 */
export const WS_SUBPROTOCOL = "kurobridge-ws.v1";

/** 已知握手能力标识表。 */
export const KNOWN_CAPABILITIES = {
    /** 支持 command_result 长输出按同 id 分段流式回传。 */
    COMMAND_STREAMING: "command_streaming",
} as const;

/** 标准错误码（1.0.0 结构化错误体可选 code 字段）。 */
export const ERROR_CODES = {
    PROTOCOL_VERSION_MISMATCH: "PROTOCOL_VERSION_MISMATCH",
    AUTH_FAILED: "AUTH_FAILED",
    UNKNOWN_FRAME_TYPE: "UNKNOWN_FRAME_TYPE",
    INVALID_PARAMS: "INVALID_PARAMS",
    FORBIDDEN: "FORBIDDEN",
    TIMEOUT: "TIMEOUT",
    UNAVAILABLE: "UNAVAILABLE",
    INTERNAL_ERROR: "INTERNAL_ERROR",
} as const;

function parseMajor(version: string): number | null {
    const match = VERSION_PATTERN.exec(version);
    if (match === null || match[1] === undefined) {
        return null;
    }
    const major = Number.parseInt(match[1], 10);
    return Number.isNaN(major) ? null : major;
}

/** 协议版本兼容判定：主版本号相同即兼容。 */
export function isProtocolVersionCompatible(peerVersion: string, serverVersion: string): boolean {
    const peer = parseMajor(peerVersion);
    const server = parseMajor(serverVersion);
    return peer !== null && server !== null && peer === server;
}

/** 线格式帧头 schema。 */
export const frameHeaderSchema = z.object({
    type: z.string().regex(TYPE_PATTERN),
    id: z.uuid().optional(),
});

export type FrameHeader = z.infer<typeof frameHeaderSchema>;

/** 通用线格式帧（两段式解析第一段：取 type/id，body 留待第二段）。 */
export const wireFrameSchema = z.object({
    header: frameHeaderSchema,
    body: z.unknown(),
});

export type WireFrame = z.infer<typeof wireFrameSchema>;

/** 事件帧（单向通知，携带 id 即校验失败）。 */
export function eventFrameSchema<TType extends string, TBody extends z.ZodType>(
    type: TType,
    body: TBody,
) {
    return z
        .object({
            header: z.strictObject({ type: z.literal(type) }),
            body,
        })
        .transform((frame): { type: TType; body: z.infer<TBody> } => {
            const wire = frame as { header: { type: TType }; body: z.infer<TBody> };
            return {
                type: wire.header.type,
                body: wire.body,
            };
        });
}

/** 请求/响应帧（id 必填 UUID）。 */
export function requestFrameSchema<TType extends string, TBody extends z.ZodType>(
    type: TType,
    body: TBody,
) {
    return z
        .object({
            header: frameHeaderSchema.extend({
                type: z.literal(type),
                id: z.uuid(),
            }),
            body,
        })
        .transform((frame): { type: TType; id: string; body: z.infer<TBody> } => {
            const wire = frame as { header: { type: TType; id: string }; body: z.infer<TBody> };
            return {
                type: wire.header.type,
                id: wire.header.id,
                body: wire.body,
            };
        });
}

/** 出帧：扁平消息 → 线格式 JSON 文本。 */
export function encodeFrame(message: {
    type: string;
    body: unknown;
    id?: string | undefined;
}): string {
    const header: { type: string; id?: string } = { type: message.type };
    if (message.id !== undefined) {
        header.id = message.id;
    }
    return JSON.stringify({ header, body: message.body });
}

/** 结构化错误码（UPPER_SNAKE_CASE）。 */
export const errorCodeSchema = z.string().regex(ERROR_CODE_PATTERN);

/** 通用错误结果体（ok:false + 非空 error + 可选结构化 code）。 */
export const errorBodySchema = z.object({
    ok: z.literal(false),
    error: z.string().min(1),
    code: errorCodeSchema.optional(),
});

export type HelloAckErrorBody = z.infer<typeof errorBodySchema>;

/** 毫秒时间戳（非负整数）。 */
export const timestampSchema = z.number().int().nonnegative();

/** 玩家唯一标识（1..64 位可打印非空白 ASCII）。 */
export const playerUuidSchema = z.string().regex(PLAYER_UUID_PATTERN);

/** 服务器状态快照（WS status 与 query_result(kind="status") 共用）。 */
export const statusSnapshotSchema = z.object({
    tps: z.number().nonnegative(),
    onlinePlayers: z.number().int().nonnegative(),
    uptimeSeconds: z.number().int().nonnegative(),
    players: z.array(z.string().min(1)).optional(),
});

/** 请求-响应的通用结果体。 */
export const resultBodySchema = z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true) }),
    errorBodySchema,
]);

export type ResultBody = z.infer<typeof resultBodySchema>;

/** 命令执行结果体（单帧版本）。 */
export const commandResultBodySchema = z.discriminatedUnion("ok", [
    z.object({
        ok: z.literal(true),
        output: z.array(z.string()).optional(),
    }),
    errorBodySchema,
]);

export type CommandResultBody = z.infer<typeof commandResultBodySchema>;

/** 单个握手能力标识。 */
export const capabilitySchema = z.string().regex(/^[a-z][a-z0-9_]*$/);

/** 握手能力列表（上限 64 项）。 */
export const capabilitiesSchema = z.array(capabilitySchema).max(64);

const eventEnvelopeFields = {
    serverId: z.string().min(1).optional(),
    serverName: z.string().min(1).optional(),
    timestamp: timestampSchema.optional(),
};

const playerIdentityFields = {
    playerName: z.string().min(1),
    playerUuid: playerUuidSchema.optional(),
};

const helloBodySchema = z.object({
    peerId: z.string().min(1),
    platform: z.string().min(1),
    version: z.string().min(1),
    protocolVersion: z.string().regex(PROTOCOL_VERSION_PATTERN),
    token: z.string().min(1).optional(),
    client: z.string().min(1).optional(),
    capabilities: capabilitiesSchema.optional(),
});

export type HelloBody = z.infer<typeof helloBodySchema>;

/** 对端注册（Peer → Server）。 */
export const helloFrame = requestFrameSchema("hello", helloBodySchema);
export type HelloFrame = z.infer<typeof helloFrame>;

const pingBodySchema = z.object({ timestamp: timestampSchema });
export type PingBody = z.infer<typeof pingBodySchema>;

/** 心跳请求（Peer → Server）。 */
export const pingFrame = requestFrameSchema("ping", pingBodySchema);
export type PingFrame = z.infer<typeof pingFrame>;

const platformChatBodySchema = z.object({
    channel: z.string().min(1),
    sender: z.string().min(1),
    content: z.string().min(1),
});

export type PlatformChatBody = z.infer<typeof platformChatBodySchema>;

/** 平台 → 游戏聊天（Peer → Server）。 */
export const platformChatFrame = eventFrameSchema("chat", platformChatBodySchema);
export type PlatformChatFrame = z.infer<typeof platformChatFrame>;

const commandSourceSchema = z.object({
    channel: z.string().min(1),
    userId: z.string().min(1),
});

export type CommandSource = z.infer<typeof commandSourceSchema>;

const commandBodySchema = z.object({
    command: z.string().min(1),
    source: commandSourceSchema,
});

export type CommandBody = z.infer<typeof commandBodySchema>;

/** 群指令 → 执行游戏命令（Peer → Server）。 */
export const commandFrame = requestFrameSchema("command", commandBodySchema);
export type CommandFrame = z.infer<typeof commandFrame>;

const queryKindSchema = z.enum(["status", "bindings", "players"]);
const queryBodySchema = z.object({ kind: queryKindSchema });
export type QueryBody = z.infer<typeof queryBodySchema>;

/** 状态/绑定/玩家查询（Peer → Server）。 */
export const queryFrame = requestFrameSchema("query", queryBodySchema);
export type QueryFrame = z.infer<typeof queryFrame>;

const helloAckOkBodySchema = z.object({
    ok: z.literal(true),
    serverId: z.string().min(1),
    version: z.string().min(1),
    protocolVersion: z.string().regex(PROTOCOL_VERSION_PATTERN),
    channelBindings: z.array(z.string().min(1)),
    capabilities: capabilitiesSchema.optional(),
});

export type HelloAckOkBody = z.infer<typeof helloAckOkBodySchema>;

const helloAckBodySchema = z.discriminatedUnion("ok", [helloAckOkBodySchema, errorBodySchema]);
export type HelloAckBody = z.infer<typeof helloAckBodySchema>;

/** 握手结果（Server → Peer）。 */
export const helloAckFrame = requestFrameSchema("hello_ack", helloAckBodySchema);
export type HelloAckFrame = z.infer<typeof helloAckFrame>;

const pongBodySchema = z.object({ timestamp: timestampSchema });
export type PongBody = z.infer<typeof pongBodySchema>;

/** 心跳响应（Server → Peer）。 */
export const pongFrame = requestFrameSchema("pong", pongBodySchema);
export type PongFrame = z.infer<typeof pongFrame>;

const gameChatBodySchema = z.object({
    channel: z.string().min(1),
    ...playerIdentityFields,
    content: z.string().min(1),
    ...eventEnvelopeFields,
});

export type GameChatBody = z.infer<typeof gameChatBodySchema>;

/** 游戏 → 平台聊天（Server → Peer）。 */
export const gameChatFrame = eventFrameSchema("chat", gameChatBodySchema);
export type GameChatFrame = z.infer<typeof gameChatFrame>;

const joinLeaveBodySchema = z.object({
    channel: z.string().min(1),
    ...playerIdentityFields,
    ...eventEnvelopeFields,
});

export type JoinBody = z.infer<typeof joinLeaveBodySchema>;
export type LeaveBody = z.infer<typeof joinLeaveBodySchema>;

/** 玩家进服（Server → Peer）。 */
export const joinFrame = eventFrameSchema("join", joinLeaveBodySchema);
export type JoinFrame = z.infer<typeof joinFrame>;

/** 玩家退服（Server → Peer）。 */
export const leaveFrame = eventFrameSchema("leave", joinLeaveBodySchema);
export type LeaveFrame = z.infer<typeof leaveFrame>;

const statusBodySchema = statusSnapshotSchema.extend(eventEnvelopeFields);
export type StatusBody = z.infer<typeof statusBodySchema>;

/** 服务器状态（Server → Peer）。 */
export const statusFrame = eventFrameSchema("status", statusBodySchema);
export type StatusFrame = z.infer<typeof statusFrame>;

const bindingsUpdatedBodySchema = z.object({
    channelBindings: z.array(z.string().min(1)),
    ...eventEnvelopeFields,
});

export type BindingsUpdatedBody = z.infer<typeof bindingsUpdatedBodySchema>;

/** 绑定表变更推送（Server → Peer）。 */
export const bindingsUpdatedFrame = eventFrameSchema("bindings_updated", bindingsUpdatedBodySchema);
export type BindingsUpdatedFrame = z.infer<typeof bindingsUpdatedFrame>;

const commandResultOkBodySchema = z
    .object({
        ok: z.literal(true),
        output: z.array(z.string()).optional(),
        chunkIndex: z.number().int().nonnegative().optional(),
        totalChunks: z.number().int().positive().optional(),
        isFinal: z.boolean().optional(),
    })
    .superRefine((body, ctx) => {
        const hasChunkIndex = body.chunkIndex !== undefined;
        const hasIsFinal = body.isFinal !== undefined;
        const hasTotalChunks = body.totalChunks !== undefined;
        if (!hasChunkIndex && !hasIsFinal && !hasTotalChunks) {
            return;
        }
        if (!hasChunkIndex) {
            ctx.addIssue({
                code: "custom",
                path: ["chunkIndex"],
                message: "分段 command_result 必须提供 chunkIndex",
            });
        }
        if (!hasIsFinal) {
            ctx.addIssue({
                code: "custom",
                path: ["isFinal"],
                message: "分段 command_result 必须提供 isFinal",
            });
        }
        if (body.chunkIndex !== undefined && body.totalChunks !== undefined) {
            if (body.chunkIndex >= body.totalChunks) {
                ctx.addIssue({
                    code: "custom",
                    path: ["chunkIndex"],
                    message: "chunkIndex 必须小于 totalChunks",
                });
            } else if (
                body.isFinal !== undefined &&
                body.isFinal !== (body.chunkIndex === body.totalChunks - 1)
            ) {
                ctx.addIssue({
                    code: "custom",
                    path: ["isFinal"],
                    message: "isFinal 必须与 chunkIndex === totalChunks - 1 一致",
                });
            }
        }
    });

/** WS 侧命令执行结果体（支持短输出单帧与长输出按同 id 流式分段回传）。 */
export const wsCommandResultBodySchema = z.discriminatedUnion("ok", [
    commandResultOkBodySchema,
    errorBodySchema,
]);

export type WsCommandResultBody = z.infer<typeof wsCommandResultBodySchema>;

/** 群指令的执行结果（Server → Peer）。 */
export const commandResultFrame = requestFrameSchema("command_result", wsCommandResultBodySchema);
export type CommandResultFrame = z.infer<typeof commandResultFrame>;

const queryResultOkBodySchema = z.discriminatedUnion("kind", [
    z.object({
        ok: z.literal(true),
        kind: z.literal("status"),
        data: statusSnapshotSchema,
    }),
    z.object({
        ok: z.literal(true),
        kind: z.literal("bindings"),
        data: z.array(z.string().min(1)),
    }),
    z.object({
        ok: z.literal(true),
        kind: z.literal("players"),
        data: z.array(z.string().min(1)),
    }),
]);

/** 查询结果体（1.0.0 按 ok 与 kind 双层判别联合体收敛 data 形状）。 */
export const queryResultBodySchema = z.discriminatedUnion("ok", [
    queryResultOkBodySchema,
    errorBodySchema,
]);

export type QueryResultBody = z.infer<typeof queryResultBodySchema>;

/** 查询结果（Server → Peer）。 */
export const queryResultFrame = requestFrameSchema("query_result", queryResultBodySchema);
export type QueryResultFrame = z.infer<typeof queryResultFrame>;

const deathBodySchema = z.object({
    channel: z.string().min(1),
    ...playerIdentityFields,
    message: z.string(),
    ...eventEnvelopeFields,
});

export type DeathBody = z.infer<typeof deathBodySchema>;

/** 玩家死亡（Server → Peer）。 */
export const deathFrame = eventFrameSchema("death", deathBodySchema);
export type DeathFrame = z.infer<typeof deathFrame>;

const advancementFrameTypeSchema = z.union([
    z.literal("task"),
    z.literal("goal"),
    z.literal("challenge"),
]);

export type AdvancementFrameType = z.infer<typeof advancementFrameTypeSchema>;

const advancementBodySchema = z.object({
    channel: z.string().min(1),
    ...playerIdentityFields,
    advancementKey: z.string().min(1),
    title: z.string().min(1),
    frameType: advancementFrameTypeSchema.optional(),
    ...eventEnvelopeFields,
});

export type AdvancementBody = z.infer<typeof advancementBodySchema>;

/** 玩家达成进度/成就（Server → Peer）。 */
export const advancementFrame = eventFrameSchema("advancement", advancementBodySchema);
export type AdvancementFrame = z.infer<typeof advancementFrame>;

const punishmentBodySchema = z.object({
    channel: z.string().min(1),
    ...playerIdentityFields,
    reason: z.string(),
    operator: z.string().min(1).optional(),
    ...eventEnvelopeFields,
});

export type KickBody = z.infer<typeof punishmentBodySchema>;
export type BanBody = z.infer<typeof punishmentBodySchema>;

/** 玩家被踢出（Server → Peer）。 */
export const kickFrame = eventFrameSchema("kick", punishmentBodySchema);
export type KickFrame = z.infer<typeof kickFrame>;

/** 玩家被封禁（Server → Peer）。 */
export const banFrame = eventFrameSchema("ban", punishmentBodySchema);
export type BanFrame = z.infer<typeof banFrame>;

const broadcastLevelSchema = z.union([z.literal("info"), z.literal("warn"), z.literal("error")]);
export type BroadcastLevel = z.infer<typeof broadcastLevelSchema>;

const systemBroadcastBodySchema = z.object({
    channel: z.string().min(1),
    content: z.string().min(1),
    source: z.string().min(1).optional(),
    level: broadcastLevelSchema.optional(),
    ...eventEnvelopeFields,
});

export type SystemBroadcastBody = z.infer<typeof systemBroadcastBodySchema>;

/** 系统/插件受控广播（Server → Peer）。 */
export const broadcastFrame = eventFrameSchema("broadcast", systemBroadcastBodySchema);
export type BroadcastFrame = z.infer<typeof broadcastFrame>;

const serverSwitchBodySchema = z.object({
    channel: z.string().min(1),
    ...playerIdentityFields,
    fromServer: z.string().min(1),
    toServer: z.string().min(1),
    ...eventEnvelopeFields,
});

export type ServerSwitchBody = z.infer<typeof serverSwitchBodySchema>;

/** 代理端玩家跨服切换（Server → Peer）。 */
export const serverSwitchFrame = eventFrameSchema("server_switch", serverSwitchBodySchema);
export type ServerSwitchFrame = z.infer<typeof serverSwitchFrame>;

const serverLifecycleBodySchema = z.object(eventEnvelopeFields);
export type ServerStartBody = z.infer<typeof serverLifecycleBodySchema>;
export type ServerStopBody = z.infer<typeof serverLifecycleBodySchema>;

/** 服务器启动就绪（Server → Peer）。 */
export const serverStartFrame = eventFrameSchema("server_start", serverLifecycleBodySchema);
export type ServerStartFrame = z.infer<typeof serverStartFrame>;

/** 服务器即将关闭（Server → Peer）。 */
export const serverStopFrame = eventFrameSchema("server_stop", serverLifecycleBodySchema);
export type ServerStopFrame = z.infer<typeof serverStopFrame>;

/** 服务端 → 对端已知帧 type 清单（收帧分发用；不在表内走未知帧容忍）。 */
export const SERVER_TO_PEER_TYPES: readonly string[] = [
    "hello_ack",
    "pong",
    "chat",
    "join",
    "leave",
    "death",
    "advancement",
    "kick",
    "ban",
    "broadcast",
    "server_switch",
    "server_start",
    "server_stop",
    "status",
    "bindings_updated",
    "command_result",
    "query_result",
];
