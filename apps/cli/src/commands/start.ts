/**
 * 默认动作（无子命令）用例：-q 单账号 / 多 -q supervisor / 无 -q 读配置拉起全部账号。
 * 这里只做编排，不 import commander；参数解析、帮助文案与退出码收敛在 cli/program.ts。
 */
import process from "node:process";
import { configError } from "@napuketto/kernel";
import { validateProtocolSections } from "../config/protocol-validate.js";
import { configuredAccount, parseCliQq } from "../config/schema.js";
import { loadCliConfigWithSource } from "../config/store.js";
import { configureCliLogger, logger } from "../logger.js";
import { runSingleAccount } from "../runtime/process/boot.js";
import { runSupervisor } from "../runtime/process/supervisor.js";
import { SUPERVISOR_CHILD_ENV } from "../runtime/state/index.js";

export interface StartOptions {
    noInteractive?: boolean;
    qq?: string[];
    dataDir?: string;
    qqPath?: string;
    stubDir?: string;
}

const BANNER = [
    "    _   __                  __        __  __",
    "   / | / /___ _____  __  __/ /_____  / /_/ /_____",
    "  /  |/ / __ `/ __ \\/ / / / //_/ _ \\/ __/ __/ __ \\",
    " / /|  / /_/ / /_/ / /_/ / ,< /  __/ /_/ /_/ /_/ /",
    "/_/ |_/\\__,_/ .___/\\__,_/_/|_|\\___/\\__/\\__/\\____/",
    "           /_/",
].join("\n");

/**
 * -q 列表入口校验：格式/占位值复用主配置规则，重复值直接报错。
 * ConfigError → exit 78；放在分发最前，非法值不会进入数据目录拼接或 supervisor。
 */
function parseQqList(qqs: string[]): string[] {
    const seen = new Set<string>();
    for (const qq of qqs) {
        parseCliQq(qq);
        if (seen.has(qq)) {
            throw configError(`-q/--qq 重复指定账号: "${qq}"（每个账号只能出现一次）`);
        }
        seen.add(qq);
    }
    return qqs;
}

/** 主命令分发：无 -q 读配置 supervisor 拉起 / 单 -q 单账号 / 多 -q supervisor。 */
export async function dispatchMainAction(opts: StartOptions): Promise<void> {
    const qqs = parseQqList(opts.qq ?? []);
    const loaded = await loadCliConfigWithSource(opts);
    await validateProtocolSections(loaded.config);
    const log = configureCliLogger(loaded.config.log, opts.dataDir);
    if (process.stdout.isTTY === true && log.banner) {
        process.stdout.write(`${BANNER}\n`);
    }
    const origin = process.env["NAPUKETTO_CONFIG_ORIGIN"];
    if (process.env[SUPERVISOR_CHILD_ENV] === "1" && origin && loaded.source === "inline") {
        loaded.path = origin;
        loaded.source = "file";
    } else if (loaded.source === "inline") {
        logger.info("配置来源: inline（NAPUKETTO_CONFIG_JSON）");
    }
    const { qq: _qq, ...common } = opts;
    const [only] = qqs;
    if (only !== undefined && qqs.length === 1) {
        configuredAccount(loaded.config, only);
        await runSingleAccount({ ...common, qq: only, loaded });
        return;
    }
    await runSupervisor(qqs.length ? { ...common, qqs } : common, loaded);
}
