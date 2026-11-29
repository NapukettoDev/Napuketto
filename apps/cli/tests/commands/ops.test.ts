import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import process from "node:process";
import { stripVTControlCharacters } from "node:util";
import { expect } from "vitest";
import type { AccountRuntime, SupervisorRuntime } from "../../src/runtime/state/store.js";
import { bannerStart, cliEntry, cliTest, inheritedEnv, ttyArgs } from "./support.js";

const UIN = "10001";
const FIXTURE_ARG = "cli-ops-process-fixture";
const STARTED_AT = "2026-01-01T00:00:00.000Z";
const PRELOAD = new URL("./process-boundary.ts", import.meta.url).href;
const supportsCmdline = process.platform === "win32" || process.platform === "linux";

interface TargetProcess {
    child: ChildProcess;
    closed: Promise<void>;
}

interface OpsFixture {
    target(exited?: boolean): Promise<number>;
    account(pid: number, fields: AccountFields): Promise<void>;
    supervisor(pid: number, cmdline?: string, startedAt?: string): Promise<void>;
    run(command: "stop" | "restart", qq?: string): Promise<{ stdout: string; actions: string[] }>;
}

type AccountFields = Partial<Omit<AccountRuntime, "pid">>;

const opsTest = cliTest.extend<{ ops: OpsFixture }>({
    ops: async ({ cli }, use) => {
        const targets: TargetProcess[] = [];
        const tracePath = join(cli.root, "actions.jsonl");
        await mkdir(cli.dataDir);
        await writeFile(tracePath, "");

        try {
            await use({
                async target(exited = false) {
                    const code = exited ? "" : "setInterval(() => {}, 1000)";
                    const child = spawn(process.execPath, ["--eval", code, "--", FIXTURE_ARG], {
                        stdio: "ignore",
                        windowsHide: true,
                        env: inheritedEnv,
                    });
                    const closed = new Promise<void>((resolve) => child.once("close", resolve));
                    targets.push({ child, closed });
                    await once(child, "spawn");
                    const pid = child.pid;
                    if (pid === undefined) {
                        throw new Error("Fixture process has no PID");
                    }
                    if (exited) {
                        await closed;
                    }
                    return pid;
                },
                async account(pid, fields) {
                    const state: AccountRuntime = {
                        uin: UIN,
                        pid,
                        kind: "single-boot",
                        status: "running",
                        startedAt: STARTED_AT,
                        ...fields,
                    };
                    const path = join(cli.dataDir, state.uin, "runtime.json");
                    await mkdir(dirname(path));
                    await writeFile(path, JSON.stringify(state));
                },
                async supervisor(pid, cmdline, startedAt = STARTED_AT) {
                    const state: SupervisorRuntime = {
                        pid,
                        accounts: [UIN],
                        startedAt,
                        ...(cmdline === undefined ? {} : { cmdline }),
                    };
                    await writeFile(join(cli.dataDir, "supervisor.json"), JSON.stringify(state));
                },
                async run(command, qq) {
                    const env = {
                        CLI_TEST_TRACE: tracePath,
                        CLI_TEST_PIDS: targets.map(({ child }) => child.pid).join(","),
                        CLI_TEST_EXITED_PIDS: targets
                            .filter(
                                ({ child }) => child.exitCode !== null || child.signalCode !== null,
                            )
                            .map(({ child }) => child.pid)
                            .join(","),
                    };
                    const args = qq === undefined ? [command] : [command, "-q", qq];
                    const result = await cli.run(args, env, ["--import", PRELOAD]);
                    expect(result.code, result.stdout + result.stderr).toBe(0);
                    const actions = (await readFile(tracePath, "utf8"))
                        .trim()
                        .split("\n")
                        .filter(Boolean);
                    return { stdout: result.stdout, actions };
                },
            });
        } finally {
            for (const { child, closed } of targets) {
                if (child.exitCode === null && child.signalCode === null) {
                    child.kill();
                }
                await closed;
            }
        }
    },
});

