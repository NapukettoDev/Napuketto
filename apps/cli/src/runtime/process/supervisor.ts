/**
 * supervisor：多账号走多进程（ADR-015）——每账号一个独立子进程（`node <入口> -q <uin> --data-dir <dataRoot>`），
 * 复用单账号 runSingleAccount。本模块作为父进程负责拉起（主配置 accounts 或显式 -q 列表）、守护重启
 * （异常退出且 autoRestart → 延迟重启）与信号转发（SIGINT/SIGTERM → 停止全部子进程 → 父进程退出）。
 */
import { type ChildProcess, spawn } from "node:child_process";
import process from "node:process";
import { configError, EXIT_CONFIG_INVALID, resolveDataRoot } from "@napuketto/kernel";
import {
    EXIT_RECOVERABLE_HOST_FAILURE,
    watchStopSentinel,
    writeAccountStopSentinel,
    writeStopSentinel,
} from "@napuketto/loader";
import { validateProtocolSections } from "../../config/protocol-validate.js";
import { validateSandboxConfigPaths } from "../../config/sandbox.js";
import {
    type CliAccountConfig,
    type CliConfig,
    configuredAccount,
    DEFAULT_RESTART_DELAY_MS,
    parseCliQq,
} from "../../config/schema.js";
import {
    type LoadedCliConfig,
    launchConfigEnv,
    readCliConfigFile,
    resolveCliConfigSource,
} from "../../config/store.js";
import {
    effectiveConsoleEnv,
    effectiveConsoleFormat,
    logger,
    resolveCliLogConfig,
} from "../../logger.js";
import type { ConsoleController } from "../console/commands.js";
import { QR_LINE_PREFIX, renderQrLine } from "../console/qr.js";
import { CONSOLE_CHILD_ENV, shouldEnableConsole, TerminalConsole } from "../console/terminal.js";
import {
    checkProcessIdentity,
    killProcessTree,
    readAccountRuntime,
    SUPERVISOR_CHILD_ENV,
    selfArgvFingerprint,
    writeSupervisorRuntime,
} from "../state/index.js";
import { readStatus, renderStatusPanel } from "../state/status-view.js";
import { forwardLines } from "./lines.js";
import { ManagedAccount } from "./managed-account.js";
import { diffSupervisorAccounts } from "./supervisor-config.js";

/** 退出轮询间隔（毫秒）。 */
const EXIT_POLL_MS = 100;
/** 子进程优雅退出时限（毫秒）：哨兵/信号后子进程自行停止，超时强杀兜底。 */
const FORCE_EXIT_MS = 8000;
/** 指数退避延迟上限（毫秒）。 */
const MAX_RESTART_DELAY_MS = 60_000;
const MAX_CONSECUTIVE_RESTARTS = 3;

/**
 * 计算下一次守护重启延迟。
 * @param baseDelayMs 配置的首次重启延迟（restartDelayMs）
 * @param consecutiveFailures 连续短生命周期失败次数（从 1 起）
 */
export function computeRestartDelayMs(baseDelayMs: number, consecutiveFailures: number): number {
    const exponent = Math.max(consecutiveFailures - 1, 0);
    return Math.min(baseDelayMs * 2 ** exponent, MAX_RESTART_DELAY_MS);
}

export interface SupervisorOptions {
    noInteractive?: boolean;
    /** 数据根目录。 */
    dataDir?: string;
    /** 显式账号列表（-q A -q B），优先于主配置 accounts。 */
    qqs?: string[];
    /** stub QQNT.dll 目录（自建宿主 PATH 前置，透传给子进程 --stub-dir）。 */
    stubDir?: string;
    /** QQ 安装路径覆盖（透传给子进程 --qq-path；多账号共用同一份原生文件）。 */
    qqPath?: string;
}

/**
 * 解析账号列表（显式 -q 优先，否则主配置 accounts 过滤启用项）。
 * 显式 -q 在此再次校验格式并拒绝重复：重复 qq 会并发拉起同一账号，后一个
 * 子进程覆盖前一个子进程的状态，导致实例锁冲突与状态文件互相覆盖。
 */
