import { join } from "node:path";
import { isShuttingDown, requestShutdown } from "../../lifecycle/shutdown.js";
import { log } from "../../shared/boot-log.js";
import { getErrorMessage } from "../../shared/type-guards.js";
import { env } from "../runtime/env.js";
import {
    localMediaBaseDir,
    type ProtocolSections,
    parseProtocolSeed,
} from "../runtime/load-config.js";
import type {
    AdapterCoreModuleLike,
    AdapterLifecycleLike,
    KurobridgeModuleLike,
    MilkyModuleLike,
    NetworkModuleLike,
    Ob11ModuleLike,
    SatoriModuleLike,
} from "../runtime/protocol-types.js";
import type { KernelServices } from "./kernel-services.js";

/** 可选协议 adapter 生命周期最小面（start/stop；= protocol-types 的同一契约）。 */
export type AdapterHandle = AdapterLifecycleLike;

/** 可选协议装配的公共依赖（广播器 / 配置框架 / seed 来源 / kernel 服务）。 */
interface OptionalAssemblyDeps {
    mediaBaseDir: string | undefined;
    network: NetworkModuleLike;
    adapterCore: AdapterCoreModuleLike;
    cfgFile: string;
    services: KernelServices;
}

interface Ob11AssemblyInput extends OptionalAssemblyDeps {
    adapter: Ob11ModuleLike;
    section: ProtocolSections["sections"]["onebot11"];
}

function createOb11(input: Ob11AssemblyInput): AdapterHandle {
    const { adapter, adapterCore, cfgFile, network, section, services, mediaBaseDir } = input;
    const ob11Config = new adapterCore.ProtocolConfig({
        path: cfgFile,
        schema: adapter.ob11ConfigSchema,
        defaults: adapter.ob11ConfigSchema.parse({}),
        seed: parseProtocolSeed("onebot11", adapter.ob11ConfigSchema, section),
    });
    return new adapter.NapukettoOneBot11Adapter({
        config: ob11Config,
        localMediaBaseDir: localMediaBaseDir(cfgFile, env.NAPUKETTO_DATA ?? env.NAPUKETTO_CFG_DIR),
        broadcaster: new network.EventBroadcaster(),
        msgChannel: services.channel,
        groupChannel: services.groupChannel,
        friendChannel: services.friendChannel,
        buddyCacheEvents: services.buddyCache?.events,
        logger: services.calibLogger,
        msgApi: services.msgApi,
        groupApi: services.groupApi,
        groupNotifyApi: services.groupNotifyApi,
        friendApi: services.friendApi,
        ticketApi: services.ticketApi,
        richMediaApi: services.richMediaApi,
        flashTransferApi: services.flashTransferApi,
        profileApi: services.profileApi,
        profileLikeApi: services.profileLikeApi,
        webApi: services.webApi,
        self: services.self,
        system: {
            appVersion: env.NAPUKETTO_QQ_VERSION || "unknown",
            cleanCache: async () => {
                const paths = new services.kernel.PathWrapper({
                    dataRoot: env.NAPUKETTO_DATA,
                    account: services.self.uin,
                });
                paths.clearCache();
            },
            cacheDir: join(env.NAPUKETTO_CFG_DIR || ".", "cache"),
            ...(mediaBaseDir !== undefined ? { mediaBaseDir } : {}),
            exit: async () => {
                log("bootstrap: bot_exit 触发，退出 QQ 主进程");
                void requestShutdown("OB11 进程控制请求");
            },
            restart: async () => {
                log("bootstrap: set_restart 触发，退出 QQ 主进程（由 launcher 重启）");
                void requestShutdown("OB11 进程控制请求");
            },
        },
        groupCache: services.groupCache,
    });
}

/** Satori 装配依赖。 */
interface SatoriAssemblyInput extends OptionalAssemblyDeps {
    satoriAdapter: SatoriModuleLike;
    section: ProtocolSections["sections"]["satori"];
}

