import type { DispatchError, DispatchReporter } from "@napuketto/network";
import type { AdapterLoggerLike } from "./log.js";

export function dispatchLog(
    logger: Pick<AdapterLoggerLike, "warn"> | undefined,
    transport: string,
    index: number,
): DispatchReporter {
    const next = new Map<DispatchError, number>();
    return (category) => {
        const now = Date.now();
        if (now < (next.get(category) ?? 0)) return;
        next.set(category, now + 60_000);
        logger?.warn({ category, transport, index }, "传输分发失败");
    };
}
