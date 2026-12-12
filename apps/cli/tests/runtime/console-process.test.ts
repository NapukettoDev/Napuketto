import { spawn } from "node:child_process";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { stripVTControlCharacters } from "node:util";
import { EXIT_RECOVERABLE_HOST_FAILURE } from "@napuketto/loader";
import { expect } from "vitest";
import {
    isPidAlive,
    readAccountRuntime,
    readSupervisorRuntime,
} from "../../src/runtime/state/index.js";
import { cliEntry, cliTest, inheritedEnv } from "../commands/support.js";

const PRELOAD = new URL("./console-process-boundary.ts", import.meta.url).href;
const FIRST = "10001";
const SECOND = "10002";
const THIRD = "10003";
const QR_TITLE = `│ QQ ${FIRST} │`;

function config(accounts: string, restartDelayMs = 1500): string {
    return `autoRestart = true\nrestartDelayMs = ${restartDelayMs}\n[log]\nbanner = false\ncolorize = false\n${accounts}`;
}

function account(uin: string, enabled = true): string {
    return `[[accounts]]\nqq = "${uin}"\nenabled = ${enabled}\n`;
}

const env = { CI: "false", TERM: "xterm-256color", NODE_OPTIONS: `--import=${PRELOAD}` };

function waitFor<T>(sample: () => T) {
    return expect.poll(sample, { timeout: 5000, interval: 40 });
}

interface ConsolePaths {
    root: string;
    dataDir: string;
    configPath: string;
}

function openConsole(cli: ConsolePaths, overrides: NodeJS.ProcessEnv = {}) {
    const child = spawn(process.execPath, [cliEntry, "supervisor", "-d", cli.dataDir], {
        cwd: cli.root,
        env: { ...inheritedEnv, ...env, NAPUKETTO_CONFIG: cli.configPath, ...overrides },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
    });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
    });
    const closed = new Promise((resolve) => child.once("close", resolve));
    return { child, stdout: () => stdout, closed };
}

cliTest(
    "合流 CLI 日志，原子渲染和重打二维码，保留光标处的输入",
    async ({ cli }) => {
        await writeFile(cli.configPath, config(account(FIRST)));
        const { child, stdout, closed } = openConsole(cli);
        try {
            await waitFor(stdout).toContain(QR_TITLE);
            expect(stdout()).not.toContain("NAPUTO_QR");
            const plain = stripVTControlCharacters(stdout());
            expect(plain).toContain(
                `${QR_TITLE}\n└──────────┘\nURL https://example.invalid/qr/${FIRST}\nPNG `,
            );
            expect(plain).not.toContain(`[${FIRST}] ${QR_TITLE}`);
            expect(plain).not.toContain("log config");
            child.stdin.write("qrx\x1b[D");
            await waitFor(stdout).toContain("qrx\x1b[1D");
            await writeFile(join(cli.dataDir, `log-${FIRST}`), "");
            await waitFor(stdout).toMatch(/tick-10001.*> qrx/s);
            child.stdin.write("\x1b[3~\r");
            await waitFor(() => stdout().split(QR_TITLE).length - 1).toBe(2);
            const wrapped = `help${" ".repeat(26)}statuX`;
            child.stdin.write(`${wrapped}\x1b[D`);
            await waitFor(stdout).toMatch(/tick-10001.*> help {26}statuX/s);
            child.stdin.write("\x1b[3~s\r");
            await waitFor(stdout).toContain("status [qq]（别名 ps、list）");
            child.stdin.write("\x03");
            await expect(closed).resolves.toBe(0);
            expect(stdout()).toContain("停止全部账号");
        } finally {
            if (child.exitCode === null && child.signalCode === null) {
                child.stdin.end();
                await closed;
            }
        }
    },
    15_000,
);

