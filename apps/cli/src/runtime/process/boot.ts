/**
 * cli boot：单账号启动序列——resolveQqFiles（多级来源定位 QQ 原生文件）→ 解析各包 dist 入口 →
 * launchSelfHost（标准 node + stub QQNT.dll 直接 dlopen，不拉起 QQ / 不注入）→ 常驻。
 * 不写业务逻辑：kernel 装配 + 登录 + 协议装配全部在 self-host.cjs → boot-bootstrap.js 完成。
 */
import type { ChildProcess } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { configError, errorMessage, resolveDataRoot } from "@napuketto/kernel";
import {
    checkInstanceLock,
    defaultStubDir,
    isNativeNoiseLine,
    type LaunchOptions,
    type LaunchResult,
    launchSelfHost,
    type QqInstallInfo,
    resolveQqFiles,
    watchStopSentinel,
    writeAccountStopSentinel,
} from "@napuketto/loader";
import { readLaunchMediaPatch, resolveCliConfigSource } from "../../config/store.js";
import { effectiveConsoleEnv, logger, resolveCliLogConfig } from "../../logger.js";
import { QR_LINE_PREFIX, renderQrLine } from "../console/qr.js";
import { CONSOLE_CHILD_ENV, shouldEnableConsole, TerminalConsole } from "../console/terminal.js";
import {
    compareQqArtifact,
    competingQqScope,
    mostRecentQqReady,
    qqArtifactSource,
} from "../diagnostics/qq-artifact.js";
import {
    type AccountRuntime,
    accountDir,
    killProcessTree,
    patchAccountRuntime,
    SUPERVISOR_CHILD_ENV,
    selfArgvFingerprint,
    writeAccountRuntime,
} from "../state/index.js";
import { readStatus, renderStatusPanel } from "../state/status-view.js";
import { forwardLines } from "./lines.js";

export interface BootOptions {
    noInteractive?: boolean;
    /** QQ 号（数据目录账号隔离，ADR-016）。 */
    qq?: string;
    /** 数据根目录（缺省环境变量/用户目录）。 */
    dataDir?: string;
    /** 覆盖 QQ 安装路径（联调）。 */
    qqPath?: string;
    /** stub QQNT.dll 目录（缺省 loader 包内闭源 submodule native/prebuilt/win32-x64）。 */
    stubDir?: string;
}

/** 解析 workspace 包的 dist 入口（ESM 解析：包是 ESM-only，exports 无 require 条件）。 */
async function packageEntry(pkg: string): Promise<string> {
    const url = await import.meta.resolve(pkg);
    return fileURLToPath(url);
}

/** 优雅停等待上限（毫秒）：超时 kill 兜底（Windows 下为硬杀）。 */
const GRACEFUL_STOP_TIMEOUT_MS = 10_000;

/**
 * 逐行转发子进程输出到父进程，过滤原生噪音。
 * readline 按 UTF-8 解码 pipe 字节流，再经 process.stdout（TTY 路径，
 * WriteConsoleW UTF-16）输出——顺带修复 pino 中文在 cmd.exe/管道 936 转码
 * 链路下的乱码（原生 printf 字节流无法从 JS 侧改编码，转 pipe 后统一解码）。
 *
 * NAPUTO_QR 标记行（loader bootstrap-core 输出，QR 登录二维码数据）不转发，
 * 解析后用 uqr 编码 + qr.ts 的 ANSI 渲染器画终端二维码；png 落盘与 URL 提示
 * 由 kernel 日志完成。
 * 噪音判定走 loader 共享单一来源（isNativeNoiseLine，与 koishi IPC 路径同源）。
 */
export function routeBootLine(line: string, supervised: boolean, output: BootOutput): void {
    if (line.startsWith(QR_LINE_PREFIX)) {
        const qr = supervised || output.interactive ? line : renderQrLine(line);
        if (qr !== undefined) {
            output.qr(qr);
        }
    } else if (!isNativeNoiseLine(line)) {
        output.log(line);
    }
}

interface BootOutput {
    interactive: boolean;
    qr(line: string): void;
    log(line: string): void;
}

