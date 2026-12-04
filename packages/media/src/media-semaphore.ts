import { addAbortListener } from "node:events";
import { MediaError } from "./types.js";

function mediaAbortError(signal: AbortSignal): MediaError {
    return new MediaError("媒体操作已取消", { cause: signal.reason });
}

export function checkMediaSignal(signal?: AbortSignal): void {
    if (signal?.aborted) throw mediaAbortError(signal);
}

export class MediaSemaphore {
    readonly #concurrency: number;
    readonly #maxWaiting: number;
    readonly #waiting = new Set<() => void>();
    #active = 0;

    constructor(concurrency: number, maxWaiting: number) {
        this.#concurrency = concurrency;
        this.#maxWaiting = maxWaiting;
    }

    async run<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
        await this.#acquire(signal);
        try {
            checkMediaSignal(signal);
            return await work();
        } finally {
            this.#release();
        }
    }

    async #acquire(signal?: AbortSignal): Promise<void> {
        checkMediaSignal(signal);
        if (this.#active < this.#concurrency) {
            this.#active += 1;
            return;
        }
        if (this.#waiting.size >= this.#maxWaiting) {
            throw new MediaError("媒体处理等待队列已满");
        }
        await new Promise<void>((resolve, reject) => {
            const resume = (): void => {
                subscription?.[Symbol.dispose]();
                resolve();
            };
            const subscription =
                signal &&
                addAbortListener(signal, () => {
                    this.#waiting.delete(resume);
                    reject(mediaAbortError(signal));
                });
            this.#waiting.add(resume);
        });
    }

    #release(): void {
        const resume = this.#waiting.values().next().value;
        if (resume === undefined) {
            this.#active -= 1;
        } else {
            this.#waiting.delete(resume);
            resume();
        }
    }
}
