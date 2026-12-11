/**
 * commander 装配层：全局选项、banner、子命令注册、默认动作分发。只做 CLI 契约适配
 * （参数/帮助/输出/退出码），禁止在此写业务逻辑；用例实现见 commands/。
 */
import process from "node:process";
import { configError, resolveDataRoot } from "@napuketto/kernel";
import { Command } from "commander";
import {
    cmdConfigApply,
    cmdConfigInit,
    cmdConfigList,
    cmdConfigToken,
    cmdConfigValidate,
} from "../commands/config/commands.js";
import { cmdConfigWizard, configWizardUnavailableReason } from "../commands/config/wizard.js";
import { cmdDoctor } from "../commands/doctor.js";
import { cmdLogs } from "../commands/logs.js";
import { cmdRestart, cmdStatus, cmdStop } from "../commands/ops.js";
import { cmdQqUpdate } from "../commands/qq-update.js";
import { dispatchMainAction, runSupervisorCommand } from "../commands/start.js";
import { resolveCliLogConfig } from "../logger.js";
import { handleActionError } from "./error.js";
import { cliVersion } from "./version.js";

/** commander collect：累积 -q 多值。 */
function collectQq(value: string, prev: string[]): string[] {
    prev.push(value);
    return prev;
}

/** 启动字符画（Napuketto 品牌标识，内嵌；art 含反引号/反斜杠，用数组逐行转义）。 */
const BANNER = [
    "    _   __                  __        __  __",
    "   / | / /___ _____  __  __/ /_____  / /_/ /_____",
    "  /  |/ / __ `/ __ \\/ / / / //_/ _ \\/ __/ __/ __ \\",
    " / /|  / /_/ / /_/ / /_/ / ,< /  __/ /_/ /_/ /_/ /",
    "/_/ |_/\\__,_/ .___/\\__,_/_/|_|\\___/\\__/\\__/\\____/",
    "           /_/",
].join("\n");

/** 读主命令已解析的 data-dir（-d 定义在主命令，子命令经此共享）。 */
function rootDataDir(program: Command): { dataDir?: string } {
    const { dataDir } = program.opts<{ dataDir?: string }>();
    return dataDir === undefined ? {} : { dataDir };
}

function registerConfigWizard(config: Command, program: Command): void {
    async function openWizard(explicit: boolean): Promise<void> {
        const unavailable = configWizardUnavailableReason(
            program.opts<{ interactive: boolean }>().interactive,
        );
        if (unavailable !== undefined) {
            if (explicit) {
                process.stderr.write(`${unavailable}\n`);
                process.exitCode = 1;
            } else {
                config.outputHelp();
            }
            return;
        }
        try {
            await cmdConfigWizard(rootDataDir(program));
        } catch (err) {
            handleActionError(err, "stderr");
        }
    }

    config.action(() => openWizard(false));
    config
        .command("edit")
        .description("打开交互式配置向导")
        .action(() => openWizard(true));
    config.command("token").description("生成随机 Token").action(cmdConfigToken);
}