function createSatori(input: SatoriAssemblyInput): AdapterHandle {
    const { section, services } = input;
    const broadcaster = new input.network.EventBroadcaster();
    // cacheDir 缺省：落账号目录 cache（与 OB11 download_file 同目录）
    let cacheDir = join(env.NAPUKETTO_CFG_DIR || ".", "cache");
    const configuredCacheDir = section["cacheDir"];
    if (typeof configuredCacheDir === "string" && configuredCacheDir !== "") {
        cacheDir = configuredCacheDir;
    }
    cacheDir =
        services.kernel.resolveSandboxWritePath?.(cacheDir, "accounts.satori.cacheDir") ?? cacheDir;
    const config = new input.adapterCore.ProtocolConfig({
        path: input.cfgFile,
        schema: input.satoriAdapter.satoriConfigSchema,
        defaults: input.satoriAdapter.satoriConfigSchema.parse({}),
        seed: parseProtocolSeed("satori", input.satoriAdapter.satoriConfigSchema, section),
    });
    return new input.satoriAdapter.NapukettoSatoriAdapter({
        config,
        broadcaster,
        msgChannel: services.channel,
        msgApi: services.msgApi,
        groupApi: services.groupApi,
        groupNotifyApi: services.groupNotifyApi,
        friendApi: services.friendApi,
        profileApi: services.profileApi,
        self: services.self,
        cacheDir,
        mediaBaseDir: input.mediaBaseDir,
        localMediaBaseDir: localMediaBaseDir(
            input.cfgFile,
            env.NAPUKETTO_DATA ?? env.NAPUKETTO_CFG_DIR,
        ),
        groupCache: services.groupCache,
    });
}

/** Kurobridge 装配依赖（段非空才调用）。 */
interface KurobridgeAssemblyInput extends OptionalAssemblyDeps {
    kurobridgeAdapter: KurobridgeModuleLike;
    section: ProtocolSections["sections"]["kurobridge"];
}

/**
 * 装配 Kurobridge：**仅当账号段非空才装配**（url 必填，空段
 * parse 会炸；「段存在即启用、不写不启用」）。作为 WS 客户端连入 KuroBridge 服务端
 * （kurobridge-ws），段内协议配置经 zod 校验作 seed。
 */
function createKurobridge(input: KurobridgeAssemblyInput): AdapterHandle {
    const { section, services } = input;
    const config = new input.adapterCore.ProtocolConfig({
        path: input.cfgFile,
        schema: input.kurobridgeAdapter.kurobridgeConfigSchema,
        defaults: input.kurobridgeAdapter.kurobridgeConfigDefaults(),
        seed: parseProtocolSeed(
            "kurobridge",
            input.kurobridgeAdapter.kurobridgeConfigSchema,
            section,
        ),
    });
    return new input.kurobridgeAdapter.NapukettoKurobridgeAdapter({
        config,
        msgChannel: services.channel,
        msgApi: services.msgApi,
        self: services.self,
        // 接收行绑定过滤：握手/绑定表更新时填充，未绑定频道的
        // 接收行按 [log].unboundReceive 决定是否打印
        receiveFilter: services.receiveFilter,
        // 连接生命周期 / 握手被拒等日志（pino 实例，最小面）
        logger: services.logger,
    });
}

/** Milky 装配依赖（段非空才调用）。 */
interface MilkyAssemblyInput extends OptionalAssemblyDeps {
    milkyAdapter: MilkyModuleLike;
    section: ProtocolSections["sections"]["milky"];
}

/**
 * 装配 Milky：段 enabled=true 才生效（enabled 缺省 false =
 * 空转不占端口）。单端口 HTTP（/api + /event SSE/WS）+ WebHook。
 */
