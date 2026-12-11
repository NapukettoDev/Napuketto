/**
 * 定位 QQ 原生文件（wrapper.node）来源：L0 显式文件根 → L1 本机安装 → L2 数据根缓存，全失败且 autoDownload 时进入下载。
 * 本文件只管多级来源选择与下载解包缓存管线（安装位置探测见 install-probe.ts，7z 见 seven-zip.ts）。
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { resolveDataRoot } from "../shared/data-root.js";
import { cachedVersionInfo, validateQqArtifact } from "./artifact-info.js";
import { verifyRuntimeInventory } from "./cache-inventory.js";
import { downloadFile } from "./download.js";
import {
    extractDebInstaller,
    extractInstaller,
    extractLinuxWrapperFiles,
    extractWrapperFiles,
    managedCacheDir,
} from "./extract.js";
import {
    orderedVersionDirs,
    resolveFromRoot,
    resolveQqInstall,
    tryResolveLinuxLocalQq,
} from "./install-probe.js";
import { compareQqVersions, type QqReleaseEntry, releasePlatform } from "./manifests/releases.js";
import { latestRelease, loadQqReleases, resolveDownloadUrl } from "./releases.js";
import { resolveSevenZipPath } from "./seven-zip.js";
import type { EnsureQqFilesOptions, QqInstallInfo, ResolveQqFilesOptions } from "./types.js";

export type { QqFileSource, QqInstallInfo, ResolveQqFilesOptions } from "./types.js";

/** 数据根下 QQ 文件缓存目录名。 */
export const QQ_FILES_DIR_NAME = "qq-files";

/**
 * 多级来源定位 QQ 原生文件：
 *   L0 → L1 → L2 依次尝试，全部失败且 autoDownload 时自动进入下载流程（ensureQqFiles）。
 * ⚠️ async：自动下载为异步流程；纯定位场景用 resolveQqInstall（同步）。
 */
export async function resolveQqFiles(options: ResolveQqFilesOptions = {}): Promise<QqInstallInfo> {
    // L0：显式文件根（参数 > 环境变量）
    const explicitDir = options.qqFilesDir ?? process.env["NAPUKETTO_QQ_FILES"];
    if (explicitDir !== undefined && explicitDir !== "") {
        return resolveFromRoot(resolve(explicitDir), "cached");
    }
    // L1：本机安装（参数 > 环境变量 > 注册表/常见路径）
    const qqPath = options.qqPath ?? process.env["NAPUKETTO_QQ_PATH"];
    if (qqPath !== undefined && qqPath !== "") {
        return resolveQqInstall(qqPath);
    }
    // L1b：Linux 本地 deb 安装（/opt/QQ 扁平布局；仅原生分支，避免白下 200MB deb）
    const linuxDir = process.env["NAPUKETTO_QQ_DIR"];
    if (process.platform === "linux" && linuxDir) {
        return resolveQqInstall(linuxDir);
    }
    const linuxLocal = tryResolveLinuxLocalQq();
    if (linuxLocal !== null) {
        return linuxLocal;
    }
    try {
        return resolveQqInstall();
    } catch {
        // 本机未安装 → 落 L2
    }
    // L2：数据根缓存
    const dataRoot = resolveDataRoot(options.dataRoot);
    const cached = tryResolveCached(join(dataRoot, QQ_FILES_DIR_NAME));
    if (cached !== null) {
        return cached;
    }
    // 全部缺失 → 自动下载
    if (options.autoDownload !== false) {
        const sevenZipPath =
            options.sevenZipPath !== undefined ? { sevenZipPath: options.sevenZipPath } : {};
        return ensureQqFiles({
            dataRoot,
            ...sevenZipPath,
            ...(options.onStage !== undefined ? { onStage: options.onStage } : {}),
        });
    }
    throw new Error(
        "未找到 QQ 原生文件（wrapper.node）：请安装 QQ、设置 NAPUKETTO_QQ_PATH/NAPUKETTO_QQ_FILES，" +
            "或使用下载流程（ensureQqFiles）自动获取",
    );
}

