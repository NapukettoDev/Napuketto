import { types } from "node:util";
import { reportFailure } from "./dispatch-error.js";
import type { DispatchReporter, TransportAdapter } from "./types.js";

export class EventBroadcaster {
    private readonly adapters = new Map<TransportAdapter, DispatchReporter | undefined>();

    register(adapter: TransportAdapter, onError?: DispatchReporter): void {
        if (!this.adapters.has(adapter)) this.adapters.set(adapter, onError);
    }

    unregister(adapter: TransportAdapter): void {
        this.adapters.delete(adapter);
    }

    emit<T>(event: T): void {
        for (const [adapter, onError] of this.adapters) {
            try {
                const result: unknown = adapter.send(event);
                if (types.isPromise(result))
                    result.catch(() => reportFailure(onError, "broadcast"));
            } catch {
                reportFailure(onError, "broadcast");
            }
        }
    }

    /** 启动全部已注册适配器。 */
    async openAll(): Promise<void> {
        await Promise.all([...this.adapters.keys()].map((adapter) => adapter.open()));
    }

    /** 关闭全部已注册适配器。 */
    async closeAll(): Promise<void> {
        await Promise.all([...this.adapters.keys()].map((adapter) => adapter.close()));
    }

    /** 当前已注册适配器数量。 */
    get size(): number {
        return this.adapters.size;
    }
}
