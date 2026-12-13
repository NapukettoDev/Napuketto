import { isShuttingDown, registerShutdownHook, runShutdownHook } from "../../lifecycle/shutdown.js";
import { log, logFatal } from "../../shared/boot-log.js";
import { getErrorMessage } from "../../shared/type-guards.js";
import { env, isEnvEnabled } from "../runtime/env.js";
import { isConfigError } from "../runtime/errors.js";
import {
    type HostConfig,
    type ProtocolSections,
    protocolSections,
} from "../runtime/load-config.js";
import {
    isAdapterCoreModule,
    isKurobridgeModule,
    isMilkyModule,
    isOb11Module,
    isSatoriModule,
} from "../runtime/module-guards.js";
import {
    hasSection,
    importNetworkModule,
    importOptionalModule,
    importSubpathModule,
} from "../runtime/module-loader.js";
import type {
    HostSessionLike,
    KernelLike,
    LogConfigLike,
    LoginResultLike,
} from "../runtime/types.js";
import { createKernelServices, type KernelServices } from "./kernel-services.js";
import {
    type AdapterHandle,
    assembleOptionalProtocols,
    type OptionalModules,
    stopAdapters,
} from "./optional.js";

/** 所有协议先完成模块加载与导出检查，再依次启动。启动失败时回收本次装配的全部实例。 */
export async function assembleNetworkProtocols(
    services: KernelServices,
    { cfgFile, sections }: ProtocolSections,
): Promise<() => Promise<void>> {
    const activeAdapters: AdapterHandle[] = [];
    let stopping: Promise<void> | undefined;
    const stop = () => (stopping ??= stopAdapters(activeAdapters));
    const adapterEntry = env.NAPUKETTO_ADAPTER_ENTRY;
    const networkEntry = env.NAPUKETTO_NETWORK_ENTRY;
    if (!Object.values(sections).some(hasSection)) {
        return stop;
    }
    if (!adapterEntry || !networkEntry) {
        log("bootstrap: NAPUKETTO_ADAPTER_ENTRY/NETWORK_ENTRY 未设置，跳过协议装配");
        return stop;
    }
    const unregisterShutdown = registerShutdownHook(stop, "protocols");
    try {
        const network = await importNetworkModule(networkEntry);
        const adapterCore = await importSubpathModule(adapterEntry, "core", isAdapterCoreModule);
        const modules: OptionalModules = {
            onebot11: await importOptionalModule(
                adapterEntry,
                "onebot11",
                sections.onebot11,
                isOb11Module,
            ),
            satori: await importOptionalModule(
                adapterEntry,
                "satori",
                sections.satori,
                isSatoriModule,
            ),
            kurobridge: await importOptionalModule(
                adapterEntry,
                "kurobridge",
                sections.kurobridge,
                isKurobridgeModule,
            ),
            milky: await importOptionalModule(adapterEntry, "milky", sections.milky, isMilkyModule),
        };

        const mediaBaseDir =
            modules.onebot11 || modules.satori ? services.mediaBaseDir() : undefined;
        await assembleOptionalProtocols(
            { network, adapterCore, cfgFile, services, mediaBaseDir },
            sections,
            modules,
            activeAdapters,
        );
        return stop;
    } catch (e) {
        await runShutdownHook(stop, "protocols");
        throw e;
    } finally {
        unregisterShutdown();
    }
}

/** IPC 动作桥独立挂载。网络协议装配失败时释放 kernel 服务，配置错误继续上抛。 */
export async function startProtocols(
    kernel: KernelLike,
    session: HostSessionLike,
    loginResult: LoginResultLike,
    config: HostConfig,
    logCfg?: LogConfigLike,
): Promise<KernelServices | null> {
    const selected = protocolSections(config, loginResult.uin);
    const services = createKernelServices(kernel, session, loginResult, logCfg);
    if (isShuttingDown()) {
        services.dispose();
        return null;
    }
    if (isEnvEnabled(env.NAPUKETTO_IPC)) {
        log("bootstrap: IPC 模式，跳过网络协议装配");
        return services;
    }
    const unregister = registerShutdownHook(() => services.dispose());
    try {
        services.stopAdapters = await assembleNetworkProtocols(services, selected);
    } catch (e) {
        services.dispose();
        // 配置校验失败重抛（ConfigError 契约）：沿 bootstrap 链传给
        // self-host 以 78 退出（宿主免重启），由 exitOnBootstrapError 统一输出原因；
        // 其余装配失败仍收敛为 null 判引导失败——此处先落 file + stderr 留痕，
        // 否则 Docker 只看到 code=1 却没有任何错误。
        if (isConfigError(e)) {
            throw e;
        }
        logFatal(`bootstrap: 协议装配失败: ${getErrorMessage(e)}`);
        return null;
    } finally {
        unregister();
    }
    return services;
}
