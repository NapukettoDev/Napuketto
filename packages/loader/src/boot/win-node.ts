/**
 * win-node.ts：Windows 版 node.exe 获取与宿主 node 解析（仅 win32，非 node 宿主场景）。
 * 非 node 宿主（Bun 等，execPath=bun.exe）进程内没有 stub `QQNT.dll`，宿主符号无人转发，LoadLibrary 报 1114，须用真 node.exe。
 * 运行时下载到 <数据根>/runtime/win-node/，可被 NAPUKETTO_WIN_NODE_PATH 覆盖；Linux 不适用（直接跑系统 node）。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import process from "node:process";
import { downloadFile } from "../artifacts/download.js";
import { extractInstaller } from "../artifacts/extract.js";
import { resolveDataRoot } from "../shared/data-root.js";
import { isRecord } from "../shared/type-guards.js";
import { LINE_SPLIT } from "./linux-native.js";

/** 目标 Windows node.exe 可执行文件名（zip 内）。 */
const WIN_NODE_EXE = "node.exe";

/** 缓存清单文件名（记录已验证的 version / exeSha256 / zipSha256）。 */
const WIN_NODE_MANIFEST = "win-node-manifest.json";

/** 严格版本号格式（拒绝路径穿越与任意后缀）。 */
const NODE_VERSION_RE = /^v\d+\.\d+\.\d+$/;

/** 64 位小写十六进制 SHA-256 格式。 */
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** 运行时缓存子目录名（<数据根>/runtime/win-node/）。 */
export const WIN_NODE_DIR_NAME = "win-node";

/**
 * 默认 Windows node 版本（latest v24，LTS 线；可被环境变量/参数覆盖）。
 * 升级版本时必须同步更新 DEFAULT_WIN_NODE_ZIP_SHA256。
 */
export const DEFAULT_WIN_NODE_VERSION = "v24.16.0";

/** 官方 nodejs.org/dist/v24.16.0/SHASUMS256.txt 中 node-v24.16.0-win-x64.zip 的 SHA-256。 */
export const DEFAULT_WIN_NODE_ZIP_SHA256 =
    "43749d78a28ff11a36cb279407bc13e79bcfb8670e7926e469018d31c2ec6453";

/** Windows node.exe 定位结果。 */
export interface WinNodeInfo {
    /** node.exe 绝对路径（供 stub QQNT.dll 转发目标进程使用）。 */
    exePath: string;
    /** 已下载的完整版 node zip 版本号（如 v24.16.0）。 */
    version: string;
}

/** 缓存清单（用于复用缓存 node.exe 时校验完整性）。 */
interface WinNodeManifest {
    version: string;
    exeSha256: string;
    zipSha256: string;
}

/** ensureWinNode 依赖注入面（默认使用真实下载器与 7z 解压器）。 */
export interface EnsureWinNodeDeps {
    downloadFile?: typeof downloadFile;
    extractInstaller?: typeof extractInstaller;
}

/** 严格校验 Node 版本号格式，拒绝路径穿越。 */
export function assertValidNodeVersion(version: string): string {
    if (!NODE_VERSION_RE.test(version)) {
        throw new Error(`非法的 Node 版本号（需匹配 vX.Y.Z）: ${version}`);
    }
    return version;
}

/** 解析 nodejs.org zip URL（与 dist 目录命名一致）。 */
export function nodeZipUrl(version: string): string {
    const safeVersion = assertValidNodeVersion(version);
    return `https://nodejs.org/dist/${safeVersion}/node-${safeVersion}-win-x64.zip`;
}

/** 解析并校验 Windows node.exe 下载地址（自定义 NAPUKETTO_WIN_NODE_URL 仅允许 https:）。 */
export function resolveWinNodeUrl(
    version: string,
    rawUrl: string | undefined = process.env["NAPUKETTO_WIN_NODE_URL"],
): string {
    const candidate = rawUrl !== undefined && rawUrl !== "" ? rawUrl : nodeZipUrl(version);
    const parsed = URL.parse(candidate);
    if (parsed?.protocol !== "https:") {
        throw new Error("NAPUKETTO_WIN_NODE_URL 必须是有效的 HTTPS 地址");
    }
    return parsed.href;
}

