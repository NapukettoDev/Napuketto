import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import process from "node:process";
import { expect, vi } from "vitest";
import { ManagedAccount } from "../../src/runtime/process/managed-account.js";
import { forceStopAccount } from "../../src/runtime/process/supervisor.js";
import {
    type AccountRuntime,
    accountDir,
    type KillProcessTreeOptions,
    readAccountRuntime,
    runtimeStatePath,
    writeAccountRuntime,
} from "../../src/runtime/state/index.js";
import { renderStatusPanel } from "../../src/runtime/state/status-view.js";
import { cliTest, inheritedEnv } from "../commands/support.js";

const supportsCmdline = process.platform === "win32" || process.platform === "linux";

async function spawnFixture(marker: string): Promise<{
    child: ChildProcess;
    pid: number;
    stop: () => Promise<void>;
}> {
    const child = spawn(process.execPath, ["--eval", "setInterval(() => {}, 1000)", "--", marker], {
        stdio: "ignore",
        windowsHide: true,
        env: inheritedEnv,
    });
    const closed = new Promise<void>((resolve) => child.once("close", resolve));
    await once(child, "spawn");
    const pid = child.pid;
    if (pid === undefined) {
        throw new Error("Fixture process has no PID");
    }
    return {
        child,
        pid,
        async stop() {
            if (child.exitCode === null && child.signalCode === null) {
                child.kill();
            }
            await closed;
        },
    };
}

cliTest("readAccountRuntime 拒绝 uin 与目录名不匹配的状态文件，且落盘权限为 0o600", ({ cli }) => {
    const state: AccountRuntime = {
        uin: "10001",
        pid: process.pid,
        startedAt: "2026-01-01T00:00:00.000Z",
        kind: "supervisor-child",
        status: "running",
    };
    writeAccountRuntime(cli.dataDir, state);
    if (process.platform !== "win32") {
        expect(fs.statSync(runtimeStatePath(cli.dataDir, "10001")).mode & 0o777).toBe(0o600);
    }
    expect(readAccountRuntime(cli.dataDir, "10001")).toEqual(state);

    // 篡改文件内 uin 为其他账号：读取方必须拒绝
    fs.writeFileSync(
        runtimeStatePath(cli.dataDir, "10001"),
        JSON.stringify({ ...state, uin: "20002" }),
        "utf8",
    );
    expect(readAccountRuntime(cli.dataDir, "10001")).toBeNull();
});

cliTest.runIf(supportsCmdline)(
    "forceStopAccount 在 selfHostPid 命令行不匹配时跳过强杀该 PID，匹配时纳入强杀列表",
    async ({ cli }) => {
        const boot = await spawnFixture("supervisor-boot-fixture");
        const selfHost = await spawnFixture("supervisor-self-host-fixture");
        try {
            const calls: Array<{ pid: number; options: KillProcessTreeOptions | undefined }> = [];
            const captureKill = (pid: number, options?: KillProcessTreeOptions): void => {
                calls.push({ pid, options });
            };

            writeAccountRuntime(cli.dataDir, {
                uin: "10001",
                pid: boot.pid,
                selfHostPid: selfHost.pid,
                selfHostCmdline: "unrelated-reused-process-cmdline",
                startedAt: "2026-01-01T00:00:00.000Z",
                kind: "supervisor-child",
                status: "running",
            });
            forceStopAccount({ dataRoot: cli.dataDir }, "10001", boot.child, captureKill);
            expect(calls).toHaveLength(1);
            expect(calls[0]?.pid).toBe(boot.pid);
            expect(calls[0]?.options?.extraPids).toBeUndefined();

            writeAccountRuntime(cli.dataDir, {
                uin: "10001",
                pid: boot.pid,
                selfHostPid: selfHost.pid,
                selfHostCmdline: "supervisor-self-host-fixture",
                startedAt: "2026-01-01T00:00:00.000Z",
                kind: "supervisor-child",
                status: "running",
            });
            forceStopAccount({ dataRoot: cli.dataDir }, "10001", boot.child, captureKill);
            expect(calls).toHaveLength(2);
            expect(calls[1]?.pid).toBe(boot.pid);
            expect(calls[1]?.options?.extraPids).toEqual([selfHost.pid]);
        } finally {
            await boot.stop();
            await selfHost.stop();
        }
    },
);

