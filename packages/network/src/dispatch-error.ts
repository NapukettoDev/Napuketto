import { types } from "node:util";
import type { DispatchError, DispatchReporter } from "./types.js";

export function reportFailure(
    reporter: DispatchReporter | undefined,
    category: DispatchError,
): void {
    // 诊断钩子自身的异常不能中断其他传输或触发重复回执。
    try {
        const result: unknown = reporter?.(category);
        if (types.isPromise(result)) result.catch(() => undefined);
    } catch {
        return;
    }
}
