/**
 * seven-zip.ts：7-Zip 定位 / 获取 / 执行的唯一实现（探测顺序 NAPUKETTO_7Z_PATH > 内置资产 > 系统 PATH）。
 * ⚠️ manifests/seven-zip.ts 不能并入：它被 tooling 脚本用 node 直接执行，受零相对 import 红线约束。
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { chmod, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { resolveDataRoot } from "../shared/data-root.js";
import { packageRoot } from "../shared/package.js";
import { getErrorCode, getErrorMessage } from "../shared/type-guards.js";
import { downloadFile } from "./download.js";
import {
    assertSevenZipHash,
    findBundledSevenZip,
    type LinuxSevenZipManifest,
    linuxSevenZip,
    linuxSevenZipForArch,
    matchesSevenZipHash,
} from "./manifests/seven-zip.js";

/** 7-Zip 可执行文件来源。 */
export interface SevenZipResult {
    /** 7z 可执行文件绝对路径。 */
    exe: string;
    /** 来源说明（内置资产 / 系统 / 环境变量）。 */
    source: string;
}

/** 7z 执行失败时的附加提示。 */
interface SevenZipFailureHint {
    /** 未找到可执行文件时的额外说明（安装指引）。 */
    hint?: string;
}

/**
 * 内置 7z 资产是否适用于当前平台/架构。
 *
 * 内置 `assets/7zip/7zz` 是 **x86-64 ELF**（`e_machine=0x3e`），`7z.exe` 是 x64 PE。
 * Linux arm64 上 exec 会直接 `cannot execute`（arm64 容器实测）——
 * 因此 Linux 非 x64 一律回退到系统 7-Zip（`7zz` / `7z`），不碰内置资产。
 */
export function bundledSevenZipSupported(
    platform: NodeJS.Platform = process.platform,
    arch: string = process.arch,
): boolean {
    return platform !== "linux" || arch === "x64";
}

/** 在 PATH 里找系统 7-Zip（`7zz` 优先、其次 `7z`）；找不到返回 null。 */
export function findSystemSevenZip(
    pathValue: string = process.env["PATH"] ?? "",
    platform: NodeJS.Platform = process.platform,
): string | null {
    const delimiter = platform === "win32" ? ";" : ":";
    const names = platform === "win32" ? ["7z.exe"] : ["7zz", "7z"];
    for (const dir of pathValue.split(delimiter)) {
        if (dir === "") {
            continue;
        }
        for (const name of names) {
            const candidate = join(dir, name);
            if (existsSync(candidate)) {
                return candidate;
            }
        }
    }
    return null;
}

/**
 * 探测 7z 可执行文件：
 *   NAPUKETTO_7Z_PATH 环境变量 > 内置资产（Windows assets/7zip/7z.exe、Linux
 *   assets/7zip/7zz——静态二进制已打进发布包；**仅 x64 Linux 可用**）> 系统 PATH 7z。
 *
 * `platform` / `arch` 参数仅测试注入（缺省取 process）。
 */
export function findSevenZip(
    platform: NodeJS.Platform = process.platform,
    arch: string = process.arch,
): SevenZipResult {
    const envPath = process.env["NAPUKETTO_7Z_PATH"];
    if (envPath !== undefined && envPath !== "" && existsSync(envPath)) {
        return { exe: envPath, source: "环境变量 NAPUKETTO_7Z_PATH" };
    }
    // 内置资产：dist 与 assets 同层（tsdown 构建后 dist/，资产在包根 assets/）
    if (
        (platform === "win32" || platform === "linux") &&
        bundledSevenZipSupported(platform, arch)
    ) {
        const bundled = findBundledSevenZip(join(packageRoot(), "assets", "7zip"), platform);
        if (bundled !== null) {
            return { exe: bundled, source: "内置资产 assets/7zip" };
        }
    }
    // 系统 PATH（Windows 装了 7-Zip 有 7z.exe；Linux p7zip-full / 7zip 提供 7z）
    const system = findSystemSevenZip(process.env["PATH"] ?? "", platform);
    if (system !== null) {
        return { exe: system, source: "系统 PATH" };
    }
    return { exe: "7z", source: "系统 PATH" };
}

/**
 * 运行 7z 子命令（失败抛带 stderr 与安装指引的错误）。
 * 供 extractInstaller / extractDebInstaller 共用（解包动作留在 extract.ts）。
 */
export async function runSevenZip(
    sevenZip: string,
    args: readonly string[],
    options: SevenZipFailureHint = {},
): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        execFile(sevenZip, args, { maxBuffer: 64 * 1024 * 1024 }, (err, _stdout, stderr) => {
            if (err === null) {
                resolve();
                return;
            }
            const code = getErrorCode(err);
            const installHint =
                code === "ENOENT"
                    ? `未找到 7z 可执行文件: ${sevenZip}\n` +
                      "（Windows 请安装 7-Zip 或用 NAPUKETTO_7Z_PATH 指定；" +
                      "Linux 自动下载失败时请安装 p7zip-full 或用 NAPUKETTO_7Z_PATH 指定）"
                    : "";
            reject(
                new Error(
                    `7z 解包失败: ${args.join(" ")}\n${stderr.trim()}\n` +
                        `${installHint}${options.hint ?? ""}`,
                ),
            );
        });
    });
}

