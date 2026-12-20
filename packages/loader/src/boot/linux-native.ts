/**
 * linux-native.ts：Linux 原生 ELF 自建宿主（Linux 唯一路径，平台判定只看 process.platform === "linux"）。
 * ELF `wrapper.node` 的宿主符号由官方 node 导出，只需 preload 最小 stub；`libbugly` 的 gnutls 是无 DT_NEEDED 的隐藏依赖。
 * `HOME` 收敛到数据根：Bugly 的崩溃处理器不认 `XDG_CONFIG_HOME`，总写 `$HOME/.config/QQ/crash_files/`（strace 实测）。
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import process from "node:process";
import { packageRoot } from "../shared/package.js";

/** 行拆分（ldconfig -p / which 输出兼容）。 */
export const LINE_SPLIT = /\r?\n/;

/** 数据根下受管 HOME 的目录名（Linux 原生宿主专用）。 */
export const LINUX_HOME_DIRNAME = "home";

/**
 * loader 包内 Linux stub 路径（`native/prebuilt/linux-<arch>/libnapuketto_stub.so`）。
 * 支持通过 `NAPUKETTO_LINUX_STUB` 显式覆盖。
 */
export function defaultLinuxStubPath(arch: string = process.arch): string {
    return join(packageRoot(), "native", "prebuilt", `linux-${arch}`, "libnapuketto_stub.so");
}

/** 按架构给 gnutls 候选路径（Ubuntu/Debian 多架构目录）。 */
export function gnutlsCandidates(arch: string = process.arch): string[] {
    if (arch === "arm64") {
        return ["/usr/lib/aarch64-linux-gnu/libgnutls.so.30"];
    }
    return ["/usr/lib/x86_64-linux-gnu/libgnutls.so.30"];
}

/** 按架构给 libuuid 候选路径（arm64 wrapper.node 缺少 DT_NEEDED，需与 stub 一并 preload）。 */
export function uuidCandidates(arch: string = process.arch): string[] {
    if (arch === "arm64") {
        return ["/usr/lib/aarch64-linux-gnu/libuuid.so.1"];
    }
    return ["/usr/lib/x86_64-linux-gnu/libuuid.so.1"];
}

/** 解析系统共享库（候选路径 > ldconfig -p）。找不到返回 null。 */
function resolveSharedLib(candidates: readonly string[], soname: string): string | null {
    for (const candidate of candidates) {
        if (existsSync(candidate)) {
            return candidate;
        }
    }
    const probe = spawnSync("ldconfig", ["-p"], { encoding: "utf8" });
    if (probe.status !== 0 || probe.stdout === null) {
        return null;
    }
    for (const line of probe.stdout.split(LINE_SPLIT)) {
        if (!line.includes(soname)) {
            continue;
        }
        const path = line.split("=>")[1]?.trim();
        if (path !== undefined && path !== "" && existsSync(path)) {
            return path;
        }
    }
    return null;
}

/** 解析系统 libgnutls.so.30（候选路径 > ldconfig -p）。找不到返回 null。 */
export function resolveGnutls(arch: string = process.arch): string | null {
    return resolveSharedLib(gnutlsCandidates(arch), "libgnutls.so.30");
}

/** 解析系统 libuuid.so.1（候选路径 > ldconfig -p）。找不到返回 null。 */
export function resolveUuid(arch: string = process.arch): string | null {
    return resolveSharedLib(uuidCandidates(arch), "libuuid.so.1");
}

/** LD_PRELOAD 禁止出现的分隔符（冒号与任意空白字符，以及 NUL）。 */
const INVALID_PRELOAD_PATH_RE = /[:\s]/;

/** 校验单个 LD_PRELOAD 条目不含冒号、空白或 NUL（防止动态链接器路径注入）。 */
function assertSafePreloadPath(entry: string, label: string): string {
    if (entry === "" || INVALID_PRELOAD_PATH_RE.test(entry) || entry.includes("\0")) {
        throw new Error(`非法的 LD_PRELOAD ${label} 路径（不得为空或包含冒号/空白字符）: ${entry}`);
    }
    return entry;
}

/** LD_PRELOAD 值：stub 必须在前，gnutls 紧随，额外库（如 arm64 的 libuuid）追加其后。 */
export function linuxPreload(
    stubPath: string,
    gnutlsPath: string,
    extraPaths: readonly string[] = [],
): string {
    const entries = [
        assertSafePreloadPath(stubPath, "stub"),
        assertSafePreloadPath(gnutlsPath, "gnutls"),
        ...extraPaths.map((entry) => assertSafePreloadPath(entry, "extra")),
    ];
    return entries.join(":");
}

/** 解析 Linux 原生 node：当前进程就是 node 直接用，否则 `which node`。 */
export function resolveLinuxNode(): string | null {
    const name = basename(process.execPath).toLowerCase();
    if (name === "node") {
        return process.execPath;
    }
    const probe = spawnSync("which", ["node"], { encoding: "utf8" });
    if (probe.status !== 0 || probe.stdout === null) {
        return null;
    }
    const first = probe.stdout.split(LINE_SPLIT)[0]?.trim();
    return first !== undefined && first !== "" && existsSync(first) ? first : null;
}

/**
 * Linux 原生宿主的受管 HOME 目录（把原生层对 `$HOME` 的写入收进数据根）。
 *
 * 优先级：显式覆盖（`NAPUKETTO_LINUX_HOME`）> `<数据根>/home` > `<账号目录>/home`。
 * 数据根缺省时退到账号目录而非继承用户 `$HOME`——宁可路径不一致，也不污染用户目录。
 */
export function resolveLinuxHome(options: {
    dataRoot?: string | undefined;
    cfgDir: string;
    explicit?: string | undefined;
}): string {
    const explicit = options.explicit;
    if (explicit !== undefined && explicit !== "") {
        return resolve(explicit);
    }
    const dataRoot = options.dataRoot;
    if (dataRoot !== undefined && dataRoot !== "") {
        return join(resolve(dataRoot), LINUX_HOME_DIRNAME);
    }
    return join(resolve(options.cfgDir), LINUX_HOME_DIRNAME);
}

/**
 * 受管 HOME 对应的环境变量集合。
 *
 * 关键变量是 `HOME`：`libbugly` 的崩溃处理器直接拼 `$HOME/.config/QQ/crash_files/`
 * （strace 实测），不认 `XDG_CONFIG_HOME`；XDG_* 一并收敛是给其他 C 库
 * （libvips / fontconfig 等）的缓存兜底。`XDG_RUNTIME_DIR` 不接管——那是会话级
 * 目录（dbus / 0700），语义与数据根不同。
 */
export function linuxHomeEnv(home: string): Record<string, string> {
    return {
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_DATA_HOME: join(home, ".local", "share"),
        XDG_CACHE_HOME: join(home, ".cache"),
        XDG_STATE_HOME: join(home, ".local", "state"),
    };
}