/** 注册 config 子命令，沿用主命令 -d 选项。 */
function registerConfigCommands(program: Command): void {
    const configCmd = program.command("config").description("全局配置管理（napuketto.toml）");
    configCmd.configureHelp({ showGlobalOptions: true });
    registerConfigWizard(configCmd, program);
    configCmd
        .command("init")
        .description("生成默认全局配置")
        .action(async () => {
            try {
                await cmdConfigInit(rootDataDir(program));
            } catch (err) {
                handleActionError(err);
            }
        });
    configCmd
        .command("list")
        .description("列出全局配置与账号配置")
        .option("--show-secrets", "输出明文敏感字段（协议 token 等；默认脱敏）")
        .action(async (opts: { showSecrets?: boolean }) => {
            try {
                await cmdConfigList({
                    ...rootDataDir(program),
                    ...(opts.showSecrets === true ? { showSecrets: true } : {}),
                });
            } catch (err) {
                handleActionError(err);
            }
        });
    configCmd
        .command("apply <file>")
        .description("应用外部配置（TOML/JSON，校验后写回全局配置）")
        .option("--show-secrets", "输出明文敏感字段（协议 token 等；默认脱敏）")
        .action(async (file: string, opts: { showSecrets?: boolean }) => {
            try {
                await cmdConfigApply(file, {
                    ...rootDataDir(program),
                    ...(opts.showSecrets === true ? { showSecrets: true } : {}),
                });
            } catch (err) {
                handleActionError(err);
            }
        });
    // config validate：宿主拉起前预检；exit 0 合法 / 78 校验失败
    // （与运行时同一校验器与错误文案）/ 1 用法错误。纯只读（文件缺失不落模板）。
    configCmd
        .command("validate")
        .description(
            "校验配置（--config <path> / --config-json <json> 二选一；无参 = 校验生效配置）",
        )
        .option("--config <path>", "待校验配置文件路径（.toml/.json 按扩展名解析）")
        .option("--config-json <json>", "待校验内联配置 JSON 文本")
        .action(async (opts: { config?: string; configJson?: string }) => {
            try {
                const result = await cmdConfigValidate({
                    configPath: opts.config,
                    configJson: opts.configJson,
                    ...rootDataDir(program),
                });
                // 校验结果为功能输出（宿主 grep 消费），保持原样 stdout 单行
                process.stdout.write(
                    result.source === "inline"
                        ? "配置校验通过（来源: inline）\n"
                        : `配置校验通过（来源: file ${result.path}）\n`,
                );
            } catch (err) {
                handleActionError(err);
            }
        });
}

/** 注册 supervisor 子命令（读主配置 accounts 批量拉起；-d / --qq-path 复用主命令 option）。 */
function registerSupervisorCommand(program: Command): void {
    program
        .command("supervisor")
        .description("多账号编排（读全局配置 accounts 拉起子进程）")
        .option("--no-interactive", "禁用运行期交互控制台")
        .action(async (opts: { interactive: boolean }) => {
            try {
                const { dataDir, qqPath, interactive } = program.opts<{
                    dataDir?: string;
                    qqPath?: string;
                    interactive: boolean;
                }>();
                await runSupervisorCommand({
                    noInteractive: !interactive || !opts.interactive,
                    ...(dataDir === undefined ? {} : { dataDir }),
                    ...(qqPath === undefined ? {} : { qqPath }),
                });
            } catch (err) {
                handleActionError(err);
            }
        });
}

/** 运维子命令公共壳：解析数据根并分发选项。 */
function opsAction<Options extends { qq?: string }>(
    program: Command,
    run: (dataRoot: string, opts: Options) => void | Promise<void>,
    onError: (err: unknown) => void = handleActionError,
): (opts: Options) => Promise<void> {
    return async (opts) => {
        try {
            // Commander 在根命令消费全局 -q，位置可在子命令前后。
            const { qq = [] } = program.opts<{ qq?: string[] }>();
            if (qq.length > 1) {
                throw configError("运维命令的 -q/--qq 只接受一个 QQ 号");
            }
            const [uin] = qq;
            const dataRoot = resolveDataRoot(rootDataDir(program).dataDir);
            await run(dataRoot, uin === undefined ? opts : { ...opts, qq: uin });
        } catch (err) {
            onError(err);
        }
    };
}

