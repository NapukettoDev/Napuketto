import { existsSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { EXIT_RECOVERABLE_HOST_FAILURE, watchStopSentinel } from "@napuketto/loader";

const optionValue = (name: string): string | undefined =>
    process.argv[process.argv.indexOf(name) + 1];

if (process.env["NAPUKETTO_SUPERVISOR_CHILD"] === "1") {
    const account = optionValue("-q");
    const dataRoot = optionValue("--data-dir");
    if (account === undefined || dataRoot === undefined) {
        throw new Error("Missing fixture account or data root");
    }
    if (process.env["TEST_HOST_IDENTITY"] === "1") {
        process.send?.({
            type: "host",
            selfHostPid: process.pid,
            selfHostCmdline: `fixture-${process.pid}`,
        });
    }
    process.stdout.write(`[12:00:00] INFO (fixture/${process.pid}): ready-${account}\n`);
    process.stdout.write(
        `NAPUTO_QR ${JSON.stringify({ qrcodeUrl: `https://example.invalid/qr/${account}` })}\n`,
    );
    if (process.env["TEST_CONSOLE_ACCOUNT_EXIT"] !== undefined) {
        await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
        process.exit(Number(process.env["TEST_CONSOLE_ACCOUNT_EXIT"]));
    } else {
        watchStopSentinel({
            account,
            dataRoot,
            pollMs: 25,
            onTrigger: () => {
                if (process.env["TEST_CONSOLE_IGNORE_STOP"] !== "1") {
                    process.exit(0);
                }
            },
        });
        setInterval(() => {
            if (existsSync(join(dataRoot, `recoverable-${account}`))) {
                process.exit(EXIT_RECOVERABLE_HOST_FAILURE);
            }
            if (existsSync(join(dataRoot, `log-${account}`))) {
                process.stdout.write(`[12:00:00] WARN (fixture/${process.pid}): tick-${account}\n`);
            }
        }, 50);
        await new Promise<void>(() => {
            // 模拟 boot 常驻，退出由停止哨兵或故障触发。
        });
    }
} else {
    if (process.env["TEST_MISSING_EXECUTABLE"] === "1")
        process.execPath = join(process.cwd(), "nonexistent-node.exe");
    if (process.stdin.isTTY !== true && process.env["TEST_CONSOLE_PIPE_INPUT"] !== "1") {
        Object.defineProperties(process.stdin, {
            isTTY: { value: true },
            setRawMode: { value: () => process.stdin },
        });
    }
    if (process.stdout.isTTY !== true) {
        Object.defineProperties(process.stdout, {
            isTTY: { value: true },
            columns: { value: Number(process.env["TEST_CONSOLE_COLUMNS"] ?? 28) },
        });
    }
}
