import { execa } from "execa";
import { expect, it, vi } from "vitest";
import { MediaSemaphore } from "../src/media-semaphore.js";
import { mediaProcessOptions } from "../src/process.js";
import { MediaError } from "../src/types.js";

it("等待队列取消立即腾出容量，运行失败后按入队顺序交接", async () => {
    const semaphore = new MediaSemaphore(1, 2);
    const gate = Promise.withResolvers<void>();
    const order: string[] = [];
    const start = (name: string): Promise<string> => {
        order.push(name);
        return Promise.resolve(name);
    };
    const active = semaphore.run(undefined, async () => {
        order.push("active");
        await gate.promise;
        throw new MediaError("处理失败");
    });
    const failure = expect(active).rejects.toThrow("处理失败");
    const controller = new AbortController();
    const cancelled = semaphore.run(controller.signal, () => start("cancelled"));
    const first = semaphore.run(undefined, () => start("first"));

    try {
        await expect(semaphore.run(undefined, () => start("overflow"))).rejects.toThrow(
            "等待队列已满",
        );
        const reason = new Error("调用方取消");
        controller.abort(reason);
        await expect(cancelled).rejects.toMatchObject({ name: "MediaError", cause: reason });
        const next = semaphore.run(undefined, () => start("next"));
        expect(order).toEqual(["active"]);
        gate.resolve();
        await expect(Promise.all([first, next])).resolves.toEqual(["first", "next"]);
        expect(order).toEqual(["active", "first", "next"]);
    } finally {
        gate.resolve();
        await failure;
    }
});

it("实际子进程只继承白名单环境变量", async () => {
    vi.stubEnv("NAPUKETTO_CONFIG_JSON", "synthetic-secret");
    vi.stubEnv("NODE_OPTIONS", "--no-warnings");
    vi.stubEnv("LC_ALL", "C");
    try {
        const result = await execa(
            process.execPath,
            [
                "-e",
                `console.log([
                    process.env.LC_ALL,
                    Boolean(process.env.PATH),
                    Object.keys(process.env).some((key) =>
                        ['NAPUKETTO_CONFIG_JSON', 'NODE_OPTIONS'].includes(key.toUpperCase())),
                ].join(','))`,
            ],
            mediaProcessOptions(5_000),
        );
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe("C,true,false");
    } finally {
        vi.unstubAllEnvs();
    }
});
