import { basename, dirname, join } from "node:path";
import { isShuttingDown, registerShutdownHook } from "../../lifecycle/shutdown.js";
import { log } from "../../shared/boot-log.js";
import { recordQqReady } from "../../shared/qq-ready-state.js";
import { getErrorMessage } from "../../shared/type-guards.js";
import { buildLoginOpts } from "../auth/login.js";
import { requestLoginRestart } from "../auth/relogin.js";
import { attachIpcServices, createIpcActionsForCore } from "../ipc/attach.js";
import { attachOb11IpcBridge } from "../ipc/ob11-bridge.js";
import { sendLogin, sendStatus } from "../ipc/sender.js";
import { type IpcServerOptions, startIpcServer } from "../ipc/server.js";
import { startProtocols } from "../protocols/protocols.js";
import { consumeQrOnlyMarker, env, isEnvEnabled } from "../runtime/env.js";
import { HostBootError } from "../runtime/errors.js";
import { readHostConfig } from "../runtime/load-config.js";
import { resolveLoaderLogConfig, resolveLogFilePath } from "../runtime/log-config.js";
import type {
    BootstrapEnv,
    CoreLike,
    HostCoreOptions,
    KernelLike,
    PreparedHostLike,
} from "../runtime/types.js";
import { createAssemblyLifecycle } from "./assembly-lifecycle.js";
import { runListenerRecordingPhase, runProbePhase, runSmokeIfEnabled } from "./probe.js";

/**
 * kernel 数据根 / 账号目录：`paths.dataRoot` 传全局数据根、`paths.account` 传账号目录名，
 * 使 `ctx.paths.root` 是数据根（Linux 下 QQ 数据根 = `<数据根>/nt_qq`，所有账号共享，
 * 与 Windows QQ 数据目录语义一致）。`NAPUKETTO_DATA_ROOT` 缺失或不是账号目录父级时
 * 退化为「账号目录当数据根」（旧行为，Windows 不受影响）。
 */
function resolveKernelPaths(bootEnv: BootstrapEnv): { dataRoot: string; account?: string } {
    if (bootEnv.dataRoot !== "" && dirname(bootEnv.dataDir) === bootEnv.dataRoot) {
        return { dataRoot: bootEnv.dataRoot, account: basename(bootEnv.dataDir) };
    }
    return { dataRoot: bootEnv.dataDir };
}

/** NapukettoCore.create 选项（[log] 段 + env 折叠；IPC 模式关 console）。 */
function buildCoreCreateOptions(
    logCfg: ReturnType<typeof resolveLoaderLogConfig>,
    bootEnv: BootstrapEnv,
): HostCoreOptions {
    return {
        paths: resolveKernelPaths(bootEnv),
        logLevel: logCfg.levels.kernel ?? logCfg.level,
        ...(logCfg.format !== undefined ? { logFormat: logCfg.format } : {}),
        ...(logCfg.timestamp !== undefined ? { logTimestamp: logCfg.timestamp } : {}),
        ...(logCfg.colorize !== undefined ? { logColorize: logCfg.colorize } : {}),
        ...(logCfg.file !== undefined
            ? {
                  logFile: resolveLogFilePath(logCfg.file.path),
                  logFileLevel: logCfg.file.level,
              }
            : {}),
        ...(env.NAPUKETTO_QUICK_UIN !== undefined ? { account: env.NAPUKETTO_QUICK_UIN } : {}),
        // IPC 模式关 console：stdout 专用于 JSON 行协议，控制台日志并发写会
        // 撕裂协议行（「能收不能发」事故根因）；文件日志
        // logs/napuketto.log 不受影响，cli 模式 console 输出不变
        ...(isEnvEnabled(env.NAPUKETTO_IPC) ? { consoleLog: false } : {}),
    };
}

function mountIpcLogin(
    ipc: IpcServerOptions,
    core: CoreLike,
    onLogin: NonNullable<IpcServerOptions["onLogin"]>,
    startServer: boolean,
): void {
    for (const [name, handler] of createIpcActionsForCore(core)) {
        ipc.actions.set(name, handler);
    }
    ipc.onLogin = onLogin;
    if (startServer) {
        registerShutdownHook(startIpcServer(ipc), "intake");
    }
}

