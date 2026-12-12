/**
 * 主配置 store：默认值、ConfigBase 子类、模板落盘、内联/文件来源加载。
 * `CliConfigStore` 只管 napuketto.toml 的读写/校验；`loadCliConfigWithSource` 负责来源决议（内联优先）
 * 与启动快照，config 子命令只消费其导出接口。
 */
import { mkdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import process from "node:process";
import type { ConfigSchema } from "@napuketto/kernel";
import {
    CONFIG_FILE_MODE,
    ConfigBase,
    configError,
    getErrorCode,
    isRecord,
    resolveConfigPath,
    resolveDataRoot,
} from "@napuketto/kernel";
import { type ConfigSource, parseInlineConfig, readInlineConfigText } from "./inline.js";
import { validateSandboxConfigPaths } from "./sandbox.js";
import { type CliConfig, DEFAULT_NATIVE_MEDIA_PATCH, parseCliConfig } from "./schema.js";
import { renderConfig } from "./template.js";

/** 主配置默认值（dataRoot 为当前解析的数据根 = 项目根/.napuketto）。 */
export function defaultCliConfig(dataRoot: string): CliConfig {
    return {
        dataDir: dataRoot,
        autoRestart: true,
        restartDelayMs: 2000,
        nativeMediaPatch: DEFAULT_NATIVE_MEDIA_PATCH,
        accounts: [],
    };
}

/** 配置文件缺失 → 生成带注释模板（首次启动自动生成默认配置）。 */
export async function ensureConfigTemplate(path: string): Promise<boolean> {
    mkdirSync(dirname(path), { recursive: true });
    try {
        await writeFile(path, renderConfig(), {
            encoding: "utf8",
            flag: "wx",
            ...(process.platform === "win32" ? {} : { mode: CONFIG_FILE_MODE }),
        });
        return true;
    } catch (err) {
        if (isRecord(err) && err["code"] === "EEXIST") {
            return false;
        }
        throw err;
    }
}

/** 主配置 store（读/写/校验；.toml 后缀 → smol-toml 序列化）。
 * 配置文件在项目根（resolveConfigPath），dataRoot 仅作兜底与 dataDir 默认值。 */
export class CliConfigStore extends ConfigBase<CliConfig> {
    constructor(dataRoot: string) {
        super({
            path: resolveConfigPath({ dataRoot }),
            schema: { parse: parseCliConfig } satisfies ConfigSchema<CliConfig>,
            defaults: defaultCliConfig(dataRoot),
        });
    }
}

/** 只读解析配置文件，沿用 ConfigBase 的按扩展名解析与主配置校验。 */
export async function readCliConfigFile(
    path: string,
    dataRoot: string,
    env?: NodeJS.ProcessEnv,
): Promise<CliConfig> {
    let text: string;
    try {
        text = await readFile(path, "utf8");
    } catch (err) {
        const message = getErrorCode(err) === "ENOENT" ? "配置文件不存在" : "读取配置文件失败";
        throw configError(`${message}: ${path}`, { cause: err });
    }
    return new ConfigBase<CliConfig>({
        path,
        schema: { parse: (input: unknown) => parseCliConfig(input, env) },
        defaults: defaultCliConfig(dataRoot),
    }).parseText(text);
}

/** 已加载主配置（含来源；启动路径与 config validate 共用）。 */
export interface LoadedCliConfig {
    config: CliConfig;
    source: ConfigSource;
    /** file 来源的配置文件路径；inline 无文件为 undefined。 */
    path?: string;
}

/** 生效配置来源（内联优先；只解析来源，不读文件、不落模板）。 */
export type ResolvedCliConfigSource =
    | { source: "inline"; text: string }
    | { source: "file"; path: string; dataRoot: string };

/**
 * 解析生效配置来源（loadCliConfigWithSource 与 config validate 无参分支共用）：
 * 内联非空 → inline；否则按 kernel resolveConfigPath 解析文件路径，并带回数据根。
 */
export function resolveCliConfigSource(opts: { dataDir?: string } = {}): ResolvedCliConfigSource {
    const inlineText = readInlineConfigText();
    if (inlineText !== undefined) {
        return { source: "inline", text: inlineText };
    }
    const dataRoot = resolveDataRoot(opts.dataDir);
    return { source: "file", path: resolveConfigPath({ dataRoot }), dataRoot };
}

/** 仅原始文件路径用于相对路径展开，不把配置写到磁盘或命令行。 */
export function launchConfigEnv(loaded: LoadedCliConfig): Record<string, string> {
    return {
        NAPUKETTO_CONFIG_JSON: JSON.stringify(loaded.config),
        NAPUKETTO_CONFIG_ORIGIN: loaded.path ?? "",
    };
}

/**
 * 加载主配置（内联优先）：
 * NAPUKETTO_CONFIG_JSON 非空 → 内存文档校验（不读 / 不写 / 不校验任何 toml
 * 文件）；否则现行文件链路（缺失自动落模板）。校验失败两形态
 * 同为 ConfigError（exit 78），文案区别只在来源标注。
 */
export async function loadCliConfigWithSource(
    opts: { dataDir?: string } = {},
): Promise<LoadedCliConfig> {
    const resolved = resolveCliConfigSource(opts);
    if (resolved.source === "inline") {
        const config = parseInlineConfig(resolved.text, process.env);
        validateSandboxConfigPaths(config, opts.dataDir);
        return { config, source: "inline" };
    }
    await ensureConfigTemplate(resolved.path).catch((cause: unknown) => {
        throw configError(`无法检查或生成配置文件: ${resolved.path}`, { cause });
    });
    const config = await readCliConfigFile(resolved.path, resolved.dataRoot, process.env);
    validateSandboxConfigPaths(config, resolved.dataRoot);
    return { config, source: "file", path: resolved.path };
}