/** workspace 包 dist 入口三元组（自建宿主装配面）。 */
interface PackageEntries {
    kernelEntry: string;
    adapterEntry: string;
    networkEntry: string;
}

/** 解析自建宿主装配面的三个包入口。 */
async function resolvePackageEntries(): Promise<PackageEntries> {
    return {
        kernelEntry: await packageEntry("@napuketto/kernel"),
        adapterEntry: await packageEntry("@napuketto/adapter"),
        networkEntry: await packageEntry("@napuketto/network"),
    };
}

/** stub QQNT.dll 目录（--stub-dir > NAPUKETTO_STUB_DIR > loader 包内闭源 submodule 默认）。 */
function resolveStubDir(opts: BootOptions): string {
    return opts.stubDir ?? process.env["NAPUKETTO_STUB_DIR"] ?? defaultStubDir();
}

/**
 * QQ 原生文件多级来源 + 自动下载（本机未装 QQ 也能跑）：L0 NAPUKETTO_QQ_FILES 显式文件根 →
 * L1 本机 QQ 安装（--qq-path / NAPUKETTO_QQ_PATH / 注册表 / 常见路径）→ L2 数据根缓存
 * `<数据根>/qq-files/<版本>` → 全缺失时下载官方安装包（sha256 校验 + 7z 解包 + 提取缓存，幂等）。
 * cached 来源下 qq.qqPath 为语义占位（缓存目录无 QQ.exe）——launchSelfHost 只消费
 * qq.wrapperPath / qq.version（NAPUKETTO_QQ_PATH 仅注入、self-host 未读取），占位安全。
 * 失败记录可操作提示并置 exitCode 1，返回 undefined（调用方提前返回）。
 */
async function locateQqFiles(
    dataRoot: string,
    opts: BootOptions,
): Promise<QqInstallInfo | undefined> {
    try {
        return await resolveQqFiles({
            dataRoot,
            ...(opts.qqPath !== undefined ? { qqPath: opts.qqPath } : {}),
        });
    } catch (err) {
        logger.error(
            { err },
            `定位/下载 QQ 原生文件失败：${errorMessage(err)}\n` +
                "（本机未装 QQ 时自动下载官方安装包；若下载失败请检查网络，或手动安装 QQ、" +
                "设置 NAPUKETTO_QQ_PATH 指定已有安装、NAPUKETTO_QQ_FILES 指定文件根、" +
                "NAPUKETTO_QQ_URL 覆盖下载地址）",
        );
        process.exitCode = 1;
        return;
    }
}

/**
 * 单实例锁预检：同一账号数据目录只允许一个实例（QQ 原生层 MMKV/登录单例有锁，第二个实例
 * 抢不到锁会卡死）。占用 → 快速失败并提示占用 PID；残留（PID 已死 / PID 被复用，靠 cmdline
 * 校验识别）→ self-host 会自动接管。真正的锁由 self-host 子进程获取/释放（它才是数据目录的
 * 实际持有者），cli 这里只做 spawn 前预检给友好提示（supervisor 等批量拉起同用）。
 * @returns 可用 true；占用时记录错误并置 exitCode 1 返回 false
 */
function ensureInstanceLockFree(cfgDir: string): boolean {
    const { occupied, pid: holderPid } = checkInstanceLock(cfgDir);
    if (!occupied) {
        return true;
    }
    logger.error(
        { pid: holderPid, dataDir: cfgDir },
        "数据目录已被其他实例占用，拒绝启动（同一账号数据目录仅允许一个实例；" +
            "占用校验已含 pid 复用检测，如仍误报请删除该目录下的 instance.lock）",
    );
    process.exitCode = 1;
    return false;
}

/** 启动信息走结构化日志（时间戳 + 级别 + pid + 元数据，与 kernel 子进程格式一致）。
 * 引导细节降 debug（banner 之外的定位/路径细节对运行状态无信息量），
 * 致命错误与登录/退出生命周期保持 info 及以上。 */
