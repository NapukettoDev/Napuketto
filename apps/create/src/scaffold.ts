/**
 * create-napuketto 脚手架核心：模板渲染 + 目标目录创建 + 文件写入。
 *
 * TOML 配置与 CLI 共用渲染器，构建时内联到脚手架入口。
 * 生成的用户项目依赖发布版的 @napuketto/cli，用户 install 后经 cli → loader
 * 自建宿主启动。
 */

import { readFileSync } from "node:fs";
import { lstat, mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises";

import path from "node:path";
import process from "node:process";
import { type RenderConfigOptions, renderConfig } from "@napuketto/cli/config-template";
import { isRecord } from "./guards.js";

/** npm registry 查询超时（毫秒；兜底链路，超时不阻塞脚手架）。 */
const REGISTRY_TIMEOUT_MS = 3000;

/** npm registry 上 @napuketto/cli 的最新版本（查询失败返回 null）。 */
async function fetchLatestCliVersion(): Promise<string | null> {
    try {
        const res = await fetch("https://registry.npmjs.org/@napuketto/cli/latest", {
            signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
        });
        if (!res.ok) {
            return null;
        }
        const json: unknown = await res.json();
        return isRecord(json) && typeof json["version"] === "string" && json["version"] !== ""
            ? json["version"]
            : null;
    } catch {
        return null;
    }
}

/**
 * 生成的用户项目所依赖的 @napuketto/cli 版本范围（自动最新版，不交互选版本）。
 * 优先级：
 *   1. 脚手架自身 package.json 的 devDependencies / dependencies["@napuketto/cli"]
 *      （发版时 changesets 升版本 + 发布改写为实际版本，模板版本自动跟随）
 *   2. npm registry 查询最新版（自身依赖缺失 / 仍是 workspace:*（发布泄漏兜底）——
 *      2026-08-16 修复：published 包曾泄漏 workspace:*，yarn create 被迫交互选版本）
 *   3. ^0.0.1（离线 / registry 查询失败兜底）
 * workspace:* 只在本地 monorepo 直跑脚手架时出现（发布后被替换为实际版本）。
 *
 * 2026-11-03 起该依赖放在 devDependencies（依赖审计整改）：脚手架只在运行时读
 * 自己的 package.json 取版本号，不需要在消费者机器上装整个 CLI（否则 `pnpm create
 * napuketto` 会先下载 95 个生产包，生成完项目再装一遍）。npm 发布时
 * devDependencies 字段仍保留在 package.json 里，读取路径不变。
 */
async function cliVersionRange(): Promise<string> {
    try {
        const parsed: unknown = JSON.parse(
            readFileSync(new URL("../package.json", import.meta.url), "utf8"),
        );
        if (isRecord(parsed)) {
            const devDependencies = parsed["devDependencies"];
            const dependencies = parsed["dependencies"];
            const range =
                (isRecord(devDependencies) ? devDependencies["@napuketto/cli"] : undefined) ??
                (isRecord(dependencies) ? dependencies["@napuketto/cli"] : undefined);
            if (typeof range === "string" && range !== "workspace:*") {
                return range;
            }
        }
    } catch {
        // package.json 缺失（异常环境）→ 走 registry 兜底
    }
    const latest = await fetchLatestCliVersion();
    if (latest !== null) {
        return `^${latest}`;
    }
    return "^0.0.1";
}

/** 默认部署文件夹名（用户交互回车缺省值）。 */
export const DEFAULT_PROJECT_NAME = "Napuketto";
export const CONFIG_FILE = "napuketto.toml";

/** 用户可用的包管理器（npm_config_user_agent 检测）。 */
export type PackageManager = "pnpm" | "yarn" | "npm";

/**
 * 由 npm_config_user_agent 检测调用方包管理器（yarn create / npm create /
 * pnpm create 都会注入该变量）。兜底 pnpm（项目生态，或直接 node 运行）。
 */
export function detectPackageManager(): PackageManager {
    // noPropertyAccessFromIndexSignature：process.env 是索引签名，必须括号访问
    const ua = process.env["npm_config_user_agent"] ?? "";
    if (ua.startsWith("yarn/")) {
        return "yarn";
    }
    if (ua.startsWith("npm/")) {
        return "npm";
    }
    return "pnpm";
}

/** Windows 下包管理器 bin 需带 .cmd 后缀（CreateProcess 不认无扩展名 shim）。 */
export function pmBin(pm: PackageManager): string {
    return process.platform === "win32" ? `${pm}.cmd` : pm;
}

/** Windows 路径非法字符（项目文件夹名校验用）。 */
const ILLEGAL_NAME = /[\\/:*?"<>|]/;

/** 脚手架生成结果。 */
export interface ScaffoldResult {
    /** 目标目录绝对路径。 */
    dir: string;
    /** 派生出的 npm 包名（小写、空格 → -）。 */
    packageName: string;
}

/** 校验文件夹名：非空、非 . / ..、不含 Windows 非法字符。 */
export function validateProjectName(raw: string): string {
    const name = raw.trim();
    if (name === "" || name === "." || name === "..") {
        throw new Error("文件夹名不能为空或为 . / ..");
    }
    if (ILLEGAL_NAME.test(name)) {
        throw new Error(`文件夹名含非法字符：${name}（不允许 \\ / : * ? " < > |）`);
    }
    return name;
}

/** 由文件夹名派生 npm 包名（小写、空格 → -）。 */
function derivePackageName(dirName: string): string {
    return dirName.toLowerCase().replace(/\s+/g, "-");
}

/** 解析目标目录绝对路径（校验名称后，基于 cwd）。 */
export function resolveTargetDir(dirName: string): string {
    return path.resolve(process.cwd(), validateProjectName(dirName));
}

/** 目标目录状态：不存在 / 空 / 非空。 */
export type DirStatus = "missing" | "empty" | "nonempty";

/** 检测目标目录状态（供交互层决定是否询问清空）。 */
export async function checkDirStatus(dir: string): Promise<DirStatus> {
    try {
        if (!(await lstat(dir)).isDirectory()) {
            throw new Error(`目标必须是普通目录：${dir}`);
        }
        return (await readdir(dir)).length === 0 ? "empty" : "nonempty";
    } catch (error) {
        if (isRecord(error) && error["code"] === "ENOENT") {
            return "missing";
        }
        throw error;
    }
}

/** 清空目录内容（保留目录本身）。 */
async function emptyDir(dir: string): Promise<void> {
    const target = await realpath(dir);
    if (path.dirname(target) !== (await realpath(process.cwd()))) {
        throw new Error(`无法清空当前目录之外的目标：${dir}`);
    }
    for (const entry of await readdir(target)) {
        await rm(path.join(target, entry), { recursive: true, force: true });
    }
}

/**
 * 生成 Napuketto 项目骨架到当前目录下的 <dirName>/。
 * 目标目录已存在且非空：overwrite=false → 抛错；overwrite=true → 清空后生成。
 * pm 为调用方包管理器：yarn 时额外生成
 * 空 yarn.lock 把用户项目隔离成独立项目——yarn install 会向上探测父目录的
 * package.json/yarn.lock，若用户父目录（如 ~）恰好有这些文件，yarn 会把生成
 * 目录误当作其 workspace 子包并报「nearest package directory doesn't seem to
 * be part of the project declared in <父目录>」。空 yarn.lock 让 yarn 把生成
 * 目录视为独立项目根（yarn 自身报错信息也建议此做法），pnpm/npm 无此问题。
 */
export async function scaffoldProject(
    dirName: string,
    overwrite = false,
    pm: PackageManager = "pnpm",
    config: RenderConfigOptions = {},
): Promise<ScaffoldResult> {
    const name = validateProjectName(dirName);
    const packageName = derivePackageName(name);
    const dir = resolveTargetDir(name);

    const toml = renderConfig(config);
    const manifest = {
        name: packageName,
        version: "0.0.1",
        private: true,
        type: "module",
        description: "Napuketto 机器人项目（Milky / Satori / OneBot 11 / KuroBridge）",
        scripts: { start: "napuketto" },
        dependencies: { "@napuketto/cli": await cliVersionRange() },
    };

    const status = await checkDirStatus(dir);
    if (status === "nonempty" && !overwrite) {
        throw new Error(`目录已存在且非空：${dir}\n请换一个文件夹名，或先清空该目录。`);
    }
    if (status === "nonempty") {
        await emptyDir(dir);
    }

    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`, {
        encoding: "utf8",
        flag: "wx",
    });
    await writeFile(path.join(dir, CONFIG_FILE), toml, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
    });

    // yarn：写空 yarn.lock 隔离成独立项目（见函数 JSDoc）。yarn install 会重写
    // 该文件为真实锁文件；空文件只用于阻断向上探测，无运行时副作用。
    if (pm === "yarn") {
        await writeFile(path.join(dir, "yarn.lock"), "", { flag: "wx" });
    }

    return { dir, packageName };
}