function resolveAccounts(opts: SupervisorOptions, config: CliConfig): CliAccountConfig[] {
    if (opts.qqs !== undefined && opts.qqs.length > 0) {
        const seen = new Set<string>();
        return opts.qqs.map((qq) => {
            parseCliQq(qq);
            if (seen.has(qq)) {
                throw configError(`-q/--qq 重复指定账号: "${qq}"（每个账号只能出现一次）`);
            }
            seen.add(qq);
            return configuredAccount(config, qq);
        });
    }
    return config.accounts.filter((acct) => acct.enabled !== false);
}

/** 解析重启延迟（显式 -q 用默认，主配置场景用配置值）。 */
function resolveRestartDelay(opts: SupervisorOptions, config: CliConfig): number {
    if (opts.qqs === undefined) {
        return config.restartDelayMs;
    }
    return DEFAULT_RESTART_DELAY_MS;
}

/** 监督上下文（startAccount / stopAll 共享，避免闭包过长）。 */
interface SupervisorCtx {
    dataRoot: string;
    entry: string;
    startedAt: string;
    restartDelayMs: number;
    autoRestart: boolean;
    stubDir?: string;
    /** QQ 安装路径覆盖（透传给子进程 --qq-path）。 */
    qqPath?: string;
    accounts: Map<string, CliAccountConfig>;
    /** 已移出配置的账号仍由 supervisor 跟踪至进程退出。 */
    managed: Map<string, ManagedAccount>;
    terminal?: TerminalConsole;
    /** 子进程退出 / 重启定时器变化后的收尾检查（无子进程且无待重启 → 结束常驻）。 */
    onSettled: () => void;
    /** 是否已结束常驻（结束后的迟到事件一律忽略）。 */
    isFinished: () => boolean;
    /** 子进程追加 env（NO_BANNER + 渲染决策传播）。 */
    childEnv: Record<string, string>;
    /** pretty 模式才加 [uin] 前缀转发（single-line/json 记录自带 account 字段）。 */
    prefixEnabled: boolean;
    isStopping: () => boolean;
}

/**
 * 子进程输出前缀转发（stdout/stderr 逐行）：pretty 模式加 `[uin] ` 前缀
 * （pino 行结构化保留在行内）；single-line/json 模式记录自身已带结构化
 * account 字段（json 加前缀会破坏逐行 JSON.parse），原样透传。
 */
function forwardPrefixed(
    stream: NodeJS.ReadableStream | null,
    uin: string,
    ctx: SupervisorCtx,
): void {
    if (stream === null) {
        return;
    }
    forwardLines(stream, (line) => {
        if (ctx.terminal !== undefined) {
            ctx.terminal.writeChildLine(uin, line);
            return;
        }
        if (line.startsWith(QR_LINE_PREFIX)) {
            const qr = renderQrLine(line);
            if (qr !== undefined) {
                for (const row of qr.split("\n")) {
                    writeChildLine(row, uin, ctx.prefixEnabled);
                }
            }
            return;
        }
        writeChildLine(line, uin, ctx.prefixEnabled);
    });
}

function writeChildLine(line: string, uin: string, prefixEnabled: boolean): void {
    process.stdout.write(prefixEnabled ? `[${uin}] ${line}\n` : `${line}\n`);
}

/** 子进程启动参数（spawn 与 runtime.json cmdline 共用，防两处漂移）。 */
function childArgs(ctx: SupervisorCtx, acct: CliAccountConfig): string[] {
    const args = [ctx.entry, "-q", acct.qq, "--data-dir", ctx.dataRoot];
    if (ctx.stubDir !== undefined) {
        args.push("--stub-dir", ctx.stubDir);
    }
    if (ctx.qqPath !== undefined) {
        args.push("--qq-path", ctx.qqPath);
    }
    return args;
}

function scheduleRestart(ctx: SupervisorCtx, state: ManagedAccount): void {
    const delayMs = computeRestartDelayMs(ctx.restartDelayMs, ++state.failures);
    state.restartCount++;
    logger.warn(
        { qq: state.uin, consecutiveFailures: state.failures, nextDelayMs: delayMs },
        "账号启动遇到可恢复故障，退避后重启",
    );
    state.restartTimer = setTimeout(() => {
        delete state.restartTimer;
        const account = ctx.accounts.get(state.uin);
        if (account) startAccount(ctx, account);
    }, delayMs);
}

