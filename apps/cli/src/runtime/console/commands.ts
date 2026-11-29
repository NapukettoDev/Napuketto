export const CONSOLE_LOG_LEVELS = ["trace", "debug", "info", "warn", "error", "silent"] as const;
export type ConsoleLogLevel = (typeof CONSOLE_LOG_LEVELS)[number];

export interface ConsoleController {
    accounts(): readonly string[];
    status(qq: string | undefined, columns: number): string;
    start(qq: string): string;
    stop(qq: string): string;
    restart(qq: string | undefined): string;
    reload(): Promise<string>;
    shutdown(force: boolean): void;
}

const COMMANDS = {
    help: { aliases: ["?"], usage: "help [cmd]", description: "显示指令帮助" },
    status: { aliases: ["ps", "list"], usage: "status [qq]", description: "查看进程状态" },
    qr: { aliases: ["qrcode"], usage: "qr [qq]", description: "重打登录二维码" },
    start: { aliases: [], usage: "start <qq>", description: "启动指定账号" },
    stop: {
        aliases: ["quit", "exit"],
        usage: "stop [qq|all]",
        description: "停止账号或退出控制台",
    },
    restart: { aliases: [], usage: "restart [qq|all]", description: "重启账号并清零退避" },
    focus: { aliases: ["only"], usage: "focus <qq|all>", description: "筛选账号日志" },
    log: {
        aliases: [],
        usage: "log level <trace|debug|info|warn|error|silent> / log pause / log resume",
        description: "控制终端日志",
    },
    reload: { aliases: [], usage: "reload", description: "重载配置中的启用账号" },
    clear: { aliases: ["cls"], usage: "clear", description: "清屏" },
} satisfies Record<string, CommandHelp>;

interface CommandHelp {
    aliases: string[];
    usage: string;
    description: string;
}

type CommandName = keyof typeof COMMANDS;

const COMMAND_NAMES = new Map<string, CommandName>();
for (const name of Object.keys(COMMANDS) as CommandName[]) {
    COMMAND_NAMES.set(name, name);
    for (const alias of COMMANDS[name].aliases) {
        COMMAND_NAMES.set(alias, name);
    }
}

export type ConsoleCommand =
    | { name: "help"; topic: CommandName | undefined }
    | { name: "status" | "qr" | "stop" | "restart"; qq: string | undefined }
    | { name: "start" | "focus"; qq: string }
    | { name: "log"; action: "pause" | "resume" }
    | { name: "log"; action: "level"; level: ConsoleLogLevel }
    | { name: "reload" | "clear" };

type ParsedConsoleInput = ConsoleCommand | { error: string } | undefined;

function logLevel(value: string | undefined): value is ConsoleLogLevel {
    return CONSOLE_LOG_LEVELS.some((level) => level === value);
}

function parseLogCommand(args: readonly string[]): ConsoleCommand | { error: string } {
    const [action, level] = args;
    if (args.length === 1 && (action === "pause" || action === "resume")) {
        return { name: "log", action };
    }
    if (args.length === 2 && action === "level" && logLevel(level)) {
        return { name: "log", action, level };
    }
    return { error: `用法：${COMMANDS.log.usage}` };
}

function parseHelpCommand(arg: string | undefined): ParsedConsoleInput {
    const topic = arg === undefined ? undefined : COMMAND_NAMES.get(arg);
    return arg !== undefined && topic === undefined
        ? { error: "未知指令，输入 help 查看帮助。" }
        : { name: "help", topic };
}

export function parseConsoleCommand(line: string): ParsedConsoleInput {
    const input = line.trim().replace(/^\//, "");
    if (input === "") {
        return undefined;
    }
    const [token = "", ...args] = input.toLowerCase().split(/\s+/);
    const name = COMMAND_NAMES.get(token);
    if (name === undefined) {
        return { error: "未知指令，输入 help 查看帮助。" };
    }
    if (name === "log") {
        return parseLogCommand(args);
    }
    if (args.length <= 1) {
        return parseArgument(name, args[0]);
    }
    return { error: `用法：${COMMANDS[name].usage}` };
}

function parseArgument(
    name: Exclude<CommandName, "log">,
    arg: string | undefined,
): ParsedConsoleInput {
    const isAccount = arg !== undefined && /^\d{5,11}$/.test(arg);
    switch (name) {
        case "help":
            return parseHelpCommand(arg);
        case "start":
            if (isAccount) return { name, qq: arg };
            break;
        case "focus":
            if (isAccount || arg === "all") return { name, qq: arg };
            break;
        case "stop":
        case "restart":
            if (isAccount || arg === undefined || arg === "all") return { name, qq: arg };
            break;
        case "status":
        case "qr":
            if (isAccount || arg === undefined) return { name, qq: arg };
            break;
        case "reload":
        case "clear":
            if (arg === undefined) return { name };
            break;
    }
    return { error: `用法：${COMMANDS[name].usage}` };
}

export function renderConsoleHelp(topic: CommandName | undefined): string[] {
    const entries: CommandHelp[] =
        topic === undefined ? Object.values(COMMANDS) : [COMMANDS[topic]];
    return entries.map(({ usage, aliases, description }) => {
        const aliasText = aliases.length === 0 ? "" : `（别名 ${aliases.join("、")}）`;
        return `${usage}${aliasText}  ${description}`;
    });
}

interface CompletionContext {
    accounts: readonly string[];
    qrAccounts: readonly string[];
}

function argumentCandidates(
    name: CommandName | undefined,
    args: readonly string[],
    context: CompletionContext,
): readonly string[] {
    if (name === "log") {
        if (args.length === 0) return ["level", "pause", "resume"];
        return args.length === 1 && args[0] === "level" ? CONSOLE_LOG_LEVELS : [];
    }
    if (args.length !== 0) {
        return [];
    }
    switch (name) {
        case "help":
            return [...COMMAND_NAMES.keys()];
        case "qr":
            return context.qrAccounts;
        case "status":
        case "start":
            return context.accounts;
        case "stop":
        case "restart":
        case "focus":
            return [...context.accounts, "all"];
        default:
            return [];
    }
}

export function completeConsoleCommand(
    line: string,
    context: CompletionContext,
): [string[], string] {
    const tokens = line.trimStart().toLowerCase().split(/\s+/);
    const partial = tokens.pop() ?? "";
    const [command, ...args] = tokens;
    const candidates =
        command === undefined
            ? [...COMMAND_NAMES.keys()].map((name) => (partial.startsWith("/") ? `/${name}` : name))
            : argumentCandidates(COMMAND_NAMES.get(command.replace(/^\//, "")), args, context);
    const prefix = line.slice(0, line.length - partial.length);
    return [
        candidates.filter((value) => value.startsWith(partial)).map((value) => prefix + value),
        line,
    ];
}

export function keepConsoleHistory(line: string): boolean {
    const parsed = parseConsoleCommand(line);
    return parsed !== undefined && !("error" in parsed);
}
