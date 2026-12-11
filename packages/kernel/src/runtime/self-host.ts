import { dirname, join } from "node:path";
import { GroupApi } from "../apis/group/index.js";
import { MsgApi } from "../apis/msg/index.js";
import { kernelError, NTEventChannel } from "../infra/index.js";
import { MsgBridge } from "../native/bridge/msg-bridge.js";
import {
    createHostDiagnostics,
    type DiagnosticActionHandler,
} from "../native/probe/host-diagnostics.js";
import { probeRuntime } from "../native/probe/probe.js";
import {
    type ListenerRecordingResult,
    startListenerRecording,
} from "../native/probe/probe-listener.js";
import { activateO3MiscService, type WrapperContext } from "../native/wrapper/lifecycle.js";
import { dlopenWrapper } from "../native/wrapper/loader.js";
import { resolveSelectedQqVersion } from "../native/wrapper/wrapper-config.js";
import type { MsgListener } from "../types/index.js";
import { type CoreLoginOptions, NapukettoCore, type NapukettoCoreOptions } from "./core.js";
import { resolveSessionAccountPath } from "./core-helpers.js";
import {
    createKernelRuntime,
    type KernelRuntime,
    type KernelRuntimeOptions,
    registerSessionBridges,
} from "./lifecycle.js";
import type { LoginResult } from "./login/index.js";

interface SelfHostIdentity {
    uin: string;
    uid: string;
    nick?: string;
}

export interface SelfHostEnvironment {
    wrapperPath: string;
    qqVersion: string;
    dataDir: string;
    dataRoot: string;
}

interface SelfHostCore {
    login(options: CoreLoginOptions): Promise<LoginResult>;
    refreshQr(): boolean;
    stop(): void;
}

interface SelfHostMessageServices {
    channel: NTEventChannel<MsgListener, "Msg">;
    msgApi: MsgApi;
    groupApi: GroupApi;
    dispose(): void;
}

type SelfHostRuntime = Omit<
    KernelRuntime,
    "msgBridge" | "groupBridge" | "friendBridge" | "recentContactBridge" | "loginBridge"
> & { startServices(): void };

interface SelfHostSession {
    activate(login: SelfHostIdentity, appid: string): Promise<void>;
    mediaBaseDir(): string | undefined;
    createRuntime(login: SelfHostIdentity, logger: KernelRuntimeOptions["logger"]): SelfHostRuntime;
    createMessageServices(): SelfHostMessageServices;
    diagnostics(): ReadonlyMap<string, DiagnosticActionHandler>;
    recordListeners(): ListenerRecordingResult;
    probe(filename?: string): { hasSession: boolean; serviceCount: number };
}

export interface PreparedSelfHost {
    lifecycleVersion: 1;
    resolveAppid(): string;
    createCore(options: NapukettoCoreOptions): { core: SelfHostCore; attach(): SelfHostSession };
}

/** O3 分发须在 engine 和登录服务装配之前激活。 */
export function prepareSelfHost(env: SelfHostEnvironment): PreparedSelfHost {
    const selectedVersion = resolveSelectedQqVersion(
        env.qqVersion,
        join(dirname(env.wrapperPath), "major.node"),
    );
    const exports = dlopenWrapper(env.wrapperPath);
    if (!activateO3MiscService(exports)) {
        throw kernelError(
            "O3 事件分发不可用：缺少 NodeIO3MiscService 或监听注册方法",
            "INVALID_STATE",
        );
    }
    return {
        lifecycleVersion: 1,
        resolveAppid: () => selectedVersion.appid,
        createCore(options: NapukettoCoreOptions) {
            const core = NapukettoCore.create(options);
            return {
                core: {
                    login: (options) => core.login(options),
                    refreshQr: () => core.refreshQr(),
                    stop: () => core.stop(),
                },
                attach: () =>
                    createHostSession(
                        core,
                        core.attachWrapper(exports, { ...env, selectedVersion }),
                    ),
            };
        },
    };
}

function createHostSession(core: NapukettoCore, ctx: WrapperContext): SelfHostSession {
    return {
        async activate(login, appid) {
            const boundLogin = core.ctx.login;
            if (boundLogin?.uin !== login.uin || boundLogin.uid !== login.uid) {
                throw kernelError("会话初始化要求匹配当前登录身份", "INVALID_STATE");
            }
            await core.activateSession({ appid, timeoutMs: 20_000 });
        },
        mediaBaseDir: () => resolveSessionAccountPath(core.ctx, ctx),
        createRuntime: (login: SelfHostIdentity, logger: KernelRuntimeOptions["logger"]) =>
            createHostRuntime(ctx, login, logger),
        createMessageServices: () => createMessageServices(ctx),
        diagnostics: () =>
            createHostDiagnostics({
                session: ctx.session,
                engine: ctx.engine,
                util: ctx.exports.NodeQQNTWrapperUtil,
            }),
        recordListeners: () => startListenerRecording(ctx),
        probe: (filename?: string) => {
            const result = probeRuntime(ctx, filename);
            return {
                hasSession: result["session"] !== null && result["session"] !== undefined,
                serviceCount: Object.keys(result["services"] ?? {}).length,
            };
        },
    };
}

function requireSession(ctx: WrapperContext): NonNullable<WrapperContext["session"]> {
    if (ctx.session === null) {
        throw kernelError("session 未创建", "INVALID_STATE");
    }
    return ctx.session;
}

function createHostRuntime(
    ctx: WrapperContext,
    login: SelfHostIdentity,
    logger: KernelRuntimeOptions["logger"],
): SelfHostRuntime {
    const runtime = createKernelRuntime({
        session: requireSession(ctx),
        login: { ...login, nick: login.nick ?? "" },
        loginService: ctx.loginService,
        wrapperExports: ctx.exports,
        autoRegister: false,
        logger,
    });
    return Object.assign(runtime, {
        startServices() {
            runtime.groupCache.register();
            runtime.buddyCache.register();
            registerSessionBridges(runtime);
            runtime.msgBridge.register();
        },
    });
}

function createMessageServices(ctx: WrapperContext): SelfHostMessageServices {
    const session = requireSession(ctx);
    const channel = new NTEventChannel<MsgListener, "Msg">("Msg");
    const msgApi = new MsgApi(session);
    const groupApi = new GroupApi(session);
    const bridge = new MsgBridge(session, channel);
    bridge.register();
    return {
        channel,
        msgApi,
        groupApi,
        dispose() {
            try {
                bridge.unregister();
            } finally {
                channel.dispose();
            }
        },
    };
}
