/**
 * SSE 事件流原语（协议无关，ADR-002）
 *
 * 纯 HTTP 语义（text/event-stream + data: 行 + 空行帧）：把「客户端接入 → 推送 →
 * 断开清理」抽象为 SseClient，帧格式按 SSE 规范。传输装配由 HttpServer 的
 * onRawRequest 注入点承接（与 /api 同端口共存），本模块不持有端口。
 */

/** SSE 客户端（一条已建立的事件流连接）。 */
export interface SseClient {
    /**
     * 推送一条事件。data 按行写入，event 省略时使用默认事件名。
     * 含换行的 event 会导致该帧被丢弃。
     */
    send(data: string, event?: string): void;
    /** 服务端主动关闭流（客户端收到流结束）。 */
    close(): void;
}

/**
 * SSE 接入回调：客户端连接建立时调用一次。
 * 返回可选的退订函数，在流结束时调用一次。
 */
export type SseHandler = (client: SseClient) => (() => void) | undefined;

/** SSE 响应固定头（流式、禁缓存、保活）。 */
const SSE_HEADERS: Record<string, string> = {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
};
const MAX_BUFFERED_BYTES = 1024 * 1024;

/**
 * 构造 SSE 流式 Response。
 *
 * handler 在 Response 构造时同步执行（ReadableStream start 即时回调），
 * 客户端注册因此发生在响应返回前，无竞态窗口。send/close 在流关闭后
 * 调用为静默 no-op（客户端断开竞态）。
 */
export function createSseResponse(handler: SseHandler): Response {
    const encoder = new TextEncoder();
    let closed = false;
    let unsubscribe: (() => void) | undefined;
    function cleanup(): void {
        closed = true;
        const dispose = unsubscribe;
        unsubscribe = undefined;
        dispose?.();
    }

    const stream = new ReadableStream<Uint8Array>(
        {
            start(controller) {
                function close(): void {
                    if (closed) return;
                    try {
                        controller.close();
                    } finally {
                        cleanup();
                    }
                }

                unsubscribe = handler({
                    send(data, event) {
                        if (closed || (event !== undefined && /[\r\n]/.test(event))) return;
                        const remaining = controller.desiredSize;
                        if (remaining === null) {
                            cleanup();
                            return;
                        }
                        if (data.length + (event?.length ?? 0) > remaining) {
                            close();
                            return;
                        }
                        const prefix = event !== undefined ? `event: ${event}\n` : "";
                        const lines = data.replace(/\r\n|\r|\n/g, "\ndata: ");
                        const frame = `${prefix}data: ${lines}\n\n`;
                        if (Buffer.byteLength(frame) > remaining) {
                            close();
                            return;
                        }
                        try {
                            controller.enqueue(encoder.encode(frame));
                        } catch (error) {
                            controller.error(error);
                            cleanup();
                        }
                    },
                    close,
                });
                // 接入回调可以在返回退订函数前同步关闭流。
                if (closed) cleanup();
            },
            cancel: cleanup,
        },
        new ByteLengthQueuingStrategy({ highWaterMark: MAX_BUFFERED_BYTES }),
    );
    return new Response(stream, { headers: { ...SSE_HEADERS } });
}