/** 7-Zip 官方归档或其 HTTPS 镜像。二者使用同一份归档摘要。 */
export function linuxSevenZipUrl(arch: string = process.arch): string {
    const entry = linuxSevenZipForArch(arch) ?? linuxSevenZip;
    const url = URL.parse(process.env["NAPUKETTO_7Z_URL"] ?? entry.archive.url);
    if (url?.protocol !== "https:") {
        throw new Error("NAPUKETTO_7Z_URL 必须是有效的 HTTPS 地址");
    }
    return url.href;
}

/**
 * 确保 Linux 7-Zip 可用：
 *   - 显式 `NAPUKETTO_7Z_PATH` 优先；
 *   - x64：内置 `assets/7zip/7zz` > 数据根缓存 > 自动下载官方 linux-x64；
 *   - arm64：系统 PATH（`7zz`/`7z`）> 数据根缓存 > 自动下载官方 linux-arm64（不内置进 npm 包）；
 *   - 其他架构：仅系统 PATH。
 */
export async function ensureLinuxSevenZip(
    options: { dataRoot?: string; arch?: string } = {},
): Promise<{ exe: string; source: string }> {
    const envPath = process.env["NAPUKETTO_7Z_PATH"];
    if (envPath !== undefined && envPath !== "" && existsSync(envPath)) {
        return { exe: envPath, source: "环境变量 NAPUKETTO_7Z_PATH" };
    }

    const arch = options.arch ?? process.arch;
    const spec = linuxSevenZipForArch(arch);

    // 1. 内置资产（仅 x64 随发布包内置）
    if (bundledSevenZipSupported("linux", arch)) {
        const bundled = findBundledSevenZip(join(packageRoot(), "assets", "7zip"), "linux");
        if (bundled !== null) {
            // npm 安装可能丢失执行位，保险设置（失败不阻塞：execFile 报 EACCES 时由调用方提示）
            await chmod(bundled, 0o755).catch(() => {
                // best-effort：缺执行位时后续解包会明确报 EACCES，不在此中断
            });
            return { exe: bundled, source: "内置资产 assets/7zip" };
        }
    } else {
        // 非 x64 优先用系统 7-Zip（如 Docker 预装 7zip 时零网络请求、也不需要 xz-utils）
        const system = findSystemSevenZip();
        if (system !== null) {
            return { exe: system, source: "系统 PATH（当前架构无内置 7zz）" };
        }
        if (spec === null) {
            throw new Error(
                `当前架构（${arch}）没有可用的 7-Zip：内置 7zz 是 x86-64 二进制，` +
                    "无法在本机执行。请安装系统 7-Zip（Debian/Ubuntu: apt install 7zip 或 p7zip-full；" +
                    "Fedora: dnf install p7zip），或用 NAPUKETTO_7Z_PATH 指定可执行文件",
            );
        }
    }

    // 2. 数据根缓存（按当前架构官方 SHA-256 校验，防止跨架构复用错误二进制）
    const activeSpec = spec ?? linuxSevenZip;
    const dataRoot = resolveDataRoot(options.dataRoot);
    const cacheDir = join(dataRoot, "runtime", "7zip");
    const exe = join(cacheDir, "7zz");
    if (existsSync(exe) && matchesSevenZipHash(exe, activeSpec.files["7zz"])) {
        return { exe, source: "数据根缓存 runtime/7zip" };
    }

    // 3. 自动下载官方 7-Zip 归档（x64 / arm64）
    await downloadLinuxSevenZip(cacheDir, exe, activeSpec, arch);
    return { exe, source: `自动下载（7-Zip 官方 linux-${arch} 版）` };
}

/** 下载官方 7z 归档、校验摘要、原子发布 `7zz` 到数据根缓存。 */
async function downloadLinuxSevenZip(
    cacheDir: string,
    exe: string,
    spec: LinuxSevenZipManifest,
    arch: string,
): Promise<void> {
    const url = linuxSevenZipUrl(arch);
    mkdirSync(cacheDir, { recursive: true });
    const stagingDir = await mkdtemp(join(cacheDir, ".download-"));
    try {
        const archive = join(stagingDir, spec.archive.name);
        await downloadFile({ dest: archive, url, expectedSha256: spec.archive.sha256 });
        try {
            execFileSync("tar", ["-xJf", archive, "-C", stagingDir, "7zz"], { stdio: "pipe" });
        } catch (err) {
            const message = getErrorMessage(err);
            throw new Error(
                `7z linux-${arch} 解压失败: ${message}（需 tar + xz-utils；或安装系统 7zip / 设 NAPUKETTO_7Z_PATH）`,
                { cause: err },
            );
        }
        const stagedExe = join(stagingDir, "7zz");
        assertSevenZipHash(stagedExe, spec.files["7zz"]);
        await chmod(stagedExe, 0o755);
        try {
            await rename(stagedExe, exe);
        } catch (err) {
            // 另一实例可能已经发布了同一文件。
            if (!existsSync(exe) || !matchesSevenZipHash(exe, spec.files["7zz"])) {
                throw err;
            }
        }
    } finally {
        await rm(stagingDir, { recursive: true, force: true });
    }
}

/** 解包用 7z：显式参数优先；Linux 确保内置 7zz 就绪；其他平台交给 findSevenZip 探测。 */
export async function resolveSevenZipPath(
    explicit: string | undefined,
    dataRoot: string,
): Promise<string | undefined> {
    if (explicit !== undefined) {
        return explicit;
    }
    if (process.platform === "linux") {
        return (await ensureLinuxSevenZip({ dataRoot })).exe;
    }
    return undefined;
}