function handleAccountExit(
    ctx: SupervisorCtx,
    state: ManagedAccount,
    code: number | null,
    signal: NodeJS.Signals | null,
): void {
    const qq = state.uin;
    ctx.terminal?.forgetAccount(qq);
    logger.info({ qq, code, signal: signal ?? "none" }, "账号退出");
    const account = ctx.accounts.get(qq);
    if (!account) {
        ctx.managed.delete(qq);
    } else if (!ctx.isStopping() && !state.manuallyStopped) {
        if (state.restartRequested) {
            state.restartRequested = false;
            startAccount(ctx, account);
            return;
        }
        if (code === EXIT_CONFIG_INVALID) {
            logger.error({ qq, code }, "账号因配置校验失败退出（78），不自动重启");
        } else if (ctx.autoRestart && code === EXIT_RECOVERABLE_HOST_FAILURE) {
            if (state.failures < MAX_CONSECUTIVE_RESTARTS) {
                scheduleRestart(ctx, state);
                return;
            }
            logger.error({ qq, failures: state.failures }, "账号已达到连续自动重启上限");
        }
    }
    ctx.onSettled();
}

function startAccount(ctx: SupervisorCtx, acct: CliAccountConfig): void {
    if (ctx.isStopping() || ctx.isFinished()) return;
    const state = ctx.managed.get(acct.qq) ?? new ManagedAccount(ctx.dataRoot, acct.qq);
    if (state.busy || state.manuallyStopped) return;
    ctx.managed.set(acct.qq, state);
    const args = childArgs(ctx, acct);
    const cmdline = args.join(" ");
    let child: ChildProcess;
    try {
        child = spawn(process.execPath, args, {
            stdio: [ctx.terminal === undefined ? "inherit" : "ignore", "pipe", "pipe", "ipc"],
            env: {
                ...process.env,
                NAPUKETTO_NO_BANNER: "1",
                [SUPERVISOR_CHILD_ENV]: "1",
                [CONSOLE_CHILD_ENV]: ctx.terminal === undefined ? "0" : "1",
                ...ctx.childEnv,
            },
        });
    } catch (err) {
        state.spawnFailed(cmdline);
        logger.error({ qq: acct.qq, err }, "账号启动失败");
        queueMicrotask(ctx.onSettled);
        return;
    }
    state.begin(child, cmdline);
    forwardPrefixed(child.stdout, acct.qq, ctx);
    forwardPrefixed(child.stderr, acct.qq, ctx);
    child.once(ctx.terminal === undefined ? "exit" : "close", (code, signal) => {
        if (!ctx.isFinished() && state.exit(child, code, cmdline)) {
            handleAccountExit(ctx, state, code, signal);
        }
    });
    child.on("error", (err) => {
        if (ctx.isFinished() || state.child !== child) return;
        logger.error({ qq: acct.qq, err }, "账号子进程错误");
        if (child.pid === undefined && state.exit(child, 1, cmdline)) {
            handleAccountExit(ctx, state, 1, null);
        }
    });
}

function hasChildren(ctx: SupervisorCtx): boolean {
    return Array.from(ctx.managed.values()).some((state) => state.child !== undefined);
}

/** 停止全部子进程，全部退出后父进程退出。
 *
 * 优雅路径：写停止哨兵（all）→ 子进程链（boot / self-host）自行有序退出 →
 * 全部退出后 exit 0（退出码契约：0 = 请求式正常退出）。超时（FORCE_EXIT_MS）
 * 未退的子进程 kill 兜底（Windows 下为硬杀）后仍 exit 0——关停请求本身是正常路径，
 * 与崩溃（非 0）区分是契约的核心目标。
 */
