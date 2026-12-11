/**
 * install-probe.ts：本机 QQ 安装位置探测（Windows 注册表 / 常见路径 / WSL 映射、Linux deb 扁平布局），纯定位不下载。
 * 下载 / 解包 / 缓存管线在 locate.ts，它单向依赖本模块。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";
import { cachedVersionInfo, readPackageVersion, validateQqArtifact } from "./artifact-info.js";
import { compareQqVersions, isQqVersion } from "./manifests/releases.js";
import type { QqArtifactOrigin, QqFileSource, QqInstallInfo } from "./types.js";

/** 注册表 UninstallString 查询（QQ 官方安装路径）。 */
const REG_QUERY_RE = /"([^"]+)"/;

/** Windows 盘符路径正则（`C:/...` / `C:\...`，wslMappedPath 映射用，模块级常量）。 */
const DRIVE_PATH_RE = /^([A-Za-z]):[\\/](.*)$/;

/** 注册表 UninstallString 查询（QQ 官方安装路径）。 */
function findQqViaRegistry(): string | null {
    try {
        const out = execFileSync("reg", [
            "query",
            "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ",
            "/v",
            "UninstallString",
        ]).toString();
        const m = out.match(REG_QUERY_RE);
        const exe = m?.[1];
        if (exe !== undefined) {
            // UninstallString 形如 "C:\...\uninst.exe" 或带参数
            const dir = exe.replaceAll('"', "").slice(0, exe.lastIndexOf("\\"));
            const qq = join(dir, "QQ.exe");
            if (existsSync(qq)) {
                return qq;
            }
        }
    } catch {
        // 注册表查询失败，走常见路径
    }
    return null;
}

/** 常见安装路径探测。 */
function findQqViaCommonPaths(): string | null {
    const localAppData = process.env["LOCALAPPDATA"] ?? "";
    const candidates = [
        "C:/Program Files/Tencent/QQNT/QQ.exe",
        "C:/Program Files (x86)/Tencent/QQNT/QQ.exe",
        join(localAppData, "Programs", "Tencent", "QQNT", "QQ.exe"),
    ];
    for (const p of candidates) {
        // WSL 场景：Windows 盘挂载在 /mnt/<盘符>/（如 C:\ → /mnt/c/），
        // 同一候选同时探测 Linux 侧映射路径（否则会误报「未找到 QQ.exe」）。
        const wsl = wslMappedPath(p);
        if (existsSync(wsl)) {
            return wsl;
        }
        if (existsSync(p)) {
            return p;
        }
    }
    return null;
}

/**
 * Windows 路径 → WSL 挂载路径（`C:/...` → `/mnt/c/...`；非 Linux 或非盘符路径原样）。
 * WSL 默认把 Windows 盘符挂载到 `/mnt/<小写盘符>/`，Linux 侧 `existsSync` 必须用映射路径。
 * platform 参数可注入（测试用；缺省 process.platform）。
 * ⚠️ 不用 join 拼 `/mnt/...`：测试在 Windows 跑，win32 join 会产生反斜杠；目标路径
 * 是 Linux 侧路径（WSL 挂载点），必须恒正斜杠。
 */
export function wslMappedPath(
    winPath: string,
    platform: NodeJS.Platform = process.platform,
): string {
    if (platform !== "linux") {
        return winPath;
    }
    const [, drive, rest] = DRIVE_PATH_RE.exec(winPath) ?? [];
    if (drive === undefined || rest === undefined) {
        return winPath;
    }
    return `/mnt/${drive.toLowerCase()}/${rest.replaceAll("\\", "/")}`;
}

/** 找 QQ.exe 路径。 */
export function locateQqPath(): string {
    const viaReg = findQqViaRegistry();
    if (viaReg) {
        return viaReg;
    }
    const viaCommon = findQqViaCommonPaths();
    if (viaCommon) {
        return viaCommon;
    }
    throw new Error("未找到 QQ.exe（请先安装 QQ，或通过 NAPUKETTO_QQ_PATH 指定）");
}

