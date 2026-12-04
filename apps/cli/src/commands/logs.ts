import { once } from "node:events";
import process from "node:process";
import { stripVTControlCharacters } from "node:util";
import { getErrorCode, isRecord, kernelError } from "@napuketto/kernel";
import { parseCliQq } from "../config/schema.js";
import { resolveCliLogFile } from "../logger.js";
import { tailLog } from "../runtime/diagnostics/log-tail.js";

/** 剥离 VT 转义序列与 C1 控制字符，防止恶意日志内容向 TTY 注入终端控制指令。 */
function stripTerminalControls(text: string): string {
    return stripVTControlCharacters(text).replace(/[\u0080-\u009f]/gu, "");
}

export interface LogsOptions {
    qq?: string;
    lines?: string;
    follow?: boolean;
}

const LOG_FILE_HELP =
    '在生效的 napuketto.toml 中加入：\n\n[log.file]\npath = "napuketto.log"\n\n' +
    '若使用 NAPUKETTO_CONFIG_JSON，请设置 "log": {"file": {"path": "napuketto.log"}}。' +
    "启动或重启 Napuketto 以生成日志文件。";

function parseLineCount(value: string): number {
    const count = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(count)) {
        throw kernelError("-n/--lines 必须是非负整数", "INVALID_PARAM");
    }
    return count;
}

function matchesAccount(line: string, qq: string): boolean {
    let value: unknown;
    try {
        value = JSON.parse(line);
    } catch {
        return false;
    }
    if (!isRecord(value)) {
        return false;
    }
    const account = value["account"] ?? value["uin"];
    return account === qq || (typeof account === "number" && String(account) === qq);
}

export async function cmdLogs(dataRoot: string, opts: LogsOptions): Promise<void> {
    const qq = opts.qq === undefined ? undefined : parseCliQq(opts.qq);
    const limit = parseLineCount(opts.lines ?? "50");
    const path = resolveCliLogFile(dataRoot);
    if (path === undefined) {
        process.stderr.write(`尚未启用文件日志。${LOG_FILE_HELP}\n`);
        process.exitCode = 1;
        return;
    }

    const follow = opts.follow === true;
    const controller = new AbortController();
    const { signal } = controller;
    const stop = (): void => controller.abort();
    if (follow) {
        process.once("SIGINT", stop);
    }
    const sanitize = process.stdout.isTTY === true;
    try {
        const found = await tailLog(path, {
            limit,
            follow,
            signal,
            matches: (line) => qq === undefined || matchesAccount(line, qq),
            write: async (line) => {
                const output = sanitize ? stripTerminalControls(line) : line;
                if (!process.stdout.write(`${output}\n`)) {
                    await once(process.stdout, "drain", { signal });
                }
            },
        });
        if (!found) {
            process.stderr.write(`日志文件不存在：${path}。${LOG_FILE_HELP}\n`);
            process.exitCode = 1;
        }
    } catch (err) {
        if (getErrorCode(err) !== "ABORT_ERR" || !signal.aborted) {
            throw err;
        }
    } finally {
        process.off("SIGINT", stop);
    }
}