function createMilky(input: MilkyAssemblyInput): AdapterHandle {
    const { section, services } = input;
    const broadcaster = new input.network.EventBroadcaster();
    const config = new input.adapterCore.ProtocolConfig({
        path: input.cfgFile,
        schema: input.milkyAdapter.milkyConfigSchema,
        defaults: input.milkyAdapter.milkyConfigSchema.parse({}),
        seed: parseProtocolSeed("milky", input.milkyAdapter.milkyConfigSchema, section),
    });
    return new input.milkyAdapter.NapukettoMilkyAdapter({
        config,
        broadcaster,
        msgChannel: services.channel,
        // 事件通道：群请求/邀请（Group/onGroupNotifiesUpdated）+ 好友申请
        groupChannel: services.groupChannel,
        buddyChannel: services.friendChannel,
        // RecentContact（peer_pin）+ Login（bot_offline）通道
        recentContactChannel: services.recentContactChannel,
        loginChannel: services.loginChannel,
        msgApi: services.msgApi,
        groupApi: services.groupApi,
        friendApi: services.friendApi,
        profileApi: services.profileApi,
        // 表态/票据/精华/群通知/群文件等扩展面依赖
        profileLikeApi: services.profileLikeApi,
        ticketApi: services.ticketApi,
        webApi: services.webApi,
        groupNotifyApi: services.groupNotifyApi,
        richMediaApi: services.richMediaApi,
        flashTransferApi: services.flashTransferApi,
        recentContactApi: services.recentContactApi,
        self: services.self,
        groupCache: services.groupCache,
        qqVersion: env.NAPUKETTO_QQ_VERSION || "unknown",
        // 发送远程媒体 URI 的下载缓存目录（与 OB11 download_file 同目录）
        mediaDir: join(env.NAPUKETTO_CFG_DIR || ".", "cache"),
        localMediaBaseDir: localMediaBaseDir(
            input.cfgFile,
            env.NAPUKETTO_DATA ?? env.NAPUKETTO_CFG_DIR,
        ),
        logger: services.calibLogger,
    });
}

/** 可选协议子模块（undefined = 段为空，未加载）。 */
export interface OptionalModules {
    onebot11: Ob11ModuleLike | undefined;
    satori: SatoriModuleLike | undefined;
    kurobridge: KurobridgeModuleLike | undefined;
    milky: MilkyModuleLike | undefined;
}

/** 停止动作相互独立，某个传输异常或挂起时其他协议也会尝试退出。 */
export async function stopAdapters(adapters: AdapterHandle[]): Promise<void> {
    await Promise.all(
        adapters
            .splice(0)
            .reverse()
            .map(async (adapter) => {
                try {
                    await adapter.stop();
                } catch (err) {
                    log(`bootstrap: 协议关停失败: ${getErrorMessage(err)}`);
                }
            }),
    );
}

/** 启动单个 adapter（关停窗口内不启动；启动期间进入关停则立刻回收）。 */
async function startAdapter(
    adapters: AdapterHandle[],
    adapter: AdapterHandle,
    name: string,
): Promise<void> {
    if (isShuttingDown()) {
        return;
    }
    adapters.push(adapter);
    await adapter.start();
    log(`bootstrap: ${name} adapter started`);
    if (isShuttingDown()) {
        await stopAdapters([adapter]);
    }
}

/** 按配置顺序启动可选协议，启动失败时共享列表仍保留已构造的实例。 */
export async function assembleOptionalProtocols(
    deps: OptionalAssemblyDeps,
    sections: ProtocolSections["sections"],
    modules: OptionalModules,
    adapters: AdapterHandle[],
): Promise<void> {
    if (modules.onebot11 !== undefined && !isShuttingDown()) {
        await startAdapter(
            adapters,
            createOb11({ ...deps, adapter: modules.onebot11, section: sections.onebot11 }),
            "onebot11",
        );
    }
    if (modules.satori !== undefined && !isShuttingDown()) {
        await startAdapter(
            adapters,
            createSatori({
                ...deps,
                satoriAdapter: modules.satori,
                section: sections.satori,
            }),
            "satori",
        );
    }
    if (modules.kurobridge !== undefined && !isShuttingDown()) {
        await startAdapter(
            adapters,
            createKurobridge({
                ...deps,
                kurobridgeAdapter: modules.kurobridge,
                section: sections.kurobridge,
            }),
            "kurobridge",
        );
    }
    if (modules.milky !== undefined && !isShuttingDown()) {
        await startAdapter(
            adapters,
            createMilky({
                ...deps,
                milkyAdapter: modules.milky,
                section: sections.milky,
            }),
            "milky",
        );
    }
}
