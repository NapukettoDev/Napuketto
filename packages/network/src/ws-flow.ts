import { randomBytes } from "node:crypto";
import { types } from "node:util";
import type { RawData } from "ws";
import { reportFailure } from "./dispatch-error.js";
import {
    DEFAULT_MAX_PAYLOAD_BYTES,
    type DispatchReporter,
    isWsOpen,
    type Respond,
    type WsDispatchOptions,
    type WsHeartbeatOptions,
    type WsSocket,
} from "./types.js";

const DEFAULT_MAX_BUFFERED_BYTES = 32 * 1024 * 1024;
// 基础头 2 + 扩展长度 8 + 客户端掩码 4。
const MAX_FRAME_HEADER_BYTES = 14;
const MAX_HEARTBEAT_DELAY_MS = 2_147_483_647;

export function wsPayloadLimit(bytes: number | undefined): number {
    // ws 将上限转换成 int32，溢出后可能不再限长。
    return bytes !== undefined && Number.isInteger(bytes) && bytes > 0 && bytes <= 0x7fff_ffff
        ? bytes
        : DEFAULT_MAX_PAYLOAD_BYTES;
}

/** 向选定连接发送文本，超出发送预算时立即断开对应连接。 */
export function sendWsText(
    sockets: Iterable<WsSocket>,
    data: string | undefined,
    maxBufferedBytes: number = DEFAULT_MAX_BUFFERED_BYTES,
    reporter?: DispatchReporter,
): void {
    const limit =
        Number.isSafeInteger(maxBufferedBytes) && maxBufferedBytes > 0
            ? maxBufferedBytes
            : DEFAULT_MAX_BUFFERED_BYTES;
    const text = data ?? "";
    const frameBytes = Buffer.byteLength(text) + MAX_FRAME_HEADER_BYTES;
    for (const socket of sockets) {
        if (!isWsOpen(socket)) continue;
        if (socket.bufferedAmount + frameBytes > limit) {
            reportFailure(reporter, "ws_send");
            socket.terminate();
            continue;
        }
        try {
            socket.send(text, (err) => {
                if (err) reportFailure(reporter, "ws_send");
            });
        } catch (err) {
            if (!reporter) throw err;
            reportFailure(reporter, "ws_send");
        }
    }
}

/** 无法处理的请求或响应只影响该条消息。 */
export function dispatchWsRequest(
    socket: WsSocket,
    raw: RawData,
    opts: WsDispatchOptions,
    onRequest: (req: unknown, respond: Respond) => void,
): void {
    const { onDispatchError, failureResponse } = opts;
    let req: unknown;
    try {
        req = JSON.parse(raw.toString());
    } catch {
        reportFailure(onDispatchError, "ws_parse");
        return;
    }

    let answered = false;
    function write(text: string): void {
        if (!isWsOpen(socket)) {
            reportFailure(onDispatchError, "ws_send");
            return;
        }
        try {
            sendWsText([socket], text, opts.maxBufferedBytes, onDispatchError);
        } catch {
            reportFailure(onDispatchError, "ws_send");
        }
    }

    function fail(category: "ws_handler" | "ws_encode"): void {
        reportFailure(onDispatchError, category);
        if (answered || !failureResponse) return;
        answered = true;
        try {
            const text = JSON.stringify(failureResponse(req));
            if (text !== undefined) write(text);
        } catch {
            reportFailure(onDispatchError, "ws_encode");
        }
    }

    function respond(res: unknown): void {
        if (answered) return;
        let text: string | undefined;
        try {
            text = JSON.stringify(res);
        } catch {
            fail("ws_encode");
            return;
        }
        if (text === undefined) {
            fail("ws_encode");
            return;
        }
        answered = true;
        write(text);
    }

    try {
        const result: unknown = onRequest(req, respond);
        if (types.isPromise(result)) result.catch(() => fail("ws_handler"));
    } catch {
        fail("ws_handler");
    }
}

function heartbeatDelay(value: number, fallback: number): number {
    const delay = Math.floor(value);
    return Number.isNaN(delay) ? fallback : Math.min(MAX_HEARTBEAT_DELAY_MS, Math.max(1, delay));
}

/** 串行探测，每条连接最多等待一个 pong。返回幂等的停止函数。 */
export function startWsHeartbeat(socket: WsSocket, opts: WsHeartbeatOptions): () => void {
    const intervalMs = heartbeatDelay(opts.intervalMs, 1);
    const defaultPongTimeoutMs = Math.max(intervalMs, 1_000);
    const pongTimeoutMs = heartbeatDelay(
        opts.pongTimeoutMs ?? defaultPongTimeoutMs,
        defaultPongTimeoutMs,
    );
    let expectedPong: Buffer | undefined;
    let timer = setTimeout(ping, intervalMs).unref();
    socket.on("pong", onPong);
    socket.once("close", stop);

    function ping(): void {
        if (!isWsOpen(socket)) {
            stop();
            return;
        }
        expectedPong = randomBytes(8);
        timer = setTimeout(() => {
            stop();
            if (isWsOpen(socket)) socket.terminate();
        }, pongTimeoutMs).unref();
        socket.ping(expectedPong);
    }

    function onPong(pong: Buffer): void {
        if (!expectedPong?.equals(pong)) return;
        expectedPong = undefined;
        clearTimeout(timer);
        timer = setTimeout(ping, intervalMs).unref();
    }

    function stop(): void {
        clearTimeout(timer);
        socket.off("pong", onPong);
        socket.off("close", stop);
    }

    return stop;
}
