import type { EventBroadcaster, TransportAdapter } from "@napuketto/network";
import { dispatchLog } from "./dispatch-log.js";
import type { AdapterLoggerLike } from "./log.js";

export function registerTransports(
    broadcaster: EventBroadcaster,
    adapters: readonly TransportAdapter[],
    logger: Pick<AdapterLoggerLike, "warn"> | undefined,
    protocol: string,
): void {
    try {
        for (const [index, adapter] of adapters.entries()) {
            broadcaster.register(adapter, dispatchLog(logger, protocol, index));
        }
    } catch (error) {
        // 装配使用新建传输，注册失败时调用方尚未拿到 close。
        for (const adapter of adapters) broadcaster.unregister(adapter);
        throw error;
    }
}

/** 即使首个绑定失败，也要等其他监听完成，避免回滚后又出现迟到的监听。 */
export async function openTransports(adapters: readonly TransportAdapter[]): Promise<void> {
    const opening = adapters.map(async (adapter) => adapter.open());
    try {
        await Promise.all(opening);
    } catch (error) {
        await Promise.allSettled(opening);
        throw error;
    }
}

export async function closeTransports(adapters: readonly TransportAdapter[]): Promise<void> {
    const results = await Promise.allSettled(adapters.map(async (adapter) => adapter.close()));
    const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
    );
    if (errors.length > 0) {
        throw new AggregateError(errors, "关闭协议传输失败");
    }
}
