import { parentPort, workerData } from "node:worker_threads";
import { decodeSync, encodeSync, getDuration } from "silkr";
import type { SilkResult, SilkWorkerJob } from "./audio/silk-worker-client.js";

const job = workerData as SilkWorkerJob;

function execute(input: SilkWorkerJob): SilkResult {
    if (input.mode === "encode") {
        const data = encodeSync(input.data, {
            sampleRate: input.sampleRate,
            bitRate: input.bitRate,
            maxInternalSampleRate: 24000,
            complexity: 2,
            useDtx: false,
            tencentHeader: true,
        });
        return { data, duration: getDuration(data) };
    }
    const data = decodeSync(input.data, { sampleRate: input.sampleRate });
    const duration = Math.round((data.byteLength / (input.sampleRate * 2)) * 1000);
    return { data, duration };
}

const result = execute(job);
// N-API 返回的 Buffer 持有不可 detach 的外部 ArrayBuffer，不能放进 transferList。
parentPort?.postMessage(result);