opsTest("status 在管道中输出纯 JSON，-q 只过滤账号", async ({ cli, ops }) => {
    const pid = await ops.target();
    const selfHostPid = await ops.target();
    await ops.supervisor(pid, FIXTURE_ARG);
    await ops.account(pid, { kind: "supervisor-child", selfHostPid, restartCount: 2 });
    const exitedPid = await ops.target(true);
    await ops.account(exitedPid, { uin: "20002", status: "exited", exitCode: 78 });
    const env = { NAPUKETTO_LOG_FORMAT: "json", NAPUKETTO_LOG_LEVEL: "trace" };

    const result = await cli.run(["status"], env);
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    const reported = JSON.parse(result.stdout);
    const exitedAccount = {
        uin: "20002",
        pid: exitedPid,
        alive: false,
        kind: "single-boot",
        startedAt: STARTED_AT,
        restartCount: 0,
        exitCode: 78,
    };
    expect(reported).toEqual({
        supervisor: { pid, alive: true, startedAt: STARTED_AT, accounts: [UIN] },
        accounts: expect.arrayContaining([
            {
                uin: UIN,
                pid,
                selfHostPid,
                alive: true,
                kind: "supervisor-child",
                startedAt: STARTED_AT,
                restartCount: 2,
            },
            exitedAccount,
        ]),
    });
    expect(reported.accounts).toHaveLength(2);

    const filtered = await cli.run(["status", "-q", "20002", "--json"], env, ttyArgs);
    expect(filtered.code, filtered.stdout + filtered.stderr).toBe(0);
    expect(filtered.stderr).toBe("");
    expect(JSON.parse(filtered.stdout)).toEqual({
        supervisor: reported.supervisor,
        accounts: [exitedAccount],
    });
});

opsTest("status 在 TTY 上对齐状态面板，并按终端宽度缩短表头", async ({ cli, ops }) => {
    const pid = await ops.target();
    const selfHostPid = await ops.target();
    const startedAt = new Date(Date.now() - 65_000).toISOString();
    await ops.supervisor(pid, undefined, startedAt);
    await ops.account(pid, { kind: "supervisor-child", selfHostPid, restartCount: 2, startedAt });
    await ops.account(await ops.target(true), { uin: "20002", exitCode: 78 });

    const result = await cli.run(["status"], { FORCE_COLOR: "1", NO_COLOR: undefined }, ttyArgs);
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("\x1b[32m运行中\x1b[39m");
    expect(result.stdout).toContain("\x1b[33m已停止\x1b[39m");
    const [summary, header, ...accounts] = stripVTControlCharacters(result.stdout)
        .trimEnd()
        .split("\n");
    expect(summary).toMatch(new RegExp(`^Supervisor 运行中  PID ${pid}  \\d+m\\d+s$`, "u"));
    expect(header).toMatch(/^QQ +状态 +模式 +PID \(宿主 PID\) +运行时长 +重启次数 +退出码$/u);
    expect(accounts.sort()).toEqual([
        expect.stringMatching(
            new RegExp(
                `^${UIN} +运行中 +托管 +${pid} \\(${selfHostPid}\\) +\\d+m\\d+s +2 +-$`,
                "u",
            ),
        ),
        expect.stringMatching(/^20002 +已停止 +单账号 +\d+ +- +0 +78$/u),
    ]);

    const narrow = await cli.run(["status"], { CLI_TEST_COLUMNS: "52" }, ttyArgs);
    expect(narrow.code, narrow.stdout + narrow.stderr).toBe(0);
    const compact = stripVTControlCharacters(narrow.stdout);
    expect(compact).toMatch(/^QQ +状态 +模式 +PID\(宿主\) +时长 +重启 +码$/mu);
    expect(compact).toContain(`${pid} (${selfHostPid})`);
    for (const line of compact.trimEnd().split("\n")) {
        expect(line.replace(/[\u4e00-\u9fff]/gu, "  ").length).toBeLessThanOrEqual(52);
    }
});

cliTest("status 在没有状态文件时仍输出完整 JSON 对象", async ({ cli }) => {
    const result = await cli.run(["status"]);
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({ supervisor: null, accounts: [] });
});

cliTest.for(["status", "stop", "restart"])("%s 拒绝非法 -q 并退出 78", async (command, { cli }) => {
    const args = command === "status" ? [command, "--json"] : [command];
    const tracePath = join(cli.root, "unexpected-actions.jsonl");
    const result = await cli.run(
        [...args, "-q", "all"],
        { CLI_TEST_TRACE: tracePath, CLI_TEST_PIDS: "" },
        [...ttyArgs, "--import", PRELOAD],
    );
    expect(result.code, result.stdout + result.stderr).toBe(78);
    expect(result.stdout + result.stderr).toContain("QQ");
    expect(result.stdout).not.toContain(bannerStart);
    if (command === "status") {
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("QQ");
    }
    await expect(readFile(tracePath)).rejects.toMatchObject({ code: "ENOENT" });
});