function stopAll(ctx: SupervisorCtx, finish: (code: number) => void): () => void {
    logger.info("收到退出信号，停止全部账号");
    if (hasChildren(ctx)) {
        writeStopSentinel(ctx.dataRoot, "all");
    }
    // 待重启定时器必须清理：停止后不能再拉起子进程（否则父进程退出前又 spawn 出孤儿）。
    for (const state of ctx.managed.values()) state.cancelRestart();
    if (!hasChildren(ctx)) {
        finish(0);
        return () => undefined;
    }
    // 超时兜底：子进程不响应（自建宿主卡死等）时强杀残留，父进程不再死等。
    // 强杀覆盖 boot pid + runtime.json 记录的 selfHostPid（POSIX SIGTERM→SIGKILL），
    // 否则只 kill boot 会留下忽略信号的 self-host 孤儿。
    const forceTimer = setTimeout(() => {
        forceStopAll(ctx, finish);
    }, FORCE_EXIT_MS);
    forceTimer.unref?.();
    const wait = setInterval(() => {
        if (!hasChildren(ctx)) {
            finish(0);
        }
    }, EXIT_POLL_MS);
    return () => {
        clearInterval(wait);
        clearTimeout(forceTimer);
    };
}

export function forceStopAccount(
    ctx: Pick<SupervisorCtx, "dataRoot">,
    uin: string,
    child: ChildProcess,
    kill: typeof killProcessTree = killProcessTree,
): void {
    const pid = child.pid;
    if (pid === undefined || child.exitCode !== null || child.signalCode !== null) {
        return;
    }
    const runtime = readAccountRuntime(ctx.dataRoot, uin);
    const extraPids: number[] = [];
    if (runtime?.pid === pid && runtime.selfHostPid !== undefined) {
        const identity = checkProcessIdentity(runtime.selfHostPid, runtime.selfHostCmdline);
        if (identity === "mismatch") {
            logger.warn(
                { uin, role: "self-host", pid: runtime.selfHostPid },
                "PID 已被无关进程复用（命令行不匹配），跳过强杀以避免误杀",
            );
        } else {
            extraPids.push(runtime.selfHostPid);
        }
    }
    kill(pid, {
        graceMs: 0,
        ...(extraPids.length > 0 ? { extraPids } : {}),
        onError: (message) => logger.warn({ uin, message }, "强制停止失败"),
    });
}

function forceStopAll(ctx: SupervisorCtx, finish: (code: number) => void): void {
    for (const [uin, state] of ctx.managed) {
        const child = state.child;
        if (!child) continue;
        forceStopAccount(ctx, uin, child);
        state.exit(child, child.exitCode, state.runtime?.cmdline ?? "");
    }
    finish(0);
    process.exit(0);
}

function requestAccountStop(ctx: SupervisorCtx, uin: string): void {
    const state = ctx.managed.get(uin);
    if (!state) return;
    state.cancelRestart();
    state.manuallyStopped = true;
    const child = state.child;
    if (!child || state.stopTimer) return;
    writeAccountStopSentinel(ctx.dataRoot, uin);
    state.stopTimer = setTimeout(() => {
        if (state.child === child) forceStopAccount(ctx, uin, child);
    }, FORCE_EXIT_MS);
    state.stopTimer.unref();
}

function startFromConsole(ctx: SupervisorCtx, acct: CliAccountConfig): string {
    const { qq } = acct;
    const state = ctx.managed.get(qq);
    if (state?.child && !state.stopTimer) return `QQ ${qq} 已在运行。`;
    if (state) {
        state.cancelRestart();
        state.manuallyStopped = false;
        state.failures = 0;
    }
    if (state?.child) state.restartRequested = true;
    else startAccount(ctx, acct);
    return `正在启动 QQ ${qq}。`;
}

function restartFromConsole(ctx: SupervisorCtx, targets: readonly CliAccountConfig[]): string {
    for (const acct of targets) {
        requestAccountStop(ctx, acct.qq);
        const state = ctx.managed.get(acct.qq);
        if (state) state.restartCount = 0;
        startFromConsole(ctx, acct);
    }
    return targets.length === 0
        ? "没有可重启的账号。"
        : `正在重启 QQ ${targets.map(({ qq }) => qq).join("、")}。`;
}

