import { Worker } from "node:worker_threads";
import { decodeSync, encodeSync } from "silkr";
import { expect, it } from "vitest";
import { SILK_SAMPLE_RATE } from "../src/audio/silk-format.js";
import { runSilk, type SilkWorkerJob } from "../src/audio/silk-worker-client.js";
import { makePcm } from "./test-support.js";

it("实际解码 PCM 超出预算时，Worker 退出且没有发出结果", async () => {
    const sampleRate = SILK_SAMPLE_RATE;
    const silk = encodeSync(makePcm(0.04, sampleRate), { sampleRate });
    const pcm = decodeSync(silk, { sampleRate });
    const job: SilkWorkerJob = {
        mode: "decode",
        data: Uint8Array.from(silk),
        sampleRate,
        maxPcmBytes: pcm.byteLength - 2,
    };
    const worker = new Worker(new URL("../src/silk-worker.mts", import.meta.url), {
        execArgv: ["--experimental-strip-types"],
        workerData: job,
    });
    let sentResult = false;
    let failure: Error | undefined;
    worker.on("message", () => {
        sentResult = true;
    });
    worker.once("error", (error) => {
        failure = error;
    });
    const exitCode = await new Promise<number>((done) => worker.once("exit", done));

    expect(exitCode).not.toBe(0);
    expect(failure?.message).toBe("解码 PCM 超出大小限制或为空");
    expect(sentResult).toBe(false);

    const result = await runSilk({ ...job, maxPcmBytes: pcm.byteLength });
    expect(Buffer.from(result.data)).toEqual(pcm);
    expect(result.duration).toBe((pcm.byteLength * 500) / sampleRate);
});

it("真实 SILK 编码的等待队列有界，取消的任务未移交输入缓冲区", async () => {
    const sampleRate = SILK_SAMPLE_RATE;
    const data = makePcm(0.04, sampleRate);
    const job: SilkWorkerJob = { mode: "encode", data, sampleRate, bitRate: 24_000 };
    const controller = new AbortController();
    const encode = (): ReturnType<typeof runSilk> =>
        runSilk({ ...job, data: makePcm(0.04, sampleRate) });
    const accepted = [encode(), encode()];
    const cancelled = runSilk(job, controller.signal);
    const completed = Promise.all([...accepted, ...Array.from({ length: 3 }, encode)]);

    await expect(encode()).rejects.toThrow("等待队列已满");
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "MediaError", message: /取消/ });
    expect(data.byteLength).toBe(1920);
    for (const result of await completed) {
        expect(result.duration).toBe(40);
        expect(decodeSync(result.data, { sampleRate })).toHaveLength(1920);
    }
});
