import { join } from "node:path";
import process from "node:process";
import { clearScreenDown, cursorTo, type Interface, moveCursor, promises } from "node:readline";
import { stripVTControlCharacters, styleText } from "node:util";
import { attachConsoleLogSink, effectiveConsoleFormat, resolveCliLogConfig } from "../../logger.js";
import { accountDir, SUPERVISOR_CHILD_ENV } from "../state/index.js";
import {
    type ConsoleCommand,
    type ConsoleController,
    type ConsoleLogLevel,
    completeConsoleCommand,
    keepConsoleHistory,
    parseConsoleCommand,
    renderConsoleHelp,
} from "./commands.js";
import { parseQrLine, QR_LINE_PREFIX, renderQrAnsi } from "./qr.js";

export const CONSOLE_CHILD_ENV = "NAPUKETTO_CONSOLE_CHILD";

export function shouldEnableConsole(noInteractive: boolean | undefined, dataDir?: string): boolean {
    return (
        process.stdin.isTTY === true &&
        process.stdout.isTTY === true &&
        !noInteractive &&
        process.env["CI"] !== "true" &&
        effectiveConsoleFormat(resolveCliLogConfig(dataDir)) === "pretty" &&
        process.env[SUPERVISOR_CHILD_ENV] !== "1"
    );
}

interface CachedQr {
    qrcodeUrl: string;
    receivedAt: number;
}

const ACCOUNT_COLORS = [
    "black",
    "red",
    "green",
    "yellow",
    "blue",
    "magenta",
    "cyan",
    "white",
    "blackBright",
    "redBright",
    "greenBright",
    "yellowBright",
    "blueBright",
    "magentaBright",
    "cyanBright",
    "whiteBright",
] as const;

const LOG_RANKS = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60, silent: 100 };

function logRank(line: string): number | undefined {
    const level = /^\[[^\]]*\] (TRACE|DEBUG|INFO|WARN|ERROR|FATAL) \(/
        .exec(stripVTControlCharacters(line))?.[1]
        ?.toLowerCase();
    return LOG_RANKS[level as keyof typeof LOG_RANKS];
}

function qrBlock(uin: string, qr: CachedQr, dataRoot: string, columns: number): string[] {
    const label = ` QQ ${uin} `;
    const border = "─".repeat(label.length);
    const title = [`┌${border}┐`, `│${label}│`, `└${border}┘`];
    try {
        const lines = renderQrAnsi(qr.qrcodeUrl).split("\n");
        const width = Math.max(label.length + 2, stripVTControlCharacters(lines[0] ?? "").length);
        if (width < columns) {
            return [...title, ...lines];
        }
    } catch {
        // 超过编码容量时仍提供宿主保存的 PNG。
    }
    return [
        ...title,
        `URL ${qr.qrcodeUrl}`,
        `PNG ${join(accountDir(dataRoot, uin), "cache", "qr", "qrcode.png")}`,
    ];
}

export class TerminalConsole {
    readonly #rl: Interface;
    readonly #controller: ConsoleController;
    readonly #dataRoot: string;
    readonly #qr = new Map<string, CachedQr>();
    readonly #childRanks = new Map<string, number>();
    readonly #detachLogSink: () => void;
    #queue = Promise.resolve();
    #focus: string | undefined;
    #level: ConsoleLogLevel | undefined;
    #paused = false;
    #closed = false;
    #stopping = false;
    #statusVisible = false;
    #cursorVisible = false;
    readonly #defaultCliRank: number;
    readonly #colorize: boolean;

