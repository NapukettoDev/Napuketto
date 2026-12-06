#!/usr/bin/env node

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { styleText } from "node:util";
import { cancel, confirm, intro, log, outro, spinner, text } from "@clack/prompts";
import { type Configuration, chooseConfiguration, configurationSummary } from "./configuration.js";
import { isRecord } from "./guards.js";
import { hasDesktopSession, openConfig } from "./open-config.js";
import { isInteractive, parseArgs } from "./options.js";
import {
    CONFIG_FILE,
    checkDirStatus,
    DEFAULT_PROJECT_NAME,
    detectPackageManager,
    type PackageManager,
    pmBin,
    resolveTargetDir,
    type ScaffoldResult,
    scaffoldProject,
    validateProjectName,
} from "./scaffold.js";

const dim = (t: string): string => styleText("dim", t);
const cyan = (t: string): string => styleText("cyan", t);

const HELP = `  用法：create-napuketto [name] [选项]

    -f, --forced                   目标目录非空时强制清空并覆盖
    -y, --yes, --no-interactive    无交互执行，默认使用 full 模板
    --preset <full|docker|custom>  指定配置预设
    --qq <uin>                     custom 的 QQ 号
    --protocol <list>              custom 的协议，逗号分隔：onebot11,milky,satori,kurobridge
    --host <ip>                    custom 的监听 IP，默认 127.0.0.1
    --no-install                   仅生成文件，跳过依赖安装
    -h, --help                     显示本帮助
`;

/** 读取脚手架自身版本号（intro 显示；dist 场景 import.meta.url 指向包内）。 */
function readVersion(): string {
    try {
        const parsed: unknown = JSON.parse(
            readFileSync(new URL("../package.json", import.meta.url), "utf8"),
        );
        if (isRecord(parsed) && typeof parsed["version"] === "string") {
            return parsed["version"];
        }
        return "0.0.0";
    } catch {
        // package.json 缺失（异常环境）→ 兜底
        return "0.0.0";
    }
}

async function askProjectName(): Promise<string | undefined> {
    const name = await text({
        message: "部署文件夹名",
        placeholder: DEFAULT_PROJECT_NAME,
        defaultValue: DEFAULT_PROJECT_NAME,
        validate: (input: string | undefined) => {
            if (input === undefined || input.trim() === "") {
                return undefined;
            }
            try {
                validateProjectName(input);
                return undefined;
            } catch (err) {
                return err instanceof Error ? err.message : String(err);
            }
        },
    });
    return typeof name === "string" ? name.trim() || DEFAULT_PROJECT_NAME : undefined;
}

function brandColor(pm: PackageManager): (text: string) => string {
    switch (pm) {
        case "pnpm":
            return (t) => styleText(["bold", "yellow"], t);
        case "yarn":
            return (t) => styleText(["bold", "blue"], t);
        case "npm":
            return (t) => styleText(["bold", "red"], t);
    }
}

/**
 * 生成后的项目骨架文件树（提升完成感，dim 树枝 + 品牌色勾）。
 * yarn 时多一项空 yarn.lock（隔离独立项目，见 scaffold.ts 注释），树枝符按是否
 * 含该文件调整（末项用 └──，其余用 ├──）。
 */
function renderTree(dirName: string, brand: (t: string) => string, pm: PackageManager): string {
    const hasLock = pm === "yarn";
    const tomlBranch = hasLock ? "  ├── " : "  └── ";
    const lines = [
        brand("✓") + dim(" 生成的文件："),
        dim(`  ${dirName}/`),
        dim("  ├── ") + cyan("package.json"),
        dim(tomlBranch) + cyan(CONFIG_FILE),
    ];
    if (hasLock) {
        lines.push(dim("  └── ") + cyan("yarn.lock") + dim("  # 空：隔离独立项目"));
    }
    return lines.join("\n");
}

/**
 * 去掉 NODE_OPTIONS 里 yarn dlx 注入的 PnP 加载器条目（--require/--import 后跟
 * .pnp.cjs / .pnp.loader.mjs 路径），其余选项原样保留。
 *
 * 背景：`yarn create napuketto` 实为 `yarn dlx`，脚手架本身跑在临时 PnP
 * 项目里，其 PnP 钩子经 NODE_OPTIONS 注入进程环境。install 子进程若继承该变量，
 * corepack 解析 yarn 版本时 `require("corepack/package.json")` 会被 PnP 拦截，
 * 报「tried to access corepack, but it isn't declared in your dependencies」。
 * 生成的用户项目与脚手架的 PnP 上下文无关，剥掉即可恢复标准 Node 解析。
 */
function subprocessEnv(): NodeJS.ProcessEnv {
    const env = { ...process.env };
    const nodeOptions = env["NODE_OPTIONS"];
    if (nodeOptions !== undefined) {
        // 逐个剥掉 PnP 加载器条目（路径含空格时 Yarn 不生成，\S* 足够）
        const cleaned = nodeOptions
            .replace(/(?:^|\s)--(?:require|import)(?:=|\s+)\S*\.pnp\.(?:cjs|loader\.mjs)/g, "")
            .replace(/\s{2,}/g, " ")
            .trim();
        if (cleaned !== nodeOptions) {
            if (cleaned === "") {
                delete env["NODE_OPTIONS"];
            } else {
                env["NODE_OPTIONS"] = cleaned;
            }
        }
    }
    return env;
}