cliTest(
    "TERM=dumb 的 TTY 保留输入，第二次 Ctrl+C 强制终止子进程",
    async ({ cli }) => {
        await writeFile(cli.configPath, config(account(FIRST)));
        const { child, stdout, closed } = openConsole(cli, {
            TERM: "dumb",
            TEST_CONSOLE_IGNORE_STOP: "1",
        });
        try {
            await waitFor(stdout).toContain(QR_TITLE);
            const pid = readAccountRuntime(cli.dataDir, FIRST)?.pid ?? 0;
            expect(isPidAlive(pid)).toBe(true);
            child.stdin.write("qrx\x1b[D");
            await waitFor(stdout).toContain("qrx\x1b[1D");
            await writeFile(join(cli.dataDir, `log-${FIRST}`), "");
            await waitFor(stdout).toContain("qr\x1b7x\x1b8");
            child.stdin.write("\x1b[3~\r");
            await waitFor(() => stdout().split(QR_TITLE).length - 1).toBe(2);
            child.stdin.write("\x03");
            await waitFor(stdout).toContain("停止全部账号");
            expect(isPidAlive(pid)).toBe(true);
            child.stdin.write("\x03");
            await expect(closed).resolves.toBe(0);
            await waitFor(() => isPidAlive(pid)).toBe(false);
        } finally {
            if (child.exitCode === null && child.signalCode === null) {
                child.stdin.write("\x03\x03");
                child.stdin.end();
                await closed;
            }
        }
    },
    15_000,
);

cliTest(
    "停止取消待重启，手动启动恢复，重载只调整账号差量",
    async ({ cli }) => {
        await writeFile(cli.configPath, config(account(FIRST) + account(SECOND)));
        const { child, stdout, closed } = openConsole(cli, { TEST_CONSOLE_COLUMNS: "80" });
        const accountRuntime = (uin: string) => readAccountRuntime(cli.dataDir, uin);
        const ready = (uin: string, outputFrom = 0): boolean => {
            const runtime = accountRuntime(uin);
            return (
                runtime?.status === "running" &&
                stdout().includes(`(fixture/${runtime.pid}): ready-${uin}`, outputFrom)
            );
        };
        try {
            await waitFor(() => ready(FIRST) && ready(SECOND)).toBe(true);
            expect(stdout()).toContain("log config");
            const firstStart = accountRuntime(FIRST)?.startedAt;
            const second = accountRuntime(SECOND);
            expect(firstStart).toBeDefined();
            expect(second).toBeDefined();
            await writeFile(join(cli.dataDir, `recoverable-${FIRST}`), "");
            await waitFor(stdout).toContain("账号启动遇到可恢复故障，退避后重启");
            child.stdin.write(`stop ${FIRST}\r`);
            await waitFor(stdout).toContain("并取消守护重启");
            await unlink(join(cli.dataDir, `recoverable-${FIRST}`));
            await new Promise((resolve) => setTimeout(resolve, 1650));
            expect(accountRuntime(FIRST)).toMatchObject({
                startedAt: firstStart,
                status: "exited",
                exitCode: EXIT_RECOVERABLE_HOST_FAILURE,
            });
            const beforeStart = stdout().length;
            child.stdin.write(`start ${FIRST}\r`);
            await waitFor(() => ready(FIRST, beforeStart)).toBe(true);
            const manualStart = accountRuntime(FIRST)?.startedAt;
            expect(manualStart).not.toBe(firstStart);
            child.stdin.write(`stop ${FIRST}\r`);
            await waitFor(() => accountRuntime(FIRST)?.status).toBe("exited");
            await new Promise((resolve) => setTimeout(resolve, 1650));
            expect(accountRuntime(FIRST)?.startedAt).toBe(manualStart);
            const beforeRestart = stdout().length;
            child.stdin.write(`restart ${FIRST}\r`);
            await waitFor(() => ready(FIRST, beforeRestart)).toBe(true);
            expect(accountRuntime(FIRST)?.startedAt).not.toBe(manualStart);
            expect(accountRuntime(FIRST)?.restartCount).toBe(0);

            await writeFile(cli.configPath, "[[accounts]\n");
            child.stdin.write("reload\r");
            await waitFor(stdout).toContain("配置重载失败，请检查配置");
            expect(accountRuntime(SECOND)).toEqual(second);

            await writeFile(
                cli.configPath,
                config(account(FIRST, false) + account(SECOND) + account(THIRD)),
            );
            child.stdin.write("reload\r");
            await waitFor(stdout).toContain("新增 1 个账号，停止 1 个账号");
            await waitFor(() => ready(THIRD)).toBe(true);
            await waitFor(() => accountRuntime(FIRST)?.status).toBe("exited");
            expect(accountRuntime(SECOND)).toEqual(second);
            expect(readSupervisorRuntime(cli.dataDir)?.accounts).toEqual([SECOND, THIRD]);
            child.stdin.write("stop all\r");
            await expect(closed).resolves.toBe(0);
        } finally {
            if (child.exitCode === null && child.signalCode === null) {
                child.stdin.end();
                await closed;
            }
        }
    },
    25_000,
);