/** 从文件根按版本倒序选择首个完整且兼容的构件组。 */
export function resolveFromRoot(
    rootDir: string,
    source: QqFileSource,
    origin: QqArtifactOrigin = "pinned",
): QqInstallInfo {
    const versionsDir = join(rootDir, "versions");
    let latestFailure: unknown;
    for (const version of orderedVersionDirs(versionsDir)) {
        try {
            return validateQqArtifact({ ...cachedVersionInfo(rootDir, version), source, origin });
        } catch (error) {
            latestFailure ??= error;
        }
    }
    const reason =
        latestFailure instanceof Error ? `。最后版本失败原因：${latestFailure.message}` : "";
    throw new Error(`QQ 版本目录没有完整且兼容的构件组：${versionsDir}${reason}`, {
        cause: latestFailure,
    });
}

export function orderedVersionDirs(path: string): string[] {
    if (statSync(path, { throwIfNoEntry: false })?.isDirectory() !== true) {
        return [];
    }
    return readdirSync(path, { withFileTypes: true })
        .filter(
            (entry) => isQqVersion(entry.name) && (entry.isDirectory() || entry.isSymbolicLink()),
        )
        .map((entry) => entry.name)
        .sort((a, b) => compareQqVersions(b, a));
}

/** 从安装入口、安装根或固定的 wrapper.node 探测构件。 */
export function resolveQqInstall(qqPath?: string): QqInstallInfo {
    const explicit = qqPath ?? process.env["NAPUKETTO_QQ_PATH"];
    const requested = explicit || locateQqPath();
    const qq = resolve(wslMappedPath(requested));
    if (basename(qq).toLowerCase() === "wrapper.node") {
        return resolvePinnedWrapper(qq);
    }
    const root = statSync(qq, { throwIfNoEntry: false })?.isDirectory() ? qq : dirname(qq);
    const origin = explicit ? "pinned" : "installed";
    if (process.platform === "linux" && !existsSync(join(root, "versions"))) {
        return resolveFlatInstall(root, origin);
    }
    return resolveFromRoot(root, "local", origin);
}

/** Linux 官方 deb 的默认安装根（扁平布局：`<根>/qq` + `<根>/resources/app/wrapper.node`）。 */
export const LINUX_QQ_INSTALL_DIR = "/opt/QQ";

function resolvePinnedWrapper(wrapperPath: string): QqInstallInfo {
    const appDir = dirname(wrapperPath);
    const versionDir = dirname(dirname(appDir));
    const version = basename(versionDir);
    const versionsDir = dirname(versionDir);
    if (basename(versionsDir) === "versions" && isQqVersion(version)) {
        return validateQqArtifact({
            ...cachedVersionInfo(dirname(versionsDir), version),
            wrapperPath,
            source: "local",
            origin: "pinned",
        });
    }
    return resolveFlatInstall(versionDir, "pinned", wrapperPath);
}

function resolveFlatInstall(
    installDir: string,
    origin: QqArtifactOrigin,
    wrapperPath = join(installDir, "resources", "app", "wrapper.node"),
    platform = process.platform,
): QqInstallInfo {
    const version = readPackageVersion(dirname(wrapperPath));
    if (version === undefined) {
        throw new Error(`QQ 安装目录缺少版本 package.json：${dirname(wrapperPath)}`);
    }
    return validateQqArtifact(
        {
            qqPath: join(installDir, platform === "win32" ? "QQ.exe" : "qq"),
            installDir,
            version,
            wrapperPath,
            source: "local",
            origin,
        },
        platform,
        version,
    );
}

export function resolveLinuxQqInstall(installDir: string): QqInstallInfo | null {
    try {
        return resolveFlatInstall(resolve(installDir), "installed", undefined, "linux");
    } catch {
        return null;
    }
}

/**
 * L1b：Linux 本地安装探测（`NAPUKETTO_QQ_DIR` > `/opt/QQ`）。
 *
 * 只在 Linux 生效（ADR-027 起 Linux 只有 ELF 宿主；Wine 分支已删除）。
 * `installDir` / `platform` 仅测试注入（缺省读 env 与当前平台）。
 */
export function tryResolveLinuxLocalQq(
    options: { installDir?: string | undefined; platform?: NodeJS.Platform | undefined } = {},
): QqInstallInfo | null {
    const platform = options.platform ?? process.platform;
    if (platform !== "linux") {
        return null;
    }
    const installDir =
        options.installDir ?? process.env["NAPUKETTO_QQ_DIR"] ?? LINUX_QQ_INSTALL_DIR;
    return resolveLinuxQqInstall(installDir);
}
