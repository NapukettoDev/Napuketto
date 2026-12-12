/**
 * 反向 WS server（被动，第三方主动连入）
 *
 * 收到消息 → `onRequest` 注入点（协议层分发）→ 响应经 `respond` 回发**同一客户端**。
 * 握手鉴权通过 `authorize` 钩子；调用方也可用 `onConnection` 登记连接以进行带内鉴权。
 */
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, STATUS_CODES } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { types } from "node:util";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import { rejectUpgrade } from "./http/ws-upgrade.js";
import { closeServerConnections } from "./server-lifecycle.js";
import {
    incomingMessageToRequestContext,
    type RequestContext,
    type Respond,
    type TransportAdapter,
    type WsServerOptions,
    type WsSocket,
} from "./types.js";
import { dispatchWsRequest, sendWsText, startWsHeartbeat, wsPayloadLimit } from "./ws-flow.js";

interface WsListener {
    http: Server;
    wss: WebSocketServer;
    sockets: Set<Socket>;
}

export class WsServer implements TransportAdapter {
    private readonly opts: WsServerOptions;
    private listener: WsListener | undefined;
    private opening: Promise<void> | undefined;
    private closing: Promise<void> | undefined;
    private readonly heartbeats = new Map<WsSocket, () => void>();

    /**
     * 请求分发注入点：协议层实现「请求 → 响应」（status 参数 WS 下忽略）。
     * 第三参为发起该请求的连接（带内鉴权协议据此登记「已认证」状态）。
     */
    onRequest?: (req: unknown, respond: Respond, socket: WsSocket) => void;
    /**
     * 连接建立钩子（authorize 通过后触发），供调用方登记连接或初始化会话状态。
     */
    onConnection?: (socket: WsSocket, req: RequestContext) => void;

    constructor(opts: WsServerOptions) {
        this.opts = opts;
    }

    /** 广播给所有已连接客户端（序列化后发送）。 */
    send<T>(payload: T): void {
        if (!this.listener || this.closing) return;
        sendWsText(
            this.listener.wss.clients,
            JSON.stringify(payload),
            this.opts.maxBufferedBytes,
            this.opts.onDispatchError,
        );
    }

    open(): Promise<void> {
        if (this.closing) return this.closing.then(() => this.open());
        if (this.opening) return this.opening;
        if (this.listener) return Promise.resolve();
        this.opening = this.start().finally(() => {
            this.opening = undefined;
        });
        return this.opening;
    }

    private async start(): Promise<void> {
        const { host, port, path } = this.opts;
        // 持有原生监听器才能在关停时回收仍未升级的 TCP。
        const http = createServer((_req, res) => {
            const body = STATUS_CODES[426] ?? "Upgrade Required";
            res.writeHead(426, { "Content-Length": body.length, "Content-Type": "text/plain" });
            res.end(body);
        });
        const wss = new WebSocketServer({
            noServer: true,
            maxPayload: wsPayloadLimit(this.opts.maxPayloadBytes),
            skipUTF8Validation: false,
            ...(path === undefined ? {} : { path }),
        });
        const sockets = new Set<Socket>();
        const listener = { http, wss, sockets };
        http.on("connection", (socket) => {
            sockets.add(socket);
            socket.once("close", () => sockets.delete(socket));
            if (this.closing) socket.destroy();
        });
        http.on("upgrade", (req, socket, head) => this.handleUpgrade(wss, req, socket, head));
        try {
            http.listen(port, host);
            await once(http, "listening");
        } catch (err) {
            await this.dispose(listener);
            throw err;
        }
        this.listener = listener;
    }

    close(): Promise<void> {
        if (this.closing) return this.closing;
        this.closing = this.stop().finally(() => {
            this.closing = undefined;
        });
        return this.closing;
    }

    private async stop(): Promise<void> {
        // 启动失败由 open() 的调用方接收，start() 回收半初始化监听器。
        if (this.opening) await this.opening.catch(() => undefined);
        const { listener } = this;
        if (!listener) return;
        await this.dispose(listener);
        this.listener = undefined;
    }

    private async dispose({ http, wss, sockets }: WsListener): Promise<void> {
        for (const stop of this.heartbeats.values()) stop();
        this.heartbeats.clear();
        http.removeAllListeners("upgrade");
        try {
            await closeServerConnections(http, sockets, wss);
        } finally {
            http.removeAllListeners();
        }
    }

    private handleUpgrade(
        wss: WebSocketServer,
        req: IncomingMessage,
        socket: Duplex,
        head: Buffer,
    ): void {
        if (this.closing) {
            rejectUpgrade(socket, 503);
            return;
        }
        if (!wss.shouldHandle(req)) {
            rejectUpgrade(socket, 400);
            return;
        }
        const ctx = incomingMessageToRequestContext(req);
        if (!this.isAuthorized(ctx)) {
            rejectUpgrade(socket, 401);
            return;
        }
        try {
            wss.handleUpgrade(req, socket, head, (client) => this.handleConnection(client, ctx));
        } catch {
            socket.destroy();
        }
    }

    private isAuthorized(ctx: RequestContext): boolean {
        const { authorize } = this.opts;
        if (authorize === undefined) return true;
        try {
            const result: unknown = authorize(ctx);
            if (types.isPromise(result)) result.catch(() => undefined);
            return result === true;
        } catch {
            return false;
        }
    }

    private handleConnection(socket: WebSocket, ctx: RequestContext): void {
        socket.on("error", () => socket.terminate());
        if (this.opts.heartbeat) {
            this.heartbeats.set(socket, startWsHeartbeat(socket, this.opts.heartbeat));
            socket.once("close", () => this.heartbeats.delete(socket));
        }
        // 握手通过（或未配置鉴权）后再交协议层登记，避免把待拒绝的连接暴露给上层。
        this.onConnection?.(socket, ctx);

        const onMessage = (raw: RawData): void => {
            if (this.closing) return;
            dispatchWsRequest(socket, raw, this.opts, (req, respond) =>
                this.onRequest?.(req, respond, socket),
            );
        };
        socket.on("message", onMessage);
        socket.once("close", () => socket.off("message", onMessage));
    }
}
