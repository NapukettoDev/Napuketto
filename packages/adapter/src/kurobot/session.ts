/**
 * kurobot 会话共享状态：出站绑定集（hello_ack 快照 + bindings_updated 全量替换；
 * 空集 = 全部不发）、pending 命令/查询表（含 command_result 流式分段缓冲）、
 * 最近 status/players 快照与接收行绑定过滤 holder 同步。生命周期由 adapter 协调。
 */

import type { KurobotConnectionOptions } from "./connection.js";
import type { QueryBody, StatusBody, WsCommandResultBody } from "./schema.js";
import type { ReceiveLogFilterHolder } from "./types.js";

const PENDING_TTL_MS = 60_000;
const MAX_PENDING = 256;

interface PendingRequest<T> {
    value: T;
    expiresAt: number;
}

class PendingRequests<T> {
    private readonly entries = new Map<string, PendingRequest<T>>();

    add(id: string, value: T): void {
        const now = performance.now();
        for (const [oldest, entry] of this.entries) {
            if (entry.expiresAt > now && this.entries.size < MAX_PENDING) break;
            this.entries.delete(oldest);
        }
        this.entries.set(id, { value, expiresAt: now + PENDING_TTL_MS });
    }

    peek(id: string): T | undefined {
        const entry = this.entries.get(id);
        if (entry === undefined) {
            return undefined;
        }
        if (entry.expiresAt <= performance.now()) {
            this.entries.delete(id);
            return undefined;
        }
        return entry.value;
    }

    touch(id: string): void {
        const entry = this.entries.get(id);
        if (entry !== undefined) {
            entry.expiresAt = performance.now() + PENDING_TTL_MS;
        }
    }

    delete(id: string): void {
        this.entries.delete(id);
    }

    take(id: string): T | undefined {
        const value = this.peek(id);
        this.entries.delete(id);
        return value;
    }

    clear(): void {
        this.entries.clear();
    }
}

interface PendingCommandState {
    channel: string;
    chunks: Map<number, string[]>;
}

/** command_result 关联与分段汇聚结果。 */
export type CommandResultResolution =
    | { status: "missing" }
    | { status: "buffering" }
    | { status: "ready"; channel: string; body: WsCommandResultBody };

export type KurobotQueryKind = QueryBody["kind"];

/** 会话状态装配参数（adapter 注入）。 */
export interface KurobotSessionDeps {
    /** 接收行绑定过滤 holder（绑定集变更后同步；停止/终止时清空）。 */
    receiveFilter?: ReceiveLogFilterHolder | undefined;
    logger?: KurobotConnectionOptions["logger"] | undefined;
}

/** kurobot 会话共享状态（绑定集 / pending 表 / status 与 players 快照 / 接收过滤）。 */
export class KurobotSession {
    private readonly receiveFilter: ReceiveLogFilterHolder | undefined;
    private readonly log: KurobotConnectionOptions["logger"];
    /** 出站绑定集（空集 = 全部不发，对齐服务端空绑定丢弃语义）。 */
    private bindings = new Set<string>();
    /** command 请求 UUID → 回发群号与分段输出缓冲（command_result 帧无 channel，靠 id 关联）。 */
    private readonly pendingCommands = new PendingRequests<PendingCommandState>();
    /** query 请求 UUID → 查询类别。 */
    private readonly pendingQueries = new PendingRequests<KurobotQueryKind>();
    /** 最近一帧 status 快照（仅缓存不发群，防刷屏）。 */
    lastStatus: StatusBody | null = null;
    /** 最近一次获取的在线玩家名列表（来自 status.players 或 query players）。 */
    lastPlayers: string[] | null = null;

    constructor(deps: KurobotSessionDeps) {
        this.receiveFilter = deps.receiveFilter;
        this.log = deps.logger;
    }

    /** 启动期重置：清绑定集、pending 表与缓存快照。 */
    resetForStart(): void {
        this.bindings = new Set();
        this.clearPending();
        this.lastStatus = null;
        this.lastPlayers = null;
    }

    /** 清 pending 表（重连握手 / 停止 / 终止时；跨连接的 UUID 不复用）。 */
    clearPending(): void {
        this.pendingCommands.clear();
        this.pendingQueries.clear();
    }