cliTest(
    "在 stdin 是管道、CI、JSON 和 --no-interactive 时关闭控制台并透传 78",
    async ({ cli }) => {
        await writeFile(cli.configPath, config(account(FIRST)));
        const variants = [
            { args: ["supervisor"], overrides: { TEST_CONSOLE_PIPE_INPUT: "1" } },
            { args: ["supervisor"], overrides: { CI: "true" } },
            { args: ["supervisor"], overrides: { NAPUKETTO_LOG_FORMAT: "json" } },
            { args: ["--no-interactive", "supervisor"], overrides: {} },
            { args: ["supervisor", "--no-interactive"], overrides: {} },
            { args: ["--no-interactive"], overrides: {} },
        ];
        for (const { args, overrides } of variants) {
            const result = await cli.run(args, {
                ...env,
                TEST_CONSOLE_ACCOUNT_EXIT: "78",
                ...overrides,
            });
            expect(result.code).toBe(78);
            expect(result.stdout).toContain(`ready-${FIRST}`);
            expect(result.stdout).not.toMatch(/│ QQ|NAPUTO_QR|> /);
        }
    },
    20_000,
);

cliTest(
    "守护只重试可恢复退出，连续最多重启三次",
    async ({ cli }) => {
        await writeFile(cli.configPath, config(account(FIRST), 10));
        for (const [exitCode, attempts] of [
            [1, 1],
            [EXIT_RECOVERABLE_HOST_FAILURE, 4],
        ] as const) {
            const result = await cli.run(["supervisor", "--no-interactive"], {
                ...env,
                TEST_CONSOLE_ACCOUNT_EXIT: String(exitCode),
            });
            expect(result.code).toBe(1);
            expect(result.stdout.split(`ready-${FIRST}`).length - 1).toBe(attempts);
            expect(readAccountRuntime(cli.dataDir, FIRST)).toMatchObject({
                status: "exited",
                restartCount: attempts - 1,
                exitCode,
            });
        }
    },
    15_000,
);

cliTest("spawn 失败仍留下可读的 exited 记录", async ({ cli }) => {
    await writeFile(cli.configPath, config(account(FIRST)));
    const result = await cli.run(["supervisor", "--no-interactive"], {
        ...env,
        TEST_MISSING_EXECUTABLE: "1",
    });
    expect(result.code, result.stdout + result.stderr).toBe(1);
    expect(readAccountRuntime(cli.dataDir, FIRST)).toMatchObject({
        pid: 0,
        status: "exited",
        exitCode: 1,
        kind: "supervisor-child",
    });
});

cliTest(
    "重启和关停均保留当前进程上报的宿主身份",
    async ({ cli }) => {
        await writeFile(cli.configPath, config(account(FIRST)));
        const { child, closed } = openConsole(cli, { TEST_HOST_IDENTITY: "1" });
        const read = () => readAccountRuntime(cli.dataDir, FIRST);
        try {
            await waitFor(() => read()?.selfHostPid).toBeGreaterThan(0);
            const old = read()?.pid;
            child.stdin.write(`restart ${FIRST}\r`);
            await waitFor(() => read()?.pid !== old && read()?.selfHostPid !== undefined).toBe(
                true,
            );
            const current = read();
            child.stdin.write("stop all\r");
            await expect(closed).resolves.toBe(0);
            expect(read()).toMatchObject({
                kind: "supervisor-child",
                status: "exited",
                exitCode: 0,
                pid: current?.pid,
                selfHostPid: current?.pid,
                selfHostCmdline: `fixture-${current?.pid}`,
                startedAt: current?.startedAt,
            });
        } finally {
            if (child.exitCode === null && child.signalCode === null) {
                child.stdin.end();
                await closed;
            }
        }
    },
    15000,
);