function logBootInfo(qq: QqInstallInfo, cfgDir: string, dataRoot: string): void {
    const comparison = compareQqArtifact(qq, mostRecentQqReady(dataRoot));
    const platform = `${process.platform}/${process.arch}`;
    logger.info(
        { wrapperPath: qq.wrapperPath },
        `QQ 构件 ${qq.version}（${platform}，${qqArtifactSource(qq)}）；包内已知版本 ${comparison.bundledVersion ?? "无"}；上次就绪 ${comparison.previousVersion ?? "无"}`,
    );
    if (comparison.downgrade) {
        logger.warn("选中的 QQ 构件早于上次完成装配的版本，请核对构件来源");
    }
    logger.debug({ dataDir: cfgDir }, "数据目录");
    logger.debug("自建宿主引导（标准 node + stub QQNT.dll）");
}

/** 自建宿主启动上下文（参数聚合，避免长参数表）。 */
interface SelfHostLaunchContext {
    opts: BootOptions;
    qq: QqInstallInfo;
    cfgDir: string;
    dataRoot: string;
    entries: PackageEntries;
    stubDir: string;
    ignoreStdin: boolean;
}

/** launchSelfHost 调用参数构造（唯一启动路径：自建宿主）。
 * configPath：全局配置文件（项目根 napuketto.toml），注入 NAPUKETTO_CONFIG 供装配链读取；
 *   内联配置生效（NAPUKETTO_CONFIG_JSON）时不解析、不注入——子进程经 env 继承
 *   内联文本，装配链按同一优先级读取；避免项目根探测出无关路径注入孙进程。
 * extraEnv：传播有效控制台渲染决策（子进程 stdout 恒 pipe，TTY 判定失真）+
 *   数据根（NAPUKETTO_DATA_ROOT，self-host 停止哨兵目录）。
 * cwd：子进程 cwd 指向数据根——QQ 原生层 fallback 落盘（guild1.db 等）落在专门
 *   的数据目录，不污染项目根。 */
async function buildLaunchOptions(ctx: SelfHostLaunchContext): Promise<LaunchOptions> {
    const { opts, qq, cfgDir, dataRoot, entries, stubDir } = ctx;
    const config = resolveCliConfigSource({ dataDir: dataRoot });
    const nativeMediaPatch = await readLaunchMediaPatch(config);
    if (process.platform === "win32" && nativeMediaPatch) {
        logger.warn("已显式启用旧版入站图片兼容补丁。补丁依赖 QQ 版本，并修改进程内存。");
    }
    return {
        qq,
        kernelEntry: entries.kernelEntry,
        adapterEntry: entries.adapterEntry,
        networkEntry: entries.networkEntry,
        cfgDir,
        cwd: dataRoot,
        ...(config.source === "file" ? { configPath: config.path } : {}),
        nativeMediaPatch,
        selfHost: true,
        stdio: [ctx.ignoreStdin ? "ignore" : "inherit", "pipe", "pipe"],
        extraEnv: {
            ...effectiveConsoleEnv(resolveCliLogConfig(opts.dataDir)),
            NAPUKETTO_DATA_ROOT: dataRoot,
        },
        ...(opts.qq !== undefined ? { quickUin: opts.qq } : {}),
        stubDir,
    };
}

/** 启动自建宿主子进程（包入口解析 → stub 目录 → 启动信息 → launchSelfHost）。
 * ⚠️ launchSelfHost 是 async（win32 非 node 宿主需解析/下载 win-node）。 */
async function startSelfHost(
    opts: BootOptions,
    qq: QqInstallInfo,
    cfgDir: string,
    dataRoot: string,
    ignoreStdin: boolean,
): Promise<LaunchResult> {
    const entries = await resolvePackageEntries();
    const stubDir = resolveStubDir(opts);
    logBootInfo(qq, cfgDir, dataRoot);
    const launchOptions = await buildLaunchOptions({
        opts,
        qq,
        cfgDir,
        dataRoot,
        entries,
        stubDir,
        ignoreStdin,
    });
    return await launchSelfHost(launchOptions);
}