/** NapukettoCore 装配路径：create → attachWrapper → 登录 → 激活 → 协议 → 探测。
 * @returns 引导是否完整完成（协议服务装配成功 = true；登录失败/服务装配失败等
 *   静默收敛为 false，具体原因见 napuketto-boot.log）。 */
export async function bootstrapWithCore(
    kernel: KernelLike,
    host: PreparedHostLike,
    bootEnv: BootstrapEnv,
    appid: string,
    hostIpc?: IpcServerOptions,
): Promise<boolean> {
    const config = readHostConfig(kernel);
    const logCfg = resolveLoaderLogConfig(kernel, config);
    const { core, attach } = host.createCore(buildCoreCreateOptions(logCfg, bootEnv));

    // ⭐ IPC 模式：登录前就启动 stdin 服务端（只含 login.refreshQr 动作）。
    // 否则登录中（waiting_scan）前端刷新/control 指令堆积在 pipe 缓冲区，
    // 子进程不读 stdin → 指令不可达；同时心跳 ping（15s）提前启动，
    // 防扫码耗时超过 45s 被 driver 误判失联强杀。
    const ipc = hostIpc ?? (isEnvEnabled(env.NAPUKETTO_IPC) ? { actions: new Map() } : undefined);
    if (ipc !== undefined) {
        mountIpcLogin(ipc, core, requestLoginRestart, hostIpc === undefined);
    }
    registerShutdownHook(() => core.stop(), "intake");

    const session = attach();
    log("bootstrap: kernel 会话已装配");

    // 非 IPC 模式没有 IPC 装配面：两个挂载协作者退化为空停止函数。
    const noop = (): void => {
        // 无 IPC 通道时无需清理
    };
    const assembly = createAssemblyLifecycle({
        startProtocols: (loginResult) =>
            startProtocols(kernel, session, loginResult, config, logCfg),
        attachIpcServices: (newServices) =>
            ipc === undefined ? noop : attachIpcServices(ipc.actions, newServices),
        attachOb11IpcBridge: (newServices) =>
            ipc === undefined
                ? Promise.resolve(noop)
                : attachOb11IpcBridge(ipc.actions, newServices, config),
    });

    if (isShuttingDown()) {
        return false;
    }
    if (ipc !== undefined) {
        sendStatus("logging");
    }
    const loginResult = await core.login(
        buildLoginOpts(
            appid,
            env.NAPUKETTO_QUICK_UIN,
            consumeQrOnlyMarker(),
            () => !isShuttingDown(),
        ),
    );
    if (isShuttingDown()) {
        return false;
    }
    if (loginResult === null) {
        throw new HostBootError("LOGIN_REJECTED", "登录失败");
    }
    log(
        `bootstrap: 登录成功 uin=${loginResult.uin} uid=${loginResult.uid} nick=${loginResult.nick}`,
    );
    if (ipc !== undefined) {
        sendStatus("sessioning");
    }
    if (
        !(await assembly.mount(loginResult, async () => {
            try {
                await session.activate(loginResult, appid);
            } catch (cause) {
                throw new HostBootError("SESSION_START_FAILED", "会话启动失败", { cause });
            }
            if (!isShuttingDown()) {
                await runSmokeIfEnabled(kernel, session, loginResult);
            }
        }))
    ) {
        return false;
    }
    try {
        const globalPath = session.mediaBaseDir();
        recordQqReady({
            cfgDir: bootEnv.dataDir,
            version: bootEnv.qqVersion,
            ...(globalPath === undefined
                ? {}
                : {
                      globalPath,
                      downloadPath: join(globalPath, "FileRecv"),
                  }),
        });
    } catch (e) {
        log(`bootstrap: 无法记录已就绪构件: ${getErrorMessage(e)}`);
    }
    // listener 录制模式先挂到当前已登录会话
    runListenerRecordingPhase(session);
    // 探测模式
    runProbePhase(session);
    if (ipc !== undefined) {
        const identity = {
            uin: loginResult.uin,
            uid: loginResult.uid,
            nick: loginResult.nick ?? "",
        };
        sendLogin("logged_in", identity);
        sendStatus("ready", undefined, undefined, identity);
    }
    assembly.reportOnlineStatus();
    return true;
}
