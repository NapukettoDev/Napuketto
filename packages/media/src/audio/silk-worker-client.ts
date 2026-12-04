import { Worker } from "node:worker_threads";
import { MediaSemaphore } from "../media-semaphore.js";
import { MediaError } from "../types.js";
import type { SilkSampleRate } from "./silk-format.js";

const MAX_SILK_WORK_MS = 30_000;
const silkWorkers = new MediaSemaphore(2, 4);

export type SilkWorkerJob =
    | {
          mode: "encode";
          data: Uint8Array;
          sampleRate: SilkSampleRate;
          bitRate: number;
      }
    | {
          mode: "decode";
          data: Uint8Array;
          sampleRate: SilkSampleRate;
          maxPcmBytes: number;
      };

export interface SilkResult {
    data: Uint8Array;
    duration: number;
}

/** 在独立 Worker 中执行同步 silkr 编解码，以支持超时与取消强杀并等待 Worker 退出。 */
export async function runSilk(job: SilkWorkerJob, signal?: AbortSignal): Promise<SilkResult> {
    return await silkWorkers.run(signal, () => runSilkWorker(job, signal));
}

async function runSilkWorker(job: SilkWorkerJob, signal?: AbortSignal): Promise<SilkResult> {
    const source = import.meta.url.endsWith(".ts");
    const transferable =
        job.data.buffer instanceof ArrayBuffer &&
        job.data.byteOffset === 0 &&
        job.data.byteLength === job.data.buffer.byteLength
            ? [job.data.buffer]
            : [];
    try {
        const worker = new Worker(
            new URL(source ? "../silk-worker.mts" : "./silk-worker.mjs", import.meta.url),
            {
                execArgv: source ? ["--experimental-strip-types"] : [],
                workerData: job,
                transferList: transferable,
                resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 },
            },
        );
        return await new Promise<SilkResult>((done, reject) => {
            let result: SilkResult | undefined;
            let failure: unknown;
            const stop = (error: MediaError): void => {
                failure = error;
                worker.terminate().catch(reject);
            };
            const abort = (): void =>
                stop(new MediaError("媒体操作已取消", { cause: signal?.reason }));
            const timer = setTimeout(
                () => stop(new MediaError("SILK 编解码超时")),
                MAX_SILK_WORK_MS,
            );
            timer.unref?.();
            signal?.addEventListener("abort", abort, { once: true });
            worker.once("message", (message: SilkResult) => {
                result = message;
            });
            worker.once("error", (error) => {
                failure ??= error;
            });
            worker.once("exit", (code) => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", abort);
                if (failure !== undefined) reject(failure);
                else if (code !== 0 || result === undefined)
                    reject(new MediaError(`SILK Worker 退出: ${code}`));
                else done(result);
            });
            if (signal?.aborted) abort();
        });
    } catch (error) {
        if (error instanceof MediaError) throw error;
        throw new MediaError("SILK 编解码失败", { cause: error });
    }
}