    constructor(controller: ConsoleController, dataRoot: string) {
        this.#controller = controller;
        this.#dataRoot = dataRoot;
        const cfg = resolveCliLogConfig();
        this.#defaultCliRank = LOG_RANKS[cfg.levels.cli ?? cfg.level];
        this.#colorize = cfg.colorize ?? true;
        this.#rl = promises.createInterface({
            input: process.stdin,
            output: process.stdout,
            terminal: true,
            prompt: "> ",
            historySize: 100,
            completer: (line: string) =>
                completeConsoleCommand(line, {
                    accounts: this.#controller.accounts(),
                    qrAccounts: [...this.#qr.keys()],
                }),
        });
        this.#detachLogSink = attachConsoleLogSink((record) => {
            if (this.#allowsLog(logRank(record) ?? LOG_RANKS.info, this.#defaultCliRank)) {
                this.writeLog(record);
            }
        });
        this.#rl.on("history", (history: string[]) => {
            if (history[0] !== undefined && !keepConsoleHistory(history[0])) {
                history.shift();
            }
        });
        this.#rl.on("line", (line) => {
            this.#cursorVisible = false;
            this.#drawPrompt(0);
            this.#queue = this.#queue
                .then(() => this.#run(line))
                .catch((err: unknown) => {
                    this.writeLog(err instanceof Error ? err.message : "指令执行失败");
                });
        });
        this.#rl.on("SIGINT", () => this.#shutdown(true));
        this.#rl.on("close", () => {
            this.#detachLogSink();
            if (!this.#closed) {
                this.#closed = true;
                this.#shutdown(false);
            }
        });
        process.stdout.on("resize", this.#onResize);
        this.#drawPrompt(0);
    }

    readonly #onResize = (): void => {
        this.writeBlock([]);
    };

    #shutdown(interrupt: boolean): void {
        const force = interrupt && this.#stopping;
        this.#stopping = true;
        try {
            this.#controller.shutdown(force);
        } catch (err) {
            this.writeLog(err instanceof Error ? err.message : "无法请求关停");
        }
    }

    #clearPrompt(): number {
        if (!this.#cursorVisible) {
            return 0;
        }
        const rows = this.#rl.getCursorPos().rows;
        moveCursor(process.stdout, 0, -rows - Number(this.#statusVisible));
        cursorTo(process.stdout, 0);
        clearScreenDown(process.stdout);
        return rows;
    }

    #drawPrompt(rows: number): void {
        this.#statusVisible = process.stdout.columns >= 60;
        if (this.#statusVisible) {
            const status = `QQ ${this.#focus ?? "all"}  |  log ${this.#paused ? "paused" : (this.#level ?? "config")}  |  help`;
            const text = this.#colorize ? styleText("dim", status) : status;
            process.stdout.write(`${text}\n`);
        }
        const dumb = process.env["TERM"] === "dumb";
        // readline 重绘会先回退到原输入行起点，预留同样的行数。
        if (rows > 0 && !dumb) {
            process.stdout.write("\n".repeat(rows));
        }
        this.#rl.prompt(true);
        if (dumb && this.#rl.line !== "") {
            // 部分支持 ANSI 的伪终端声明 TERM=dumb，此时 prompt 只写提示符。
            const { line, cursor } = this.#rl;
            const wrap = this.#rl.getCursorPos().cols === 0 ? " \r" : "";
            process.stdout.write(`${line.slice(0, cursor)}${wrap}\x1b7${line.slice(cursor)}\x1b8`);
        }
        this.#cursorVisible = true;
    }

    writeLog(line: string): void {
        this.writeBlock([line]);
    }

    writeBlock(lines: readonly string[]): void {
        const rows = this.#closed ? 0 : this.#clearPrompt();
        if (lines.length > 0) {
            process.stdout.write(`${lines.join("\n")}\n`);
        }
        if (!this.#closed) {
            this.#drawPrompt(rows);
        }
    }

    #allowsLog(rank: number, configuredRank = 0): boolean {
        return (
            !this.#paused &&
            rank >= (this.#level === undefined ? configuredRank : LOG_RANKS[this.#level])
        );
    }

    writeChildLine(uin: string, line: string): void {
        if (line.startsWith(QR_LINE_PREFIX)) {
            const qrcodeUrl = parseQrLine(line);
            if (qrcodeUrl !== undefined) {
                const qr = { qrcodeUrl, receivedAt: Date.now() };
                this.#qr.set(uin, qr);
                this.writeBlock(qrBlock(uin, qr, this.#dataRoot, process.stdout.columns));
            }
            return;
        }
        const rank = logRank(line);
        if (rank !== undefined) {
            this.#childRanks.set(uin, rank);
        }
        const effectiveRank = rank ?? this.#childRanks.get(uin) ?? LOG_RANKS.info;
        if ((this.#focus === undefined || this.#focus === uin) && this.#allowsLog(effectiveRank)) {
            const color = ACCOUNT_COLORS[Number(uin) % ACCOUNT_COLORS.length] ?? "cyan";
            const label = `[${uin}]`;
            const format: Parameters<typeof styleText>[0] =
                color === "black" ? [color, "bgWhite"] : color;
            this.writeLog(`${this.#colorize ? styleText(format, label) : label} ${line}`);
        }
    }

    forgetAccount(uin: string): void {
        this.#qr.delete(uin);
        this.#childRanks.delete(uin);
    }

    close(): void {
        process.stdout.off("resize", this.#onResize);
        if (!this.#closed) {
            this.#clearPrompt();
            this.#closed = true;
            this.#rl.close();
        }
    }

    async #run(line: string): Promise<void> {
        if (this.#stopping || this.#closed) {
            return;
        }
        const command = parseConsoleCommand(line);
        if (command === undefined) {
            return;
        }
        if ("error" in command) {
            this.writeLog(command.error);
            return;
        }
        if (
            "qq" in command &&
            command.qq !== undefined &&
            command.qq !== "all" &&
            !this.#controller.accounts().includes(command.qq)
        ) {
            this.writeLog(`未管理 QQ ${command.qq}`);
            return;
        }
        await this.#execute(command);
    }

    async #execute(command: ConsoleCommand): Promise<void> {
        switch (command.name) {
            case "help":
                this.writeBlock(renderConsoleHelp(command.topic));
                break;
            case "status":
                this.writeLog(this.#controller.status(command.qq, process.stdout.columns));
                break;
            case "qr":
                this.#printQr(command.qq);
                break;
            case "start":
                this.writeLog(this.#controller.start(command.qq));
                break;
            case "stop":
                if (command.qq === undefined || command.qq === "all") {
                    this.#shutdown(false);
                } else {
                    this.writeLog(this.#controller.stop(command.qq));
                }
                break;
            case "restart":
                this.writeLog(
                    this.#controller.restart(command.qq === "all" ? undefined : command.qq),
                );
                break;
            case "focus":
                this.#focus = command.qq === "all" ? undefined : command.qq;
                this.writeLog(`日志账号 ${command.qq}`);
                break;
            case "log":
                this.#updateLog(command);
                break;
            case "reload":
                await this.#reload();
                break;
            case "clear": {
                const rows = this.#clearPrompt();
                process.stdout.write("\x1b[2J\x1b[H");
                this.#drawPrompt(rows);
                break;
            }
        }
    }

    async #reload(): Promise<void> {
        const result = await this.#controller.reload();
        if (this.#focus !== undefined && !this.#controller.accounts().includes(this.#focus)) {
            this.#focus = undefined;
        }
        this.writeLog(result);
    }

    #updateLog(command: Extract<ConsoleCommand, { name: "log" }>): void {
        if (command.action === "level") {
            this.#level = command.level;
            this.writeLog(`日志级别 ${command.level}`);
        } else {
            this.#paused = command.action === "pause";
            this.writeLog(this.#paused ? "日志显示已暂停" : "日志显示已恢复");
        }
    }

    #printQr(qq: string | undefined): void {
        const entries = [...this.#qr]
            .filter(([uin]) => qq === undefined || qq === uin)
            .sort(([, first], [, second]) => second.receivedAt - first.receivedAt);
        if (entries.length === 0) {
            this.writeLog("没有缓存的登录二维码。");
            return;
        }
        for (const [uin, qr] of entries) {
            this.writeBlock(qrBlock(uin, qr, this.#dataRoot, process.stdout.columns));
        }
    }
}