/** 注册运维子命令。 */
function registerOpsCommands(program: Command): void {
    program
        .command("doctor")
        .description("只读诊断生效配置、监听端口与本机启动条件")
        .configureHelp({ showGlobalOptions: true })
        .option("--json", "以 JSON 输出（stdout 非终端时默认启用）")
        .action(async (opts: { json?: boolean }) => {
            try {
                const overrides = program.opts<{ qqPath?: string; stubDir?: string }>();
                await cmdDoctor({ ...rootDataDir(program), ...overrides, ...opts });
            } catch (err) {
                handleActionError(err, "stderr");
            }
        });
    program
        .command("logs")
        .description("查看或跟踪配置的文件日志（可用 -q 过滤账号）")
        .configureHelp({ showGlobalOptions: true })
        .option("-n, --lines <lines>", "输出最后 N 行", "50")
        .option("-f, --follow", "持续跟踪新日志，按 Ctrl+C 退出")
        .action(opsAction(program, cmdLogs, (err) => handleActionError(err, "stderr")));
    program
        .command("status")
        .description("查看 Supervisor 与各账号的运行状态")
        .configureHelp({ showGlobalOptions: true })
        .option("--json", "以 JSON 输出（stdout 非终端时默认启用）")
        .action(opsAction(program, cmdStatus, (err) => handleActionError(err, "stderr")));
    program
        .command("stop")
        .description(
            "停止账号进程树（无 -q 停 supervisor 全部；-q 停单账号，supervisor 守护时会自动拉起）",
        )
        .configureHelp({ showGlobalOptions: true })
        .action(opsAction(program, cmdStop));
    program
        .command("restart")
        .description("重启账号（无 -q 重启 supervisor 全量；-q 重启单账号；detached 拉起）")
        .configureHelp({ showGlobalOptions: true })
        .action(opsAction(program, cmdRestart));
}

function registerQqCommand(program: Command): void {
    program
        .command("qq")
        .description("管理受管 QQ 启动构件")
        .command("update")
        .description("准备包内清单已知的最新同平台、同架构 QQ 构件")
        .configureHelp({ showGlobalOptions: true })
        .action(async () => {
            try {
                await cmdQqUpdate(resolveDataRoot(rootDataDir(program).dataDir));
            } catch (err) {
                handleActionError(err, "stderr");
            }
        });
}

/** 注册主命令 action（-q 单账号 / 多 -q supervisor / 无 -q 读配置 supervisor 拉起）。 */
function registerMainAction(program: Command): void {
    program.action(
        async (opts: {
            qq?: string[];
            dataDir?: string;
            qqPath?: string;
            stubDir?: string;
            interactive: boolean;
        }) => {
            try {
                await dispatchMainAction({ ...opts, noInteractive: !opts.interactive });
            } catch (err) {
                handleActionError(err);
            }
        },
    );
}

/** 入口：注册全部子命令与主命令后解析。 */
export function main(): void {
    const program = new Command();
    program
        .name("napuketto")
        .version(cliVersion())
        .description("Napuketto QQ 机器人框架（Milky、OneBot 11、Satori、KuroBridge）");

    program
        .option(
            "-q, --qq <uin>",
            "QQ 号（启动时可重复；运维命令只接受一个目标账号）",
            collectQq,
            [],
        )
        .option("-d, --data-dir <dir>", "数据根目录（缺省 <项目根>/.napuketto）")
        .option("--no-interactive", "禁用运行期控制台与配置向导交互")
        .option("--qq-path <path>", "QQ 安装路径（联调覆盖）")
        .option("--stub-dir <dir>", "Windows 启动用的 QQNT.dll stub 目录（默认使用内置文件）");

    // 独立输出的命令自行处理配置问题，避免 logger 预读阻止命令生成报告。
    program.hook("preAction", (_command, actionCommand) => {
        const name = actionCommand.name();
        if (["status", "doctor", "logs", "config", "edit", "token", "update"].includes(name)) {
            return;
        }
        const cfg = resolveCliLogConfig(rootDataDir(program).dataDir);
        if (
            (actionCommand === program || name === "supervisor") &&
            process.stdout.isTTY === true &&
            cfg.banner
        ) {
            process.stdout.write(`${BANNER}\n`);
        }
    });

    registerConfigCommands(program);
    registerSupervisorCommand(program);
    registerOpsCommands(program);
    registerQqCommand(program);
    registerMainAction(program);

    program.parseAsync(process.argv).catch(handleActionError);
}
