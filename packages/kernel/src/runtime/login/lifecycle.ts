/**
 * 完整启动生命周期（wrapper.node 外部契约）：engine.init → login → session.init → startNT，再等 init 完成信号
 * （onOpentelemetryInit 为主，onSessionInitComplete 为辅）。session 由 wrapper.NodeIQQNTWrapperSession 构造；
 * exports 无 NodeI*Adapter/Listener 构造器（实测 89 键），adapter 与 listener 一律传普通 JS 对象。
 */

import { kernelError, raceWithTimeout, waitFor } from "../../infra/index.js";
import { initSession, startSession, type WrapperContext } from "../../native/wrapper/lifecycle.js";
import { createSessionListener } from "../../native/wrapper/wrapper-adapters.js";
import type { NodeIKernelSessionListener, WrapperSessionInitConfig } from "../../types/index.js";
import { LoginFailure } from "./failure.js";

export { waitForNetworkConnection } from "./msf-connection.js";
export type { LoginAccountInfo, LoginResult, QuickLoginOptions } from "./quick-login.js";
export { listLoginAccounts, quickLogin } from "./quick-login.js";

/** session init 默认超时（毫秒）。 */
const DEFAULT_INIT_TIMEOUT_MS = 15_000;

/** session 就绪等待默认超时（毫秒）。 */
const SESSION_READY_TIMEOUT_MS = 30_000;

/** session 就绪轮询间隔（毫秒）。 */
const SESSION_READY_POLL_MS = 1000;

/**
 * 等待 QQ 自己完成 session 初始化（自建宿主复用 QQ 已建 session）。
 *
 * 背景：QQ 9.9.31 实测——session 由 QQ 主进程自己创建并 init（登录后）。
 * 我们不自己 init（重复 init 断言 "implementation of IQQNTWrapperSession is not valid"），
 * 也不自己 create（登录前 create() 干扰 QQ，实测 QQ 退出 code=0）。
 * 正确做法：等 QQ 的 session 就绪（getMsgService 非 null = 核心 service 已挂载）。
 */
export async function waitSessionReady(
    ctx: WrapperContext,
    opts: { timeoutMs?: number | undefined; signal?: AbortSignal | undefined } = {},
): Promise<void> {
    const { session } = ctx;
    if (session === null || session === undefined) {
        throw kernelError("session 未创建", "INVALID_STATE");
    }
    const ok = await waitFor(
        () => {
            if (opts.signal?.aborted || ctx.session !== session) {
                return true;
            }
            try {
                const svc = session.getMsgService();
                return svc !== null && svc !== undefined;
            } catch {
                return false;
            }
        },
        opts.timeoutMs ?? SESSION_READY_TIMEOUT_MS,
        SESSION_READY_POLL_MS,
    );
    opts.signal?.throwIfAborted();
    if (ctx.session !== session) {
        throw new LoginFailure("SESSION_START_FAILED", "等待期间原生会话已替换");
    }
    if (!ok) {
        throw kernelError("等待 QQ session 就绪超时（QQ 未完成 init）", "TIMEOUT");
    }
}

/** 登录连接 + 快速登录的公共入口经文件头 re-export 暴露。 */

/** session 初始化（4 参全为普通 JS 对象，等 init 完成信号）。 */
export async function initAndStartSession(
    ctx: WrapperContext,
    config: WrapperSessionInitConfig,
    listener: NodeIKernelSessionListener = createSessionListener(),
    opts: {
        timeoutMs?: number | undefined;
        readyTimeoutMs?: number | undefined;
        waitForServices?: boolean | undefined;
        signal?: AbortSignal | undefined;
    } = {},
): Promise<void> {
    const { session } = ctx;
    if (session === null || session === undefined) {
        throw kernelError("session 未创建", "INVALID_STATE");
    }

    const initialized = Promise.withResolvers<void>();
    const failed = Promise.withResolvers<never>();
    const controller = new AbortController();
    const signal =
        opts.signal === undefined
            ? controller.signal
            : AbortSignal.any([controller.signal, opts.signal]);
    const abort = (): void => failed.reject(signal.reason);
    const onOpentelemetry = listener.onOpentelemetryInit;
    const onInitComplete = listener.onSessionInitComplete;
    listener.onOpentelemetryInit = (info) => {
        if (signal.aborted) {
            return;
        }
        if (info.is_init) {
            initialized.resolve();
        }
        onOpentelemetry?.(info);
    };
    listener.onSessionInitComplete = (result) => {
        if (signal.aborted) {
            return;
        }
        if (result === 0 || result === "0") {
            initialized.resolve();
        } else {
            controller.abort(
                new LoginFailure("SESSION_START_FAILED", `session init 失败: ${String(result)}`),
            );
        }
        onInitComplete?.(result);
    };
    signal.addEventListener("abort", abort, { once: true });
    const start = Promise.resolve().then(async () => {
        signal.throwIfAborted();
        initSession(ctx, config, listener);
        signal.throwIfAborted();
        startSession(ctx);
        await raceWithTimeout(
            initialized.promise,
            opts.timeoutMs ?? DEFAULT_INIT_TIMEOUT_MS,
            () => {
                throw new LoginFailure("SESSION_START_FAILED", "session init 超时");
            },
        );
        signal.throwIfAborted();
        if (opts.waitForServices === true) {
            await waitSessionReady(ctx, { timeoutMs: opts.readyTimeoutMs, signal });
        }
        if (ctx.session !== session) {
            throw new LoginFailure("SESSION_START_FAILED", "原生会话已替换");
        }
    });
    try {
        await Promise.race([start, failed.promise]);
    } catch (cause) {
        if (cause instanceof LoginFailure) {
            throw cause;
        }
        throw new LoginFailure("SESSION_START_FAILED", "原生会话启动失败", { cause });
    } finally {
        signal.removeEventListener("abort", abort);
        controller.abort();
        initialized.resolve();
        if (onOpentelemetry === undefined) {
            delete listener.onOpentelemetryInit;
        } else {
            listener.onOpentelemetryInit = onOpentelemetry;
        }
        if (onInitComplete === undefined) {
            delete listener.onSessionInitComplete;
        } else {
            listener.onSessionInitComplete = onInitComplete;
        }
    }
}
