/**
 * SSE 原语测试（协议无关传输原语，Milky /event 前置）
 *
 * 锁定：帧格式（event: 行 + data: 行 + 空行）、事件名缺省、
 * 断开清理（cancel → 退订）、close 后 send 静默。
 */
import { describe, expect, it, vi } from "vitest";
import { createSseResponse, type SseClient } from "../src/sse.js";
import { take } from "./test-support.js";

/** 读流全部文本（读到流关闭为止）。 */
async function readAll(res: Response): Promise<string> {
    const reader = res.body?.getReader();
    if (reader === undefined) {
        throw new Error("无 body");
    }
    const decoder = new TextDecoder();
    let out = "";
    for (;;) {
        const { done, value } = await reader.read();
        if (done) {
            return out;
        }
        out += decoder.decode(value);
    }
}

/** 拿到 reader（首个 chunk 读取 + 不关闭，供断开清理用例控制 cancel 时机）。 */
async function openReader(res: Response): Promise<ReadableStreamDefaultReader<Uint8Array>> {
    const reader = res.body?.getReader();
    if (reader === undefined) {
        throw new Error("无 body");
    }
    await reader.read();
    return reader;
}

describe("createSseResponse", () => {
    it("响应头为 text/event-stream，send 帧含 event 行 + data 行 + 空行", async () => {
        const res = createSseResponse((client) => {
            client.send(JSON.stringify({ a: 1 }), "milky_event");
            client.close();
        });
        expect(res.headers.get("Content-Type")).toContain("text/event-stream");
        const text = await readAll(res);
        expect(text).toBe('event: milky_event\ndata: {"a":1}\n\n');
    });

    it("缺省事件名（不带 event: 行）+ 多次推送连续帧", async () => {
        const res = createSseResponse((client) => {
            client.send("one");
            client.send("two");
            client.close();
        });
        const text = await readAll(res);
        expect(text).toBe("data: one\n\ndata: two\n\n");
    });

    it("正文中的 CRLF、CR 和 LF 都作为 data 行，拒绝含换行的事件名", async () => {
        const res = createSseResponse((client) => {
            client.send("丢弃", "bad\nevent");
            client.send("丢弃", "bad\revent");
            client.send("first\r\nevent: user\r\nid: sample\r\n\rlast\n", "normal");
            client.close();
            return undefined;
        });

        expect(await readAll(res)).toBe(
            "event: normal\ndata: first\ndata: event: user\ndata: id: sample\ndata: \ndata: last\ndata: \n\n",
        );
    });

    it("未消费的 UTF-8 帧填满缓冲后关闭流并移除订阅", async () => {
        const subscriptions = new Set<SseClient>();
        let unsubscribed = 0;
        const res = createSseResponse((client) => {
            subscriptions.add(client);
            return () => {
                subscriptions.delete(client);
                unsubscribed += 1;
            };
        });
        const client = take(subscriptions.values().next().value, "缺少 SSE 订阅");
        const data = "汉".repeat(200_000);
        client.send(data);
        expect(subscriptions.size).toBe(1);
        client.send(data);
        expect(subscriptions.size).toBe(0);

        client.close();
        client.send("closed");
        expect(await readAll(res)).toBe(`data: ${data}\n\n`);
        expect(unsubscribed).toBe(1);
    });

    it("消费端读走帧后释放字节预算", async () => {
        let held: SseClient | undefined;
        const res = createSseResponse((client) => {
            held = client;
            return undefined;
        });
        const client = take(held, "缺少 SSE 客户端");
        const reader = take(res.body?.getReader(), "缺少 SSE reader");
        const data = "x".repeat(700_000);
        for (let count = 0; count < 2; count += 1) {
            client.send(data);
            const { value, done } = await reader.read();
            expect(done).toBe(false);
            expect(value?.byteLength).toBe(700_008);
        }
        client.close();
        await expect(reader.read()).resolves.toMatchObject({ done: true });
    });

    it("同步关闭后仍执行接入回调迟交的退订函数，取消时不会重复执行", async () => {
        let calls = 0;
        const res = createSseResponse((client) => {
            client.send("queued");
            client.close();
            return () => {
                calls += 1;
                client.close();
            };
        });
        expect(calls).toBe(1);
        await res.body?.cancel();
        expect(calls).toBe(1);
    });

    it("Web Streams 写入异常结束流并退订一次", async () => {
        const enqueueError = new TypeError("stream enqueue failed");
        const enqueue = vi.spyOn(ReadableStreamDefaultController.prototype, "enqueue");
        let held: SseClient | undefined;
        let calls = 0;
        try {
            const res = createSseResponse((client) => {
                held = client;
                return () => {
                    calls += 1;
                };
            });
            const client = take(held, "缺少 SSE 客户端");
            enqueue.mockImplementationOnce(() => {
                throw enqueueError;
            });
            client.send("failed");
            client.close();
            client.send("closed");

            await expect(res.text()).rejects.toBe(enqueueError);
            expect(calls).toBe(1);
        } finally {
            enqueue.mockRestore();
        }
    });

    it("handler 返回退订函数：断开（cancel）时调用", async () => {
        const off = vi.fn();
        const res = createSseResponse((client) => {
            client.send("x");
            return off;
        });
        const reader = await openReader(res);
        expect(off).not.toHaveBeenCalled();
        await reader.cancel();
        await new Promise((r) => setTimeout(r, 0));
        expect(off).toHaveBeenCalledTimes(1);
    });

    it("close 后 send 静默（不抛错）", async () => {
        const res = createSseResponse((client) => {
            client.send("before");
            client.close();
            client.send("after");
        });
        const text = await readAll(res);
        expect(text).toBe("data: before\n\n");
    });

    it("reader 取消后忽略后续推送并只退订一次", async () => {
        const off = vi.fn();
        let held: SseClient | undefined;
        const res = createSseResponse((client) => {
            held = client;
            return off;
        });
        // handler 未推送：直接 cancel（无首块可读，不能走 openReader）
        await res.body?.getReader()?.cancel();
        await new Promise((r) => setTimeout(r, 0));
        // cancel 已置位：此 send 走早退分支，退订只触发一次
        held?.send("after-cancel");
        expect(off).toHaveBeenCalledTimes(1);
    });

    it("直接对流体 cancel（不经 reader）→ 退订等价触发，send 早退不重复", async () => {
        const off = vi.fn();
        let held: SseClient | undefined;
        const res = createSseResponse((client) => {
            held = client;
            return off;
        });
        await res.body?.cancel();
        await new Promise((r) => setTimeout(r, 0));
        held?.send("x"); // 已置位：早退，不重复退订
        expect(off).toHaveBeenCalledTimes(1);
    });

    it("cancel 后 close 静默（不重复触发退订）", async () => {
        const off = vi.fn();
        let held: SseClient | undefined;
        const res = createSseResponse((client) => {
            held = client;
            return off;
        });
        await res.body?.getReader()?.cancel();
        await new Promise((r) => setTimeout(r, 0));
        held?.close();
        expect(off).toHaveBeenCalledTimes(1);
    });
});