function runInstall(pm: PackageManager, cwd: string, interactive: boolean): Promise<number> {
    return new Promise((resolve) => {
        const shell = process.platform === "win32";
        const bin = pmBin(pm);
        const env = subprocessEnv();
        if (!interactive) {
            env["COREPACK_ENABLE_DOWNLOAD_PROMPT"] = "0";
        }
        if (pm === "yarn") {
            // Yarn 在 CI 中默认要求锁文件不变，首次安装需要填充生成的空锁文件。
            env["YARN_ENABLE_IMMUTABLE_INSTALLS"] = "false";
        }
        // Windows 的 .cmd shim 由 cmd.exe 执行，命令仅由包管理器和固定参数拼接。
        const child = spawn(shell ? `${bin} install` : bin, shell ? [] : ["install"], {
            cwd,
            env,
            stdio: [interactive ? "inherit" : "ignore", "inherit", "inherit"],
            windowsHide: !interactive,
            shell,
        });
        child.once("error", () => resolve(1));
        child.once("exit", (code) => resolve(code ?? 1));
    });
}

async function confirmOverwrite(
    dirName: string,
    forced: boolean,
    interactive: boolean,
): Promise<boolean | undefined> {
    const targetDir = resolveTargetDir(dirName);
    if ((await checkDirStatus(targetDir)) !== "nonempty" || forced) {
        return forced;
    }
    if (!interactive) {
        throw new Error(`目录已存在且非空：${targetDir}\n请换一个目录名，或使用 -f 确认清空。`);
    }
    const accepted = await confirm({
        message: `目录 "${dirName}" 已存在且非空，移除现有文件并继续？`,
        initialValue: false,
    });
    return accepted === true ? true : undefined;
}

async function installDeps(
    pm: PackageManager,
    result: ScaffoldResult,
    interactive: boolean,
): Promise<boolean> {
    const color = brandColor(pm);
    log.info(`正在安装依赖（${color(pm)} install）...`);
    const installCode = await runInstall(pm, result.dir, interactive);
    if (installCode === 0) {
        return true;
    }
    log.error(`依赖安装失败（退出码 ${installCode}）。请手动执行：`);
    log.message(`请在生成的目录中运行：${result.dir}`);
    log.step(color(`${pm} install`));
    outro("创建失败，请手动安装后重试。");
    process.exitCode = 1;
    return false;
}

async function generateProject(
    dirName: string,
    overwrite: boolean,
    pm: PackageManager,
    config: Configuration,
    interactive: boolean,
): Promise<ScaffoldResult> {
    const progress = interactive ? spinner() : undefined;
    progress?.start(`正在生成项目骨架 ${dirName} ...`);
    try {
        const renderOptions =
            config.preset === "custom"
                ? { preset: config.preset, accounts: [config.account] }
                : { preset: config.preset };
        const result = await scaffoldProject(dirName, overwrite, pm, renderOptions);
        progress?.stop(`项目骨架已生成：${dirName}`);
        return result;
    } catch (error) {
        progress?.error("生成项目骨架失败。");
        throw error;
    }
}

function showNextSteps(pm: PackageManager, config: Configuration, noInstall: boolean): void {
    const brand = brandColor(pm);
    if (config.preset !== "custom") {
        log.message(`请编辑 ${CONFIG_FILE}，在 [[accounts]] 中填写真实 QQ 号并检查协议设置。`);
    }
    log.message("在生成的目录中运行：");
    if (noInstall) {
        log.step(brand(`${pm} install`));
    }
    log.step(brand(`${pm} start`));
    log.info("首次启动时，若本机未安装 QQ NT 且没有缓存，将自动下载并缓存所需组件。");
}

async function offerToOpenConfig(dir: string): Promise<void> {
    const accepted = await confirm({
        message: `用系统编辑器打开 ${CONFIG_FILE}？`,
        initialValue: false,
    });
    if (accepted !== true) {
        return;
    }
    const file = join(dir, CONFIG_FILE);
    if (!(await openConfig(file))) {
        log.warn(`无法自动打开配置，请手动编辑：${file}`);
    }
}

async function main(): Promise<void> {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        console.log(HELP);
        return;
    }

    const interactive = isInteractive(opts);
    const pm = detectPackageManager();
    const brand = brandColor(pm);
    intro(brand(`create-napuketto  v${readVersion()}`));

    const name = opts.name ?? (interactive ? await askProjectName() : DEFAULT_PROJECT_NAME);
    if (name === undefined) {
        cancel("操作已取消");
        return;
    }
    const dirName = validateProjectName(name);
    const overwrite = await confirmOverwrite(dirName, opts.forced, interactive);
    if (overwrite === undefined) {
        cancel("操作已取消，目录内容未改动。");
        return;
    }
    const config = await chooseConfiguration(opts, interactive);
    if (config === undefined) {
        cancel("操作已取消");
        return;
    }

    const result = await generateProject(dirName, overwrite, pm, config, interactive);
    log.message(renderTree(dirName, brand, pm));
    log.success(`位置：${result.dir}`);
    log.message(configurationSummary(config));

    if (!opts.noInstall && !(await installDeps(pm, result, interactive))) {
        return;
    }
    showNextSteps(pm, config, opts.noInstall);
    if (interactive && config.preset !== "custom" && hasDesktopSession()) {
        await offerToOpenConfig(result.dir);
    }

    outro("完成。");
}

main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    log.error(`创建失败：${message}`);
    process.exitCode = 1;
});