async function reloadFromConsole(ctx: SupervisorCtx, opts: SupervisorOptions): Promise<string> {
    const source = resolveCliConfigSource(opts);
    if (source.source === "inline") {
        return "当前生效配置来自 NAPUKETTO_CONFIG_JSON，无法重载文件。";
    }
    const config = await readCliConfigFile(source.path, source.dataRoot, process.env);
    validateSandboxConfigPaths(config, source.dataRoot);
    await validateProtocolSections(config);
    if (ctx.isStopping() || ctx.isFinished()) {
        return "控制台正在关停。";
    }
    const accounts = resolveAccounts(opts, config);
    const { added, removed } = diffSupervisorAccounts(ctx.accounts, accounts);
    for (const uin of removed) {
        requestAccountStop(ctx, uin);
        if (!ctx.managed.get(uin)?.child) ctx.managed.delete(uin);
    }
    ctx.autoRestart = config.autoRestart;
    ctx.restartDelayMs = resolveRestartDelay(opts, config);
    ctx.childEnv = supervisorChildEnv({ config, source: "file", path: source.path });
    const next = new Map(accounts.map((acct) => [acct.qq, acct]));
    ctx.accounts = next;
    writeSupervisorState(ctx);
    for (const acct of added) {
        startFromConsole(ctx, acct);
    }
    return `已重载配置，新增 ${added.length} 个账号，停止 ${removed.length} 个账号。`;
}

function writeSupervisorState(ctx: SupervisorCtx): void {
    const cmdline = selfArgvFingerprint();
    writeSupervisorRuntime(ctx.dataRoot, {
        pid: process.pid,
        startedAt: ctx.startedAt,
        accounts: [...ctx.accounts.keys()],
        ...(cmdline !== undefined ? { cmdline } : {}),
    });
}

function supervisorChildEnv(loaded: LoadedCliConfig): Record<string, string> {
    return { ...effectiveConsoleEnv(resolveCliLogConfig()), ...launchConfigEnv(loaded) };
}

function supervisorController(
    ctx: SupervisorCtx,
    opts: SupervisorOptions,
    shutdown: (force: boolean) => void,
): ConsoleController {
    return {
        accounts: () => [...ctx.accounts.keys()],
        status: (uin, columns) => {
            const view = readStatus(ctx.dataRoot, uin);
            view.accounts = view.accounts.filter(({ uin }) => ctx.accounts.has(uin));
            return renderStatusPanel(view, columns);
        },
        start: (uin) => {
            const acct = ctx.accounts.get(uin);
            return acct === undefined ? `未管理 QQ ${uin}` : startFromConsole(ctx, acct);
        },
        stop: (uin) => {
            requestAccountStop(ctx, uin);
            return `已请求停止 QQ ${uin}，并取消守护重启。`;
        },
        restart: (uin) =>
            restartFromConsole(
                ctx,
                [...ctx.accounts.values()].filter((acct) => uin === undefined || acct.qq === uin),
            ),
        reload: async () => {
            try {
                return await reloadFromConsole(ctx, opts);
            } catch (err) {
                logger.error({ err }, "配置重载失败");
                return "配置重载失败，请检查配置并查看错误日志。";
            }
        },
        shutdown,
    };
}