/** 计算文件 SHA-256（十六进制小写）。 */
function sha256File(filePath: string): string {
    return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/** 读取并校验缓存清单（缺失或损坏返回 null）。 */
function readWinNodeManifest(cacheDir: string): WinNodeManifest | null {
    const manifestPath = join(cacheDir, WIN_NODE_MANIFEST);
    if (!existsSync(manifestPath)) {
        return null;
    }
    try {
        const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
        if (!isRecord(parsed)) {
            return null;
        }
        const version = parsed["version"];
        const exeSha256 = parsed["exeSha256"];
        const zipSha256 = parsed["zipSha256"];
        if (
            typeof version !== "string" ||
            typeof exeSha256 !== "string" ||
            typeof zipSha256 !== "string" ||
            !SHA256_HEX_RE.test(exeSha256) ||
            !SHA256_HEX_RE.test(zipSha256)
        ) {
            return null;
        }
        return { version, exeSha256, zipSha256 };
    } catch {
        return null;
    }
}

/** 原子写入缓存清单（写临时文件后 rename）。 */
async function writeWinNodeManifest(cacheDir: string, manifest: WinNodeManifest): Promise<void> {
    const stagingDir = await mkdtemp(join(cacheDir, ".manifest-"));
    try {
        const tmpFile = join(stagingDir, WIN_NODE_MANIFEST);
        await writeFile(tmpFile, `${JSON.stringify(manifest, null, 2)}\n`, {
            encoding: "utf8",
            mode: 0o600,
        });
        await rename(tmpFile, join(cacheDir, WIN_NODE_MANIFEST));
    } finally {
        await rm(stagingDir, { recursive: true, force: true });
    }
}

/** 校验缓存中的 node.exe 是否与清单及期望 zip 哈希匹配。 */
function isCachedWinNodeValid(
    cacheDir: string,
    exePath: string,
    version: string,
    expectedZipSha256: string | undefined,
): boolean {
    if (!existsSync(exePath)) {
        return false;
    }
    const manifest = readWinNodeManifest(cacheDir);
    if (manifest === null || manifest.version !== version) {
        return false;
    }
    if (expectedZipSha256 !== undefined && manifest.zipSha256 !== expectedZipSha256) {
        return false;
    }
    try {
        return sha256File(exePath) === manifest.exeSha256;
    } catch {
        return false;
    }
}

/**
 * 确保 Windows 版 node.exe 就绪（下载 + SHA-256 校验 + 临时目录解压 + 原子落盘）。
 * 幂等：<数据根>/runtime/win-node/<version>/node.exe 存在且通过清单哈希校验则直接返回。
 */
export async function ensureWinNode(
    options: {
        /** 数据根（缓存 <数据根>/runtime/win-node/）。 */
        dataRoot?: string;
        /** node 版本（缺省读 NAPUKETTO_WIN_NODE_VERSION，再兜底 latest v24）。 */
        version?: string;
        /** 显式 node.exe 路径（覆盖缓存逻辑，读 NAPUKETTO_WIN_NODE_PATH）。 */
        exePath?: string;
        /** 期望 zip SHA-256（缺省在默认版本时使用官方内置哈希）。 */
        expectedZipSha256?: string;
    } = {},
    deps: EnsureWinNodeDeps = {},
): Promise<WinNodeInfo> {
    // 显式路径覆盖（NAPUKETTO_WIN_NODE_PATH / exePath 参数）
    const explicit = options.exePath ?? process.env["NAPUKETTO_WIN_NODE_PATH"];
    if (explicit !== undefined && explicit !== "" && existsSync(explicit)) {
        return { exePath: resolve(explicit), version: "explicit" };
    }

    const version = assertValidNodeVersion(
        options.version ?? process.env["NAPUKETTO_WIN_NODE_VERSION"] ?? DEFAULT_WIN_NODE_VERSION,
    );
    const expectedZipSha256 =
        options.expectedZipSha256 ??
        (version === DEFAULT_WIN_NODE_VERSION ? DEFAULT_WIN_NODE_ZIP_SHA256 : undefined);
    const dataRoot = resolveDataRoot(options.dataRoot);
    const cacheDir = join(dataRoot, "runtime", WIN_NODE_DIR_NAME, version);
    const exePath = join(cacheDir, WIN_NODE_EXE);
    if (isCachedWinNodeValid(cacheDir, exePath, version, expectedZipSha256)) {
        return { exePath, version };
    }

    const url = resolveWinNodeUrl(version);
    const download = deps.downloadFile ?? downloadFile;
    const extract = deps.extractInstaller ?? extractInstaller;

    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const stagingDir = await mkdtemp(join(cacheDir, ".download-"));
    try {
        const zipPath = join(stagingDir, `node-${version}-win-x64.zip`);
        const dl = await download({
            dest: zipPath,
            url,
            ...(expectedZipSha256 !== undefined ? { expectedSha256: expectedZipSha256 } : {}),
        });
        const extractDir = join(stagingDir, "extract");
        const stagedExe = await unzipNodeToStaging(zipPath, extractDir, extract);
        const exeSha256 = sha256File(stagedExe);
        try {
            await rename(stagedExe, exePath);
        } catch (err) {
            // 并发实例可能已原子落盘同一文件，校验哈希一致即视为成功。
            if (!existsSync(exePath) || sha256File(exePath) !== exeSha256) {
                throw err;
            }
        }
        await writeWinNodeManifest(cacheDir, {
            version,
            exeSha256,
            zipSha256: dl.sha256,
        });
    } finally {
        await rm(stagingDir, { recursive: true, force: true });
    }
    if (!existsSync(exePath)) {
        throw new Error(`解压后未找到 node.exe: ${exePath}`);
    }
    return { exePath, version };
}

/** 解压 node zip 到临时目录并返回其中 node.exe 路径。 */
async function unzipNodeToStaging(
    zipPath: string,
    extractDir: string,
    extract: typeof extractInstaller,
): Promise<string> {
    await extract(zipPath, extractDir);
    const top = await readdir(extractDir);
    const nodeDir = top.find((n) => n.startsWith("node-"));
    const src =
        nodeDir === undefined
            ? join(extractDir, WIN_NODE_EXE)
            : join(extractDir, nodeDir, WIN_NODE_EXE);
    if (!existsSync(src)) {
        throw new Error(`node zip 解压后未找到 node.exe: ${src}`);
    }
    return src;
}

/**
 * 解析宿主 node 可执行（win32）：标准 node 宿主直接用自身（返回 undefined，调用方
 * 回退 process.execPath）；非 node 宿主（koishi CE 等 Bun 运行时，execPath=bun.exe）
 * 必须解析真 node——wrapper.node 的符号由 stub QQNT.dll 绑定到 node.exe，bun.exe
 * 进程内无此模块，LoadLibrary 报 1114「DLL 初始化例程失败」（实测）。
 */
export async function resolveHostNodePath(options: {
    winNodePath?: string | undefined;
    cwd?: string | undefined;
    onStage?: ((message: string) => void) | undefined;
}): Promise<string | undefined> {
    if (isNodeExecutable(process.execPath)) {
        return undefined;
    }
    return resolveWinHostNode({
        ...(options.winNodePath !== undefined ? { explicitPath: options.winNodePath } : {}),
        ...(options.cwd !== undefined ? { dataRoot: options.cwd } : {}),
        ...(options.onStage !== undefined ? { onStage: options.onStage } : {}),
    });
}

/** 可执行文件名是否 node（win32 宿主判定；node.exe / node 两种形态）。 */
export function isNodeExecutable(execPath: string): boolean {
    // 反斜杠 Windows 路径先归一化：posix basename 不认 `\` 分隔符，整个字符串
    // 当文件名比对恒 false
    const name = basename(execPath.replaceAll("\\", "/")).toLowerCase();
    return name === "node.exe" || name === "node";
}

/** 系统 node 探测结果（win32，PATH 解析 + 可执行校验）。 */
export interface SystemNodeInfo {
    exePath: string;
    version: string;
}

/** 探测系统 PATH 上的 node（win32；where node 首条 + --version 校验可执行）。 */
export function findSystemNode(): SystemNodeInfo | undefined {
    const probe = spawnSync("where", ["node"], {
        stdio: "pipe",
        encoding: "utf8",
        windowsHide: true,
    });
    if (probe.status !== 0 || !probe.stdout) {
        return undefined;
    }
    const first = probe.stdout
        .split(LINE_SPLIT)
        .map((line) => line.trim())
        .find((line) => line !== "");
    if (first === undefined || !existsSync(first)) {
        return undefined;
    }
    const ver = spawnSync(first, ["--version"], {
        stdio: "pipe",
        encoding: "utf8",
        windowsHide: true,
    });
    const version = ver.status === 0 ? ver.stdout.trim() : "";
    if (!version.startsWith("v")) {
        return undefined;
    }
    return { exePath: resolve(first), version };
}

/** resolveWinHostNode 测试注入面（探测/下载替换为假实现）。 */
export interface WinHostNodeResolvers {
    findSystemNode?: () => SystemNodeInfo | undefined;
    ensureWinNode?: typeof ensureWinNode;
}

/**
 * win32 非 node 宿主时解析真 node.exe：显式覆盖（winNodePath 参数 /
 * NAPUKETTO_WIN_NODE_PATH）> 系统 PATH node（离线可用，免下载）> ensureWinNode
 * 下载（缓存幂等）。显式路径不存在时静默跳过（与 ensureWinNode 行为一致）。
 */
export async function resolveWinHostNode(
    options: {
        explicitPath?: string;
        dataRoot?: string;
        onStage?: (message: string) => void;
    },
    resolvers: WinHostNodeResolvers = {},
): Promise<string | undefined> {
    const findSystem = resolvers.findSystemNode ?? findSystemNode;
    const ensure = resolvers.ensureWinNode ?? ensureWinNode;

    const explicit = options.explicitPath ?? process.env["NAPUKETTO_WIN_NODE_PATH"];
    if (explicit !== undefined && explicit !== "" && existsSync(explicit)) {
        const exePath = resolve(explicit);
        options.onStage?.(`使用显式指定 node：${exePath}`);
        return exePath;
    }

    options.onStage?.(
        `当前宿主非 node（${basename(process.execPath)}），解析 Windows 版 node.exe…`,
    );

    const sys = findSystem();
    if (sys !== undefined) {
        options.onStage?.(`系统 node ${sys.version}：${sys.exePath}`);
        return sys.exePath;
    }

    const winNode = await ensure({
        ...(options.dataRoot !== undefined ? { dataRoot: options.dataRoot } : {}),
    });
    options.onStage?.(`Windows 版 node.exe 就绪：${winNode.exePath}（${winNode.version}）`);
    return winNode.exePath;
}