opsTest("restart -q 只请求拉起目标账号", async ({ cli, ops }) => {
    await ops.account(await ops.target(true), { status: "exited" });
    const { actions } = await ops.run("restart", UIN);
    expect(actions).toEqual([
        JSON.stringify(["restart", cliEntry, "-q", UIN, "--data-dir", cli.dataDir]),
    ]);
});

function terminationActions(pid: number): string[] {
    if (process.platform === "win32") {
        return [JSON.stringify(["terminate", pid, "/PID", String(pid), "/T", "/F"])];
    }
    return [-pid, pid].map((target) => JSON.stringify(["terminate", target, "SIGTERM"]));
}

opsTest.runIf(supportsCmdline)(
    "stop 跳过命令行不匹配的 supervisor",
    { timeout: 40_000, concurrent: true },
    async ({ cli, ops }) => {
        const pid = await ops.target();
        await ops.supervisor(pid, "unrelated-supervisor-fingerprint");

        const { stdout, actions } = await ops.run("stop");
        expect(actions).toEqual([]);
        expect(stdout).toContain("命令行不匹配");
        await expect(readFile(join(cli.dataDir, "napuketto.stop"))).rejects.toMatchObject({
            code: "ENOENT",
        });
    },
);

opsTest.runIf(supportsCmdline)(
    "restart 跳过命令行不匹配的 boot，仍请求 detached 拉起",
    { timeout: 40_000, concurrent: true },
    async ({ cli, ops }) => {
        const pid = await ops.target();
        await ops.account(pid, { cmdline: "unrelated-boot-fingerprint" });

        const { stdout, actions } = await ops.run("restart");
        expect(actions).toEqual([JSON.stringify(["restart", cliEntry, "--data-dir", cli.dataDir])]);
        expect(stdout).toContain("命令行不匹配");
        expect(stdout).toContain("已 detached 拉起");
    },
);

opsTest(
    "stop 兼容旧 supervisor 状态缺少指纹",
    { timeout: 40_000, concurrent: true },
    async ({ ops }) => {
        const pid = await ops.target();
        await ops.supervisor(pid);

        const { stdout, actions } = await ops.run("stop");
        expect(actions).toEqual(terminationActions(pid));
        expect(stdout).toContain("supervisor 限时内未退出，树杀兜底");
    },
);

opsTest(
    "stop 兼容旧 boot 和 self-host 状态均缺少指纹",
    { timeout: 40_000, concurrent: true },
    async ({ ops }) => {
        const pid = await ops.target();
        const selfHostPid = await ops.target();
        await ops.account(pid, { selfHostPid });

        const { stdout, actions } = await ops.run("stop");
        expect(actions).toEqual([...terminationActions(pid), ...terminationActions(selfHostPid)]);
        expect(stdout).toContain("已发送停止（树杀）");
    },
);

opsTest(
    "stop 在 boot 已退出时跳过无指纹的 self-host",
    { timeout: 40_000, concurrent: true },
    async ({ ops }) => {
        const selfHostPid = await ops.target();
        const pid = await ops.target(true);
        await ops.account(pid, { selfHostPid });

        const { stdout, actions } = await ops.run("stop");
        expect(actions).toEqual([]);
        expect(stdout).toContain("缺少命令行指纹且无同树存活进程可佐证");
    },
);

opsTest.runIf(supportsCmdline)(
    "stop 仅终止指纹匹配的 boot 并跳过不匹配的 self-host",
    { timeout: 40_000, concurrent: true },
    async ({ ops }) => {
        const pid = await ops.target();
        const selfHostPid = await ops.target();
        await ops.account(pid, {
            cmdline: FIXTURE_ARG,
            selfHostPid,
            selfHostCmdline: "unrelated-self-host-fingerprint",
        });

        const { stdout, actions } = await ops.run("stop");
        expect(actions).toEqual(terminationActions(pid));
        expect(stdout).toContain("命令行不匹配");
    },
);
