import { constants } from "node:fs";
import { access, lstat, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import process from "node:process";
import { getErrorCode } from "@napuketto/kernel";
import {
    checkInstanceLock,
    defaultStubDir,
    INSTANCE_LOCK_FILE,
    resolveQqFiles,
    STOP_SENTINEL_FILENAME,
} from "@napuketto/loader";

export interface DoctorFinding {
    id: string;
    status: "pass" | "warn" | "fail";
    message: string;
    fix?: string;
}

const STALE_SENTINEL_MS = 30_000;

async function inspectLock(dir: string): Promise<DoctorFinding[]> {
    const path = join(dir, INSTANCE_LOCK_FILE);
    try {
        if (!(await lstat(path)).isFile()) {
            return [];
        }
    } catch (err) {
        if (getErrorCode(err) === "ENOENT") {
            return [];
        }
        throw err;
    }
    const lock = checkInstanceLock(dir);
    if (!lock.occupied) {
        return [
            {
                id: "instance-lock",
                status: "warn",
                message: `实例锁已失效：${path}`,
                fix: "下次启动会尝试接管；若仍报锁占用，确认账号进程已停止后删除该文件。",
            },
        ];
    }
    if (lock.pid === null) {
        return [
            {
                id: "instance-lock",
                status: "warn",
                message: `无法确认实例锁状态：${path}`,
                fix: "检查文件权限，并在确认账号进程已停止后处理损坏的锁文件。",
            },
        ];
    }
    return [];
}

async function inspectSentinel(path: string, cutoff: number): Promise<DoctorFinding[]> {
    try {
        if ((await lstat(path)).mtimeMs >= cutoff) {
            return [];
        }
    } catch (err) {
        if (getErrorCode(err) === "ENOENT") {
            return [];
        }
        throw err;
    }
    return [
        {
            id: "stop-sentinel",
            status: "warn",
            message: `停止哨兵已留存超过 30 秒：${path}`,
            fix: "运行 napuketto status 检查进程状态，确认停止请求已完成后删除该文件。",
        },
    ];
}

async function inspectResidualState(dataRoot: string): Promise<DoctorFinding[]> {
    const entries = await readdir(dataRoot, { withFileTypes: true });
    const findings = await inspectLock(dataRoot);
    const cutoff = Date.now() - STALE_SENTINEL_MS;
    for (const entry of entries) {
        const path = join(dataRoot, entry.name);
        if (entry.isDirectory() && /^(?:\d{5,11}|default)$/.test(entry.name)) {
            findings.push(...(await inspectLock(path)));
        }
        if (entry.isFile() && entry.name.startsWith(STOP_SENTINEL_FILENAME)) {
            findings.push(...(await inspectSentinel(path, cutoff)));
        }
    }
    return findings.length > 0
        ? findings
        : [
              {
                  id: "residual-state",
                  status: "pass",
                  message: "未发现失效实例锁或陈旧停止哨兵。",
              },
          ];
}

export async function inspectDataRoot(dataRoot: string): Promise<DoctorFinding[]> {
    const id = "data-dir";
    try {
        if (!(await stat(dataRoot)).isDirectory()) {
            return [
                {
                    id,
                    status: "fail",
                    message: `数据根不是目录：${dataRoot}`,
                    fix: "用 --data-dir 指定一个可读写的目录。",
                },
            ];
        }
        await access(dataRoot, constants.R_OK | constants.W_OK | constants.X_OK);
    } catch (err) {
        if (getErrorCode(err) === "ENOENT") {
            return [
                {
                    id,
                    status: "warn",
                    message: `数据根尚未创建：${dataRoot}`,
                    fix: "用 mkdir 创建该目录，或用 --data-dir 指向已有目录。",
                },
            ];
        }
        return [
            {
                id,
                status: "fail",
                message: `数据根无法访问或权限不足：${dataRoot}`,
                fix: "为运行 CLI 的用户授予目录读写与进入权限，或用 --data-dir 更换目录。",
            },
        ];
    }

    const directory: DoctorFinding = { id, status: "pass", message: `数据根可读写：${dataRoot}` };
    try {
        return [directory, ...(await inspectResidualState(dataRoot))];
    } catch {
        return [
            directory,
            {
                id: "residual-state",
                status: "warn",
                message: "无法完整检查残留状态。",
                fix: "检查数据根和账号子目录的访问权限后重新运行 doctor。",
            },
        ];
    }
}

export async function inspectStub(stubDir?: string): Promise<DoctorFinding> {
    const id = "stub";
    if (process.platform !== "win32" && process.platform !== "linux") {
        return {
            id,
            status: "fail",
            message: `当前平台 ${process.platform} 缺少受支持的 stub。`,
            fix: "在 Windows 或 Linux 上运行 Napuketto。",
        };
    }
    const windows = process.platform === "win32";
    const path = windows
        ? join(stubDir ?? process.env["NAPUKETTO_STUB_DIR"] ?? defaultStubDir(), "QQNT.dll")
        : (process.env["NAPUKETTO_LINUX_STUB"] ??
          join(dirname(defaultStubDir()), "linux-x64", "libnapuketto_stub.so"));
    if ((await stat(path, { throwIfNoEntry: false }).catch(() => undefined))?.isFile()) {
        return { id, status: "pass", message: `找到 stub：${path}` };
    }
    return {
        id,
        status: "fail",
        message: `找不到 stub 文件：${path}`,
        fix: windows
            ? "安装含预编译 stub 的版本，或用 --stub-dir 指向含 QQNT.dll 的目录。"
            : "安装含预编译 stub 的版本，或设置 NAPUKETTO_LINUX_STUB 指向现有的 .so 文件。",
    };
}

export async function inspectLocalQq(
    dataRoot: string | undefined,
    qqPath?: string,
): Promise<DoctorFinding> {
    const id = "qq-native";
    try {
        const result = await resolveQqFiles({
            ...(dataRoot === undefined ? {} : { dataRoot }),
            ...(qqPath === undefined ? {} : { qqPath }),
            autoDownload: false,
        });
        if ((await stat(result.wrapperPath)).isFile()) {
            return {
                id,
                status: "pass",
                message: `找到 QQ 原生文件（${result.source}）：${result.wrapperPath}`,
            };
        }
    } catch {
        // The loader can fail on a missing, unreadable or incompatible local artifact.
    }
    return {
        id,
        status: "warn",
        message: "未找到可用的本机 QQ 原生文件。",
        fix: "安装当前平台的 QQ，或设置 NAPUKETTO_QQ_FILES 指向已准备的 QQ 文件根目录。",
    };
}