/** 运行 supervisor（多账号编排）。 */
export async function runSupervisor(
    opts: SupervisorOptions,
    loaded: LoadedCliConfig,
): Promise<void> {
    const dataRoot = resolveDataRoot(opts.dataDir);
    const { config } = loaded;
    const accounts = resolveAccounts(opts, config);
    const interactive = shouldEnableConsole(opts.noInteractive, opts.dataDir);
    if (accounts.length === 0 && !interactive) {
        logger.warn("supervisor：没有启用的账号（主配置 accounts 为空或全部禁用）");
        return;
    }
    const restartDelayMs = resolveRestartDelay(opts, config);
    const [, entry = ""] = process.argv;
    const managed = new Map<string, ManagedAccount>();
    let stopping = false;
    let finished = false;
    let disposeStop: (() => void) | undefined;
    let cancelSentinel: (() => void) | undefined;
    let resolveResident: (() => void) | undefined;
    // 常驻 promise 必须早于 startAccount 创建：子进程可能在任何 await 之前就退出，
    // 空闲收尾（finish）需要能即时 resolve 它。
    const resident = new Promise<void>((resolve) => {
        resolveResident = resolve;
    });
    const signalHandlers: Array<{ signal: NodeJS.Signals; listener: () => void }> = [];
    /** 结束常驻：清理定时器/信号监听 → 写退出码 → 释放 runSupervisor 的 await。 */
    const finish = (code: number): void => {
        if (finished) {
            return;
        }
        finished = true;
        ctx.terminal?.close();
        disposeStop?.();
        cancelSentinel?.();
        for (const state of managed.values()) {
            clearTimeout(state.stopTimer);
            state.cancelRestart();
        }
        for (const { signal, listener } of signalHandlers) {
            process.off(signal, listener);
        }
        process.exitCode = code;
        resolveResident?.();
    };
    /**
     * 空闲收尾：既无存活子进程也无待重启定时器时不再常驻。
     * 典型场景：autoRestart=false 且全部子进程退出；全部账号因配置失败（78）退出
     * （不进重启队列）。没有这一步，supervisor 会被信号监听句柄永久挂起，即便
     * 早已没有任何账号在跑。
     */
    const maybeFinish = (): void => {
        if (stopping || finished || Array.from(managed.values()).some((state) => state.busy)) {
            return;
        }
        const codes = Array.from(managed.values(), (state) => state.runtime?.exitCode);
        const allConfigInvalid =
            codes.length > 0 && codes.every((code) => code === EXIT_CONFIG_INVALID);
        if (allConfigInvalid) {
            finish(EXIT_CONFIG_INVALID);
            return;
        }
        if (ctx.terminal !== undefined) {
            return;
        }
        // 非 78 的异常退出（含信号杀死 code=null）收尾为 1，正常结束为 0。
        finish(codes.some((code) => code !== 0) ? 1 : 0);
    };
    // 渲染决策：按本进程最终控制台形态解析（[log] 配置 + TTY），传播给子进程
    const logCfg = resolveCliLogConfig(opts.dataDir);
    const ctx: SupervisorCtx = {
        dataRoot,
        entry,
        startedAt: new Date().toISOString(),
        restartDelayMs,
        autoRestart: config.autoRestart,
        ...(opts.stubDir !== undefined ? { stubDir: opts.stubDir } : {}),
        ...(opts.qqPath !== undefined ? { qqPath: opts.qqPath } : {}),
        managed,
        accounts: new Map(accounts.map((acct) => [acct.qq, acct])),
        onSettled: maybeFinish,
        isFinished: () => finished,
        childEnv: supervisorChildEnv(loaded),
        prefixEnabled: effectiveConsoleFormat(logCfg) === "pretty",
        isStopping: () => stopping,
    };

    writeSupervisorState(ctx);

    const shutdown = (force: boolean): void => {
        if (finished) {
            return;
        }
        if (force) {
            forceStopAll(ctx, finish);
        } else if (!stopping) {
            stopping = true;
            try {
                disposeStop = stopAll(ctx, finish);
            } catch (err) {
                stopping = false;
                throw err;
            }
        }
    };
    if (interactive) {
        ctx.terminal = new TerminalConsole(supervisorController(ctx, opts, shutdown), dataRoot);
    }

    for (const acct of accounts) {
        startAccount(ctx, acct);
    }

    // 信号转发：停止全部子进程 → 父进程退出。
    // SIGBREAK = Windows CTRL_BREAK_EVENT（嵌入式宿主 CREATE_NEW_PROCESS_GROUP +
    // GenerateConsoleCtrlEvent 可优雅停整树）；另接停止哨兵（宿主/脚本写文件即可）。
    const onSignal = (): void => shutdown(false);
    for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) {
        process.on(signal, onSignal);
        signalHandlers.push({ signal, listener: onSignal });
    }
    // supervisor 不持有账号：仅响应 all/空内容哨兵（单账号哨兵由对应 boot/self-host 自行消费）
    cancelSentinel = watchStopSentinel({ dataRoot, onTrigger: onSignal });

    await resident;
}