/** 同版本优先使用有平台/架构分组的新缓存。 */
function tryResolveCached(cacheRoot: string, onlyVersion?: string): QqInstallInfo | null {
    const managed = managedCacheDir(cacheRoot);
    const candidates = [managed, cacheRoot]
        .flatMap((root) =>
            (onlyVersion === undefined ? orderedVersionDirs(root) : [onlyVersion]).map((version) =>
                cachedVersionInfo(join(root, version), version),
            ),
        )
        .sort((a, b) => compareQqVersions(b.version, a.version));
    for (const candidate of candidates) {
        try {
            if (dirname(candidate.installDir) === managed) {
                verifyRuntimeInventory(candidate);
            }
            return validateQqArtifact(candidate);
        } catch {
            // 该版本目录结构不完整（如下载中断残留），尝试下一个
        }
    }
    return null;
}

/**
 * 确保 QQ 原生文件就绪：幂等缓存检查 → 下载官方安装包 → sha256 校验
 * → 7z 解包 → 提取 wrapper.node/QQNT.dll → 缓存。返回缓存版本 QqInstallInfo。
 *
 * onStage：阶段回调（下载/解包等提示）——313MB 下载全程静默会让用户以为流程没生效，调用方接 logger.info。
 */
export async function ensureQqFiles(options: EnsureQqFilesOptions = {}): Promise<QqInstallInfo> {
    const dataRoot = resolveDataRoot(options.dataRoot);
    const cacheRoot = join(dataRoot, QQ_FILES_DIR_NAME);
    const release = options.update === true ? latestRelease(loadQqReleases()) : undefined;
    const existing = tryResolveCached(cacheRoot, release?.version);
    if (existing !== null) {
        options.onStage?.(`QQ 原生文件缓存命中：版本 ${existing.version}`);
        return existing;
    }
    return await installRelease(release ?? latestRelease(loadQqReleases()), dataRoot, options);
}

const SHA256 = /^[a-f0-9]{64}$/i;

async function installRelease(
    release: QqReleaseEntry,
    dataRoot: string,
    options: EnsureQqFilesOptions,
): Promise<QqInstallInfo> {
    const version = release.version;
    if (!SHA256.test(release.sha256)) {
        throw new Error(`QQ 构件 ${version} 缺少有效的安装包 SHA-256 摘要`);
    }
    const url = resolveDownloadUrl(release);
    const isLinuxRelease = releasePlatform(release) === "linux";
    const cacheRoot = join(dataRoot, QQ_FILES_DIR_NAME);
    const tmpDir = join(dataRoot, "tmp");
    await mkdir(tmpDir, { recursive: true });
    const temp = await mkdtemp(join(tmpDir, "qq-install-"));
    try {
        const installerPath = join(temp, isLinuxRelease ? "qq.deb" : "qq.exe");
        const extractedDir = join(temp, "extract");
        options.onStage?.(`下载 QQ 官方安装包 ${version}…`);
        await downloadFile({ dest: installerPath, url, expectedSha256: release.sha256 });
        options.onStage?.("QQ 安装包下载完成，SHA-256 校验通过");
        const sevenZipPath = await resolveSevenZipPath(options.sevenZipPath, dataRoot);
        const extract = isLinuxRelease ? extractDebInstaller : extractInstaller;
        const publish = isLinuxRelease ? extractLinuxWrapperFiles : extractWrapperFiles;
        options.onStage?.(`7z 解包安装包（${version}，需数分钟）…`);
        await extract(installerPath, extractedDir, sevenZipPath);
        const info = await publish(extractedDir, version, cacheRoot);
        options.onStage?.(`QQ 原生文件就绪：缓存版本 ${info.version}`);
        return info;
    } finally {
        await rm(temp, { recursive: true, force: true });
    }
}