    /** 清接收过滤（null = 不过滤；停止 / 连接终止时）。 */
    clearReceiveFilter(): void {
        if (this.receiveFilter !== undefined) {
            this.receiveFilter.current = null;
        }
    }

    /** 绑定集整体替换（hello_ack / bindings_updated / query_result）+ 同步接收过滤。 */
    applyBindings(bindings: readonly string[]): void {
        this.bindings = new Set(bindings);
        this.syncReceiveFilter();
    }

    /** 当前已绑定频道快照。 */
    getBindings(): readonly string[] {
        return [...this.bindings];
    }

    /** 出站绑定判定：空集 = 全部不发；非绑定群不发。 */
    isBound(channel: string): boolean {
        return this.bindings.size > 0 && this.bindings.has(channel);
    }

    trackCommand(id: string, channel: string): void {
        this.pendingCommands.add(id, { channel, chunks: new Map() });
    }

    trackQuery(id: string, kind: KurobotQueryKind): void {
        this.pendingQueries.add(id, kind);
    }

    /** command_result 关联：取回发群号并出表（无对应请求 → undefined）。 */
    takeCommand(id: string): string | undefined {
        return this.pendingCommands.take(id)?.channel;
    }

    /**
     * 消费 command_result 帧（支持短输出单帧与长输出流式分段回传）：
     * 分段帧按 chunkIndex 缓冲并续期，收到 isFinal=true 时按序拼合并出表；
     * 错误帧或无 chunkIndex 的单帧立即出表返回。
     */
    consumeCommandResult(id: string, body: WsCommandResultBody): CommandResultResolution {
        const entry = this.pendingCommands.peek(id);
        if (entry === undefined) {
            return { status: "missing" };
        }
        if (!body.ok || body.chunkIndex === undefined) {
            this.pendingCommands.delete(id);
            return { status: "ready", channel: entry.channel, body };
        }
        this.pendingCommands.touch(id);
        entry.chunks.set(body.chunkIndex, body.output ?? []);
        if (body.isFinal !== true) {
            return { status: "buffering" };
        }
        this.pendingCommands.delete(id);
        const merged = [...entry.chunks.entries()]
            .sort(([a], [b]) => a - b)
            .flatMap(([, lines]) => lines);
        const mergedBody: WsCommandResultBody =
            merged.length > 0 ? { ok: true, output: merged } : { ok: true };
        return { status: "ready", channel: entry.channel, body: mergedBody };
    }

    /** query_result 处理：bindings 刷新绑定集；players 缓存玩家列表；status 记录。 */
    applyQueryResult(
        id: string,
        body: { ok: true; data?: unknown } | { ok: false; error: string },
    ): void {
        const kind = this.pendingQueries.take(id);
        if (kind === undefined) {
            this.log?.warn({ id }, "kurobot: query_result 无对应请求，丢弃");
            return;
        }
        if (!body.ok) {
            this.log?.warn({ kind, error: body.error }, "kurobot: 查询失败");
            return;
        }
        if (kind === "bindings" && isStringArray(body.data)) {
            this.applyBindings(body.data);
            return;
        }
        if (kind === "players" && isStringArray(body.data)) {
            this.lastPlayers = [...body.data];
            this.log?.debug({ count: this.lastPlayers.length }, "kurobot: players 已缓存");
            return;
        }
        this.log?.debug({ kind, data: body.data }, "kurobot: 查询结果已记录");
    }

    /** status 帧入账（仅缓存不发群，防刷屏；携带 players 时同步刷新 lastPlayers）。 */
    applyStatus(body: StatusBody): void {
        this.lastStatus = body;
        if (body.players !== undefined) {
            this.lastPlayers = [...body.players];
        }
        this.log?.debug({ status: body }, "kurobot: status 已缓存");
    }

    /** 同步接收行过滤判定到 holder（绑定集变更后调用；私聊恒放行）。 */
    private syncReceiveFilter(): void {
        if (this.receiveFilter === undefined) {
            return;
        }
        this.receiveFilter.current = (peerUin, isGroup) => !isGroup || this.bindings.has(peerUin);
    }
}

/** string[] 防御性收窄（query_result bindings / players data）。 */
function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item) => typeof item === "string");
}
