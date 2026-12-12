import { isAbsolute, join } from "node:path";
import { env } from "./env.js";
import { ConfigError } from "./errors.js";
import type { HostConfig } from "./load-config.js";
import type { KernelLike, LogConfigLike } from "./types.js";

/** 缺省（kernel parseLogConfig 缺省值的最小面镜像；未配置/解析失败兜底）。 */
export function defaultLogConfig(): LogConfigLike {
    return {
        level: "info",
        banner: true,
        timestamp: "local",
        unboundReceive: true,
        levels: {},
    };
}

export function resolveLoaderLogConfig(kernel: KernelLike, config: HostConfig): LogConfigLike {
    if (!kernel.parseLogConfig) return defaultLogConfig();
    try {
        return kernel.parseLogConfig(config.document?.log, process.env);
    } catch (cause) {
        throw new ConfigError("主配置 log 段无效", { cause });
    }
}

/** [log.file] 相对路径展开基准（数据根：NAPUKETTO_DATA_ROOT > NAPUKETTO_DATA > CFG_DIR 父目录）。 */
function logFileBaseDir(): string {
    if (env.NAPUKETTO_DATA_ROOT !== undefined && env.NAPUKETTO_DATA_ROOT !== "") {
        return env.NAPUKETTO_DATA_ROOT;
    }
    if (env.NAPUKETTO_DATA !== undefined && env.NAPUKETTO_DATA !== "") {
        return env.NAPUKETTO_DATA;
    }
    // CFG_DIR = <数据根>/<账号>；未注入数据根时退到账号目录自身（相对路径少见场景）
    return env.NAPUKETTO_CFG_DIR !== undefined && env.NAPUKETTO_CFG_DIR !== ""
        ? join(env.NAPUKETTO_CFG_DIR, "..")
        : ".";
}

/** [log.file] path → 绝对路径。 */
export function resolveLogFilePath(path: string): string {
    return isAbsolute(path) ? path : join(logFileBaseDir(), path);
}
