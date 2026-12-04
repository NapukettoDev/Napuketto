/**
 * boot-log.ts：引导进程文件日志（shared 最底层，零 host/kernel 依赖）。
 * 落点 `NAPUKETTO_CFG_DIR/napuketto-boot.log`；无 `NAPUKETTO_CFG_DIR` 时使用按用户隔离的
 * 临时目录（含 `-${uid}` + `0o700`）或回退 `resolveDataRoot()/logs`，禁止直接写共享 `/tmp` 固定文件；
 * 写入时以 `0o600` 打开并拒绝符号链接（`lstatSync` + `O_NOFOLLOW`）。
 */
import { closeSync, constants, lstatSync, mkdirSync, openSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { resolveDataRoot } from "./data-root.js";

/**
 * 无 `NAPUKETTO_CFG_DIR` 时的安全日志回退目录：
 * POSIX 上使用按 uid 隔离的目录（`<tmpdir>/napuketto-<uid>`，权限 `0o700`，拒绝符号链接或他主目录）；
 * 校验失败或无 uid（Windows）时回退 `<dataRoot>/logs`。
 */
export function resolveFallbackLogDir(): string {
    if (typeof process.getuid === "function") {
        const uid = process.getuid();
        const userTmpDir = join(tmpdir(), `napuketto-${uid}`);
        try {
            mkdirSync(userTmpDir, { recursive: true, mode: 0o700 });
            const stat = lstatSync(userTmpDir);
            if (stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === uid) {
                return userTmpDir;
            }
        } catch {
            // 隔离目录创建或归属校验失败时回退数据根 logs
        }
    }
    const fallbackDir = join(resolveDataRoot(), "logs");
    try {
        mkdirSync(fallbackDir, { recursive: true, mode: 0o700 });
    } catch {
        // best-effort：后续写入失败静默
    }
    return fallbackDir;
}

/** 解析 boot 日志路径（供测试与启动期共用）。 */
export function resolveBootLogPath(
    cfgDir: string | undefined = process.env["NAPUKETTO_CFG_DIR"],
): string {
    if (cfgDir !== undefined && cfgDir !== "") {
        return join(cfgDir, "napuketto-boot.log");
    }
    return join(resolveFallbackLogDir(), "napuketto-boot.log");
}

/** 安全追加一行到日志文件：权限 0o600，拒绝符号链接（lstatSync + O_NOFOLLOW）。 */
export function appendPrivateLogLine(filePath: string, line: string): void {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const existing = lstatSync(filePath, { throwIfNoEntry: false });
    if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile())) {
        throw new Error(`拒绝写入非普通日志文件或符号链接: ${filePath}`);
    }
    const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0);
    const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | noFollow;
    const fd = openSync(filePath, flags, 0o600);
    try {
        writeSync(fd, line, undefined, "utf8");
    } finally {
        closeSync(fd);
    }
}

/** boot 日志路径（NAPUKETTO_CFG_DIR 下，与 stub 验证日志同目录）。 */
const LOG_PATH = resolveBootLogPath();

/** 追加一行 boot 日志（失败静默，不阻塞引导）。 */
export function log(msg: string): void {
    try {
        appendPrivateLogLine(LOG_PATH, `[${new Date().toISOString()}] ${msg}\n`);
    } catch {
        // best-effort：日志落盘失败不影响引导
    }
}

/** boot 日志路径（致命错误提示 / 排障用）。 */
export function bootLogPath(): string {
    return LOG_PATH;
}

/**
 * 致命引导错误输出：写 napuketto-boot.log 并同步到 stderr——只落文件时 Docker/终端只见 code=1 而无原因。
 * 严禁写 stdout：IPC 模式（NAPUKETTO_IPC=1）stdout 专用于 JSON 行协议，写入会撕裂协议行；
 * stderr 是独立通道，cli/boot.ts 的 forwardChildOutput 与 supervisor 都会逐行转发。
 */
export function logFatal(msg: string): void {
    log(msg);
    process.stderr.write(`[napuketto] ${msg}\n[napuketto] 详细日志: ${LOG_PATH}\n`);
}