cliTest("renderStatusPanel 在 TTY 下剥离 account.uin 中的 VT 与 C1 控制字符", () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    try {
        const panel = renderStatusPanel({
            supervisor: null,
            accounts: [
                {
                    uin: "\x1b[31m10001\x1b]0;pwn\x07\u009b2J\u0085",
                    pid: 1234,
                    alive: false,
                    kind: "single-boot",
                    startedAt: "2026-01-01T00:00:00.000Z",
                    restartCount: 0,
                    exitCode: 0,
                },
            ],
        });
        expect(panel).toContain("10001");
        expect(panel).not.toContain("pwn");
        expect(panel).not.toContain("\x1b[31m");
        expect(panel).not.toContain("\u009b");
        expect(panel).not.toContain("\u0085");
    } finally {
        if (descriptor !== undefined) {
            Object.defineProperty(process.stdout, "isTTY", descriptor);
        } else {
            delete (process.stdout as { isTTY?: boolean }).isTTY;
        }
    }
});

cliTest.skipIf(process.platform !== "win32")(
    "Windows 原子替换遇到 EPERM 时重试，永久失败时保留已提交状态",
    ({ cli }) => {
        const previous: AccountRuntime = {
            uin: "10001",
            pid: 123,
            startedAt: "2026-01-01T00:00:00.000Z",
            kind: "supervisor-child",
            status: "exited",
        };
        const running: AccountRuntime = {
            ...previous,
            pid: 456,
            startedAt: "2026-01-01T00:00:01.000Z",
            status: "running",
        };
        writeAccountRuntime(cli.dataDir, previous);
        const busy = Object.assign(new Error("runtime file in use"), { code: "EPERM" });
        const rename = vi.spyOn(fs, "renameSync");
        const failReplace = (): never => {
            throw busy;
        };
        try {
            rename.mockImplementationOnce(failReplace);
            syncBuiltinESMExports();
            writeAccountRuntime(cli.dataDir, running);
            expect(readAccountRuntime(cli.dataDir, previous.uin)).toEqual(running);

            rename.mockImplementation(failReplace);
            expect(() => writeAccountRuntime(cli.dataDir, previous)).toThrow(busy);
            expect(readAccountRuntime(cli.dataDir, previous.uin)).toEqual(running);
            expect(fs.readdirSync(accountDir(cli.dataDir, previous.uin))).toEqual(["runtime.json"]);
        } finally {
            rename.mockRestore();
            syncBuiltinESMExports();
        }
    },
);

cliTest("旧进程迟到的宿主消息和退出事件不得覆盖新一轮状态", async ({ cli }) => {
    const slot = new ManagedAccount(cli.dataDir, "10001");
    const old = await spawnFixture("old");
    const next = await spawnFixture("current");
    try {
        slot.begin(old.child, "old");
        await old.stop();
        slot.exit(old.child, 1, "old");
        slot.restartCount++;
        slot.begin(next.child, "current");
        const read = () => readAccountRuntime(cli.dataDir, "10001");
        const running = read();
        old.child.emit("message", { type: "host", selfHostPid: old.pid });
        slot.exit(old.child, 78, "old");
        expect(read()).toEqual(running);
        expect(running).toMatchObject({ pid: next.pid, status: "running", restartCount: 1 });
        await next.stop();
        slot.exit(next.child, 0, "current");
        next.child.emit("message", { type: "host", selfHostPid: old.pid });
        expect(read()).toEqual({ ...running, status: "exited", exitCode: 0 });
    } finally {
        await old.stop();
        await next.stop();
    }
});