/** 接管子进程 stdout/stderr：过滤 MMKV / 符号查找失败等原生噪音，其余转发。 */
function forwardChildOutput(child: ChildProcess, uin: string, terminal?: TerminalConsole): void {
    const supervised = isSupervisedChild();
    for (const [input, out] of [
        [child.stdout, process.stdout],
        [child.stderr, process.stderr],
    ] as const) {
        if (input === null) {
            continue;
        }
        const output: BootOutput =
            terminal === undefined
                ? {
                      interactive: false,
                      qr: (line) => {
                          process.stdout.write(`${line}\n`);
                      },
                      log: (line) => {
                          out.write(`${line}\n`);
                      },
                  }
                : {
                      interactive: true,
                      qr: (line) => terminal.writeChildLine(uin, line),
                      log: (line) => terminal.writeChildLine(uin, line),
                  };
        forwardLines(input, (line) => routeBootLine(line, supervised, output));
    }
}

/** self-host 子进程命令行参数指纹（spawnargs 去掉可执行文件本身；不可得时 undefined）。 */
function childCmdline(child: ChildProcess): string | undefined {
    const args: unknown = child.spawnargs;
    if (!Array.isArray(args)) {
        return undefined;
    }
    const tail = args
        .slice(1)
        .filter((arg): arg is string => typeof arg === "string")
        .join(" ");
    return tail === "" ? undefined : tail;
}

/** 是否由 supervisor 托管拉起（决定 runtime.json 的写入权责）。 */
function isSupervisedChild(): boolean {
    return process.env[SUPERVISOR_CHILD_ENV] === "1";
}

/**
 * 单账号运行时状态落盘（napuketto status/stop 消费；pid 记 boot 进程——树杀连带 self-host 孙进程）。
 *
 * 托管模式（supervisor 拉起）下 runtime.json 的所有权在 supervisor：`kind`、
 * `restartCount`、启动时间与 boot pid 由它写入，本函数只合并补充 selfHostPid /
 * selfHostCmdline / 生命周期状态。否则受管 boot 一启动就把 supervisor 写的
 * `supervisor-child` 覆写成 `single-boot` 并丢掉 restartCount（退出时再互相覆盖）。
 */
