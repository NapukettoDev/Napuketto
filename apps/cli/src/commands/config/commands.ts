/**
 * cli config 子命令：init / list / apply / validate / token（全局单配置文件 `<项目根>/napuketto.toml`，
 * 一个 QQ 账号一个 [[accounts]] 段、协议段嵌在账号内；TOML + smol-toml，本机配置不入库）。
 * 路径解析见 kernel `resolveConfigPath`（NAPUKETTO_CONFIG 显式 > 项目根探测 > 数据根兜底）。
 */
import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { mkdirSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import process from "node:process";
import {
    errorMessage,
    isRecord,
    kernelError,
    parseToml,
    resolveDataRoot,
    stringifyToml,
} from "@napuketto/kernel";
import { type ConfigSource, parseInlineConfig } from "../../config/inline.js";
import { validateProtocolSections } from "../../config/protocol-validate.js";
import { validateSandboxConfigPaths } from "../../config/sandbox.js";
import { parseCliConfig } from "../../config/schema.js";
import {
    CliConfigStore,
    ensureConfigTemplate,
    readCliConfigFile,
    resolveCliConfigSource,
} from "../../config/store.js";
import { configOutputRecord } from "../../config/wizard/preview.js";
import { logger } from "../../logger.js";

export function generateConfigToken(): string {
    return randomBytes(24).toString("base64url");
}

export function cmdConfigToken(): void {
    process.stdout.write(`${generateConfigToken()}\n`);
}

/** 配置命令选项（`--show-secrets` 仅影响 stdout，不影响落盘）。 */
export interface ConfigOutputOptions {
    dataDir?: string;
    /** true = stdout 输出明文敏感字段；缺省 false（脱敏）。 */
    showSecrets?: boolean;
}

/** config init：生成全局 TOML 配置文件（项目根）+ 数据根目录。
 * 文件不存在 → 写带注释模板并输出模板内容；已存在 → 跳过且不向 stdout 输出原文件，
 * 避免无意把用户配置里的真实 token 打印到终端或 CI 日志。 */
export async function cmdConfigInit(opts: { dataDir?: string }): Promise<void> {
    const dataRoot = resolveDataRoot(opts.dataDir);
    mkdirSync(dataRoot, { recursive: true });
    const store = new CliConfigStore(dataRoot);
    const created = await ensureConfigTemplate(store.path);
    logger.info({ dataRoot }, "数据根");
    if (created) {
        const raw = await readFile(store.path, "utf8");
        logger.info({ path: store.path }, "全局配置已生成（请编辑 accounts 段填入 QQ 号）");
        // 新建模板不含真实凭据，原样输出到 stdout 便于脚本消费
        process.stdout.write(raw);
    } else {
        logger.info({ path: store.path }, "全局配置已存在（跳过生成，避免覆盖用户配置）");
    }
}

/** config list：列出全局配置与各账号目录（stdout 敏感字段默认脱敏）。 */
export async function cmdConfigList(opts: ConfigOutputOptions): Promise<void> {
    const dataRoot = resolveDataRoot(opts.dataDir);
    const store = new CliConfigStore(dataRoot);
    const config = await store.load();
    logger.info({ dataRoot }, "数据根");
    logger.info({ path: store.path }, "全局配置");
    process.stdout.write(`${stringifyToml(configOutputRecord(config, opts.showSecrets))}\n`);
    // 账号目录（数据根下的子目录）
    let entries: Dirent[];
    try {
        entries = readdirSync(dataRoot, { withFileTypes: true });
    } catch {
        entries = [];
    }
    for (const entry of entries) {
        if (entry.isDirectory()) {
            printAccountConfig(entry.name, dataRoot);
        }
    }
}

/** 打印账号 config 目录文件清单。 */
function printAccountConfig(account: string, dataRoot: string): void {
    const configDir = join(dataRoot, account, "config");
    let files: string[] = [];
    try {
        files = readdirSync(configDir).filter((f) => f.endsWith(".json") || f.endsWith(".toml"));
    } catch {
        files = [];
    }
    let fileList = "（未初始化）";
    if (files.length > 0) {
        fileList = files.join(", ");
    }
    // 注意：字段名用 account 而非 name——name 是 pino 保留键（logger name），
    // 会被 pretty 渲染成 `(name/pid)` 元数据头而非普通字段。
    logger.info({ account, files: fileList }, "账号配置");
}

/** 解析外部配置文本（按扩展名推断 TOML/JSON，语法错误统一 INVALID_PARAM）。 */
function parseExternalConfig(file: string, rawText: string): unknown {
    const format = extname(file).toLowerCase() === ".toml" ? "TOML" : "JSON";
    try {
        const parsed: unknown = format === "TOML" ? parseToml(rawText) : JSON.parse(rawText);
        return parsed;
    } catch (err) {
        throw kernelError(`外部配置 ${file} 不是合法 ${format}`, "INVALID_PARAM", { cause: err });
    }
}

/** config apply：应用外部配置（顶层覆盖合并、主配置 + 协议段校验后写回全局配置）。 */
export async function cmdConfigApply(file: string, opts: ConfigOutputOptions): Promise<void> {
    const dataRoot = resolveDataRoot(opts.dataDir);
    const store = new CliConfigStore(dataRoot);
    const existing = await store.load();
    let rawText: string;
    try {
        rawText = await readFile(file, "utf8");
    } catch (err) {
        const message = errorMessage(err);
        throw kernelError(`读取外部配置失败 ${file}: ${message}`, "INVALID_PARAM", { cause: err });
    }
    const partial = parseExternalConfig(file, rawText);
    if (!isRecord(partial)) {
        throw kernelError("外部配置必须是对象", "INVALID_PARAM");
    }
    const merged: Record<string, unknown> = { ...existing, ...partial };
    const next = parseCliConfig(merged);
    validateSandboxConfigPaths(next, dataRoot);
    // 与 config validate 同口径：非法协议段不得写入主配置（否则「apply 通过、启动 78」）
    await validateProtocolSections(next);
    await store.save(next);
    logger.info({ path: store.path }, "全局配置已更新");
    // TOML 内容为功能输出（机器可读），保持原样 stdout，不做日志包装；凭据默认脱敏
    process.stdout.write(`${stringifyToml(configOutputRecord(next, opts.showSecrets))}\n`);
}

/**
 * 校验配置文件（与运行时同构：ConfigBase.parseText 反序列化 + 主配置校验，
 * 再补协议段 zod 校验；报错文案含路径且与 loadCliConfig 主路径逐字一致）。
 */
async function validateConfigFile(path: string, dataRoot: string): Promise<void> {
    const config = await readCliConfigFile(path, dataRoot);
    validateSandboxConfigPaths(config, dataRoot);
    await validateProtocolSections(config);
}

/** config validate 选项（--config / --config-json 二选一；无参 = 校验生效配置）。 */
export interface ConfigValidateOptions {
    /** undefined = 未指定（与 --config-json 互斥）。 */
    configPath?: string | undefined;
    /** undefined = 未指定（与 --config-path 互斥）。 */
    configJson?: string | undefined;
    dataDir?: string;
}

/** config validate 结果（stdout 单行摘要由 cli/program.ts 渲染；测试断言返回值）。 */
export interface ConfigValidateResult {
    source: ConfigSource;
    /** file 来源的配置路径（inline 为 undefined）。 */
    path?: string;
}

/**
 * config validate：校验配置（exit 0 = 合法；exit 78 = 校验失败，ConfigError 一族；
 * --config 与 --config-json 同给 = 用法错误，exit 1）。纯只读——文件形态不落模板
 * （无参形态文件缺失按配置缺失报 78），不触碰数据目录。
 */
export async function cmdConfigValidate(
    opts: ConfigValidateOptions,
): Promise<ConfigValidateResult> {
    const { configPath, configJson } = opts;
    if (configPath !== undefined && configJson !== undefined) {
        throw kernelError("config validate：--config 与 --config-json 只能二选一", "INVALID_PARAM");
    }
    if (configJson !== undefined) {
        const config = parseInlineConfig(configJson);
        validateSandboxConfigPaths(config, opts.dataDir);
        await validateProtocolSections(config);
        return { source: "inline" };
    }
    if (configPath !== undefined) {
        await validateConfigFile(configPath, resolveDataRoot(opts.dataDir));
        return { source: "file", path: configPath };
    }
    // 无参：校验当前生效配置（内联优先；文件缺失按配置缺失报 78，不落模板）
    const resolved = resolveCliConfigSource(opts);
    if (resolved.source === "inline") {
        const config = parseInlineConfig(resolved.text);
        validateSandboxConfigPaths(config, opts.dataDir);
        await validateProtocolSections(config);
        return { source: "inline" };
    }
    await validateConfigFile(resolved.path, resolved.dataRoot);
    return { source: "file", path: resolved.path };
}
