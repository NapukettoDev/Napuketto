import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { setTimeout } from "node:timers/promises";
import { expect } from "vitest";
import { cliEntry, cliTest, inheritedEnv } from "./support.js";

const UIN = "10001";
const OTHER = "10002";
const LOG_NAME = "napuketto.log";
const LOG_CONFIG = `[[accounts]]\nqq = "${UIN}"\n[log.file]\npath = "${LOG_NAME}"\n`;

function entry(account: string, msg: string): string {
    return JSON.stringify({ account, msg });
}

cliTest("logs filters exact account fields before tailing across file blocks", async ({ cli }) => {
    await mkdir(cli.dataDir);
    await writeFile(cli.configPath, LOG_CONFIG);
    const first = entry(UIN, "第一行");
    const second = JSON.stringify({ uin: Number(UIN), msg: "跨块：中文🙂" });
    const third = entry(UIN, "最后一行");
    const lines = [
        first,
        entry(OTHER, "q=10001"),
        second,
        entry(OTHER, "中文 ".repeat(30_000)),
        JSON.stringify({ account: OTHER, uin: UIN, msg: "belongs to the other account" }),
        "not JSON, mentions account 10001",
        third,
    ];
    await writeFile(join(cli.dataDir, LOG_NAME), lines.join("\r\n"));

    const result = await cli.run(["-q", UIN, "logs", "-n", "2"]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe(`${second}\n${third}\n`);
    const all = await cli.run(["logs", "-n", "2"]);
    expect(all.code, all.stderr).toBe(0);
    expect(all.stdout).toBe(`not JSON, mentions account 10001\n${third}\n`);
});

cliTest(
    "logs uses the inline file configuration and defaults to the last 50 lines",
    async ({ cli }) => {
        await mkdir(cli.dataDir);
        const expected = Array.from({ length: 60 }, (_, index) => entry(UIN, String(index)));
        const logPath = join(cli.dataDir, LOG_NAME);
        await writeFile(logPath, `${expected.join("\n")}\n`);
        const result = await cli.run(["logs"], {
            NAPUKETTO_CONFIG_JSON: JSON.stringify({ log: { file: { path: logPath } } }),
        });
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout).toBe(`${expected.slice(-50).join("\n")}\n`);
    },
);

cliTest(
    "logs explains absent log configuration and file, and rejects invalid options",
    async ({ cli }) => {
        const unconfigured = await cli.run(["logs"]);
        expect(unconfigured.code).toBe(1);
        expect(unconfigured.stdout).toBe("");
        expect(unconfigured.stderr).toContain(`[log.file]\npath = "${LOG_NAME}"`);
        await writeFile(cli.configPath, LOG_CONFIG);
        const missing = await cli.run(["logs"]);
        expect(missing.code).toBe(1);
        expect(missing.stderr).toContain(join(cli.dataDir, LOG_NAME));
        expect(missing.stderr).toContain("启动或重启 Napuketto");
        const invalidAccount = await cli.run(["logs", "-q", "all"]);
        expect(invalidAccount.code).toBe(78);
        expect(invalidAccount.stderr).toContain("QQ 号");
        const invalidCount = await cli.run(["logs", "-n", "2.5"]);
        expect(invalidCount.code).toBe(1);
        expect(invalidCount.stderr).toContain("非负整数");
    },
);

cliTest(
    "logs follows appended UTF-8 lines, detects replacement and exits on SIGINT",
    async ({ cli }) => {
        await mkdir(cli.dataDir);
        await writeFile(cli.configPath, LOG_CONFIG);
        const path = join(cli.dataDir, LOG_NAME);
        const existing = entry(UIN, "existing");
        await writeFile(path, `${existing}\n`);
        // Windows subprocess pipes have no console to deliver Ctrl+C. Deliver the same Node event.
        const bridge = "process.stdin.once('data', () => process.emit('SIGINT'));";
        const preload =
            process.platform === "win32"
                ? ["--import", `data:text/javascript,${encodeURIComponent(bridge)}`]
                : [];
        const child = spawn(
            process.execPath,
            [...preload, cliEntry, "-d", cli.dataDir, "logs", "-q", UIN, "-f"],
            {
                cwd: cli.root,
                env: { ...inheritedEnv, NAPUKETTO_CONFIG: cli.configPath },
                windowsHide: true,
                stdio: "pipe",
            },
        );
        const closed = once(child, "close");
        let output = "";
        let errors = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
            output += chunk;
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
            errors += chunk;
        });
        const current = entry(UIN, "新增🙂");
        const bytes = Buffer.from(`${current}\n`);
        const middle = bytes.indexOf(Buffer.from("🙂")) + 2;
        try {
            await expect.poll(() => output, { timeout: 4000 }).toBe(`${existing}\n`);
            await appendFile(path, `${entry(OTHER, "ignored")}\n`);
            await appendFile(path, bytes.subarray(0, middle));
            await setTimeout(350);
            expect(output).toBe(`${existing}\n`);
            await appendFile(path, bytes.subarray(middle));
            await expect.poll(() => output).toBe(`${existing}\n${current}\n`);
            await rename(path, join(cli.dataDir, "rotated.log"));
            const replacement = entry(UIN, "replacement");
            await writeFile(path, `${replacement}\n`);
            await expect.poll(() => output).toBe(`${existing}\n${current}\n${replacement}\n`);
            if (process.platform === "win32") {
                child.stdin.end("interrupt");
            } else {
                child.kill("SIGINT");
            }
            expect(await closed, errors).toEqual([0, null]);
        } finally {
            if (child.exitCode === null && child.signalCode === null) {
                child.kill();
            }
            await closed;
        }
    },
);