function recordRuntimeState(
    dataRoot: string,
    account: string,
    child: ChildProcess,
    status: "running" | "exited",
    exitCode?: number | null,
): void {
    const startedAt = new Date().toISOString();
    const selfHostPid = child.pid;
    const selfHostCmdline = childCmdline(child);
    const cmdline = selfArgvFingerprint();
    const common = {
        pid: process.pid,
        ...(selfHostPid !== undefined ? { selfHostPid } : {}),
        ...(selfHostCmdline !== undefined ? { selfHostCmdline } : {}),
        status,
        ...(exitCode !== undefined ? { exitCode } : {}),
    };
    if (isSupervisedChild()) {
        const fallback: AccountRuntime = {
            uin: account,
            pid: process.pid,
            startedAt,
            kind: "supervisor-child",
            status,
            restartCount: 0,
            ...(selfHostPid !== undefined ? { selfHostPid } : {}),
            ...(selfHostCmdline !== undefined ? { selfHostCmdline } : {}),
            ...(exitCode !== undefined ? { exitCode } : {}),
        };
        patchAccountRuntime(dataRoot, account, common, fallback);
        return;
    }
    writeAccountRuntime(dataRoot, {
        uin: account,
        pid: process.pid,
        ...(selfHostPid !== undefined ? { selfHostPid } : {}),
        ...(selfHostCmdline !== undefined ? { selfHostCmdline } : {}),
        startedAt,
        kind: "single-boot",
        status,
        ...(cmdline !== undefined ? { cmdline } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
    });
}

/** 优雅停编排句柄：运行结束时必须 dispose（解绑信号监听 + 取消哨兵 watcher）。 */
interface GracefulStop {
    request: () => void;
    force: () => void;
    /** 「是否已收到停止请求」查询（退出日志 graceful 标注）。 */
    isStopping: () => boolean;
    /** 解绑本进程信号监听、取消停止哨兵轮询、清理未触发的超时兜底。 */
    dispose: () => void;
}

/** 优雅关停编排：触发后等 self-host 经自身哨兵/信号
 * 处理自行退出（exit 0），10s 未退则 kill 兜底（Windows 下为硬杀）——
 * boot 进程随后随 child 退出自然返回（退出码 0 = 请求式正常退出）。
 * 返回句柄由 runSingleAccount 在 waitSelfHostExit 的 finally 中 dispose：
 * 常驻结束后不残留信号监听/哨兵定时器。 */
function installGracefulStop(
    child: ChildProcess,
    dataRoot: string,
    account: string,
    onExternalStop: () => void,
): GracefulStop {
    let stopArmed = false;
    let fallback: NodeJS.Timeout | undefined;
    const killIfHung = (force: boolean): void => {
        if (child.exitCode !== null || child.killed) {
            return;
        }
        logger.warn({ account }, "自建宿主未在限时内退出，强制结束");
        const pid = child.pid;
        if (pid === undefined) {
            return;
        }
        // POSIX：killProcessTree 会 SIGTERM 后升级 SIGKILL（child.kill 只有 SIGTERM，
        // 忽略信号的卡死 self-host 会一直残留）。
        killProcessTree(pid, {
            ...(force ? { graceMs: 0 } : {}),
            onError: (message) => logger.warn({ account, message }, "强制结束失败"),
        });
    };
    const armGracefulStop = (reason: string): void => {
        if (stopArmed) {
            return;
        }
        stopArmed = true;
        logger.info({ account, reason }, "收到停止请求，等待自建宿主退出");
        fallback = setTimeout(() => killIfHung(false), GRACEFUL_STOP_TIMEOUT_MS);
        fallback.unref?.();
    };
    const cancelSentinel = watchStopSentinel({
        dataRoot,
        account,
        onTrigger: () => armGracefulStop("停止哨兵"),
    });
    const onSignal = (signal: string): void => {
        // 写单账号独立哨兵（并发 stop 不互相覆盖）覆盖非控制台信号场景
        // （self-host 同目录观察同一文件）；终端 Ctrl+C 下 self-host 也会直接
        // 收到 SIGINT，双路径收敛
        onExternalStop();
        writeAccountStopSentinel(dataRoot, account);
        armGracefulStop(`信号 ${signal}`);
    };
    const signalHandlers: Array<{ signal: NodeJS.Signals; listener: () => void }> = [
        { signal: "SIGINT", listener: () => onSignal("SIGINT") },
        { signal: "SIGTERM", listener: () => onSignal("SIGTERM") },
        { signal: "SIGBREAK", listener: () => onSignal("SIGBREAK") },
    ];
    for (const { signal, listener } of signalHandlers) {
        process.on(signal, listener);
    }
    return {
        request: () => {
            if (!stopArmed) {
                writeAccountStopSentinel(dataRoot, account);
                armGracefulStop("控制台");
            }
        },
        force: () => {
            stopArmed = true;
            killIfHung(true);
        },
        isStopping: () => stopArmed,
        dispose: () => {
            for (const { signal, listener } of signalHandlers) {
                process.off(signal, listener);
            }
            cancelSentinel();
            if (fallback !== undefined) {
                clearTimeout(fallback);
            }
        },
    };
}

/**
 * 常驻：等待自建宿主进程退出（exit / error 两路径均 resolve，去留由 self-host 决定）。
 *
 * 退出码契约：boot 进程必须把 self-host 的失败退出码透传给父进程
 * （supervisor / 容器编排），否则 supervisor 的 `EXIT_CONFIG_INVALID(78)` 免重启
 * 判定永远不命中，所有失败都被当成 code=0 正常退出。规则：
 *  - 收到停止请求（isStopping）→ 0（请求式正常退出，与崩溃区分）；
 *  - 非停止状态下异常退出（code 非 0 或被 signal 杀死）→ 透传 code（signal 无 code 时为 1）；
 *  - 非停止状态 code=0 视为 self-host 自行正常结束，保持 0；
 *  - spawn error 无退出码可透传 → 1。
 */
async function waitSelfHostExit(
    child: ChildProcess,
    dataRoot: string,
    account: string,
    isStopping: () => boolean,
    drainOutput: boolean,
): Promise<void> {
    await new Promise<void>((resolve) => {
        const exitEvent = drainOutput ? "close" : "exit";
        const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
            const graceful = isStopping();
            logger.info({ code, signal: signal ?? "none", graceful }, "自建宿主进程退出");
            recordRuntimeState(dataRoot, account, child, "exited", code);
            if (graceful) {
                process.exitCode = 0;
            } else if (code !== 0 || signal !== null) {
                process.exitCode = code ?? 1;
            }
            resolve();
        };
        child.once(exitEvent, onExit);
        child.once("error", (err) => {
            child.off(exitEvent, onExit);
            logger.error({ err }, "自建宿主进程启动失败");
            process.exitCode = 1;
            resolve();
        });
    });
}

/** 启动单个账号（自建宿主 + 常驻）。 */
export async function runSingleAccount(opts: BootOptions = {}): Promise<void> {
    const dataRoot = resolveDataRoot(opts.dataDir);
    const account = opts.qq ?? "default";
    // 边界防御前置：非法账号不触发 QQ 文件定位/下载，也不得拼出数据根之外的目录。
    // "all" 是停止哨兵保留值（写它等于全局停止），单账号启动必须拒绝。
    if (account === "all") {
        throw configError('账号 "all" 是停止哨兵保留值，拒绝启动');
    }
    const cfgDir = accountDir(dataRoot, account);
    const qq = await locateQqFiles(dataRoot, opts);
    if (qq === undefined) {
        return;
    }
    if (!ensureInstanceLockFree(cfgDir)) {
        return;
    }
    const competing = competingQqScope(dataRoot, account);
    if (competing !== undefined) {
        logger.warn(
            { account, competing },
            "账号入口可能争用同一 QQ 原生目录。切换入口前请正常停止旧实例并确认退出",
        );
    }
    const interactive = shouldEnableConsole(opts.noInteractive, opts.dataDir);
    const ignoreStdin =
        interactive || (isSupervisedChild() && process.env[CONSOLE_CHILD_ENV] === "1");
    let stop: GracefulStop | undefined;
    let restart = false;
    let stopping = false;
    let force = false;
    const shutdown = (immediate: boolean): void => {
        restart = false;
        stopping = true;
        force ||= immediate;
        if (force) {
            stop?.force();
        } else {
            stop?.request();
        }
    };
    const terminal = interactive
        ? new TerminalConsole(
              {
                  accounts: () => [account],
                  status: (uin, columns) =>
                      renderStatusPanel(readStatus(dataRoot, uin ?? account), columns),
                  start: () => "当前是单账号模式，账号已启动或正在启动。",
                  stop: () => {
                      shutdown(false);
                      return `正在停止 QQ ${account}`;
                  },
                  restart: () => {
                      if (stop === undefined || stopping) {
                          return "当前账号正在启动或关停，暂时无法重启。";
                      }
                      stop.request();
                      restart = true;
                      return `正在重启 QQ ${account}`;
                  },
                  reload: async () => "reload 仅在 supervisor 模式可用。",
                  shutdown,
              },
              dataRoot,
          )
        : undefined;
    try {
        do {
            restart = false;
            const { child } = await startSelfHost(opts, qq, cfgDir, dataRoot, ignoreStdin);
            forwardChildOutput(child, account, terminal);
            recordRuntimeState(dataRoot, account, child, "running");
            stop = installGracefulStop(child, dataRoot, account, () => {
                restart = false;
            });
            try {
                if (stopping) {
                    shutdown(force);
                }
                await waitSelfHostExit(child, dataRoot, account, stop.isStopping, interactive);
            } finally {
                stop.dispose();
                stop = undefined;
                terminal?.forgetAccount(account);
            }
        } while (restart && !stopping);
    } finally {
        terminal?.close();
    }
}
