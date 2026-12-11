import { readFile } from "node:fs/promises";
import process from "node:process";
import { styleText } from "node:util";
import { cancel, confirm, intro, log, outro, select, text } from "@clack/prompts";
import {
    configError,
    errorMessage,
    isRecord,
    kernelError,
    type LogFormat,
    type LogLevel,
    parseLogConfig,
    stringifyToml,
} from "@napuketto/kernel";
import { isInlineConfigActive } from "../../config/inline.js";
import { validateProtocolSections } from "../../config/protocol-validate.js";
import { validateSandboxConfigPaths } from "../../config/sandbox.js";
import { type CliAccountConfig, type CliConfig, parseCliConfig } from "../../config/schema.js";
import { CliConfigStore, resolveCliConfigSource } from "../../config/store.js";
import { type ProtocolName, qqInvalidReason, renderConfig } from "../../config/template.js";
import { configOutputRecord, renderChangeSummary } from "../../config/wizard/preview.js";
import {
    accountProtocols,
    answer,
    ConfigWizardCancelled,
    chooseAccountProtocols,
    editAccountProtocol,
    PROTOCOL_LABELS,
} from "./wizard-protocols.js";

const INLINE_READ_ONLY = "NAPUKETTO_CONFIG_JSON 当前为只读内联配置，无法写盘。";

export function configWizardUnavailableReason(interactive: boolean): string | undefined {
    if (
        interactive &&
        process.stdin.isTTY === true &&
        process.stdout.isTTY === true &&
        process.env["CI"]?.toLowerCase() !== "true"
    ) {
        return;
    }
    const guidance = "config edit 需要交互式终端。应用文件配置请使用 config apply <file>。";
    return isInlineConfigActive() ? `${INLINE_READ_ONLY}\n${guidance}` : guidance;
}

async function readSnapshot(path: string): Promise<string | undefined> {
    try {
        return await readFile(path, "utf8");
    } catch (err) {
        if (isRecord(err) && err["code"] === "ENOENT") {
            return;
        }
        throw configError(`读取配置文件失败: ${path}`, { cause: err });
    }
}

function accountLabel(account: CliAccountConfig): string {
    const protocols = accountProtocols(account).map((protocol) => PROTOCOL_LABELS[protocol]);
    return `${account.qq} · ${account.enabled === false ? "停用" : "启用"} · ${protocols.join("、") || "无协议"}`;
}

async function addAccount(config: CliConfig): Promise<void> {
    const qq = answer(
        await text({
            message: "请输入 QQ 号",
            validate(value) {
                const qq = value?.trim() ?? "";
                const reason = qqInvalidReason(qq);
                if (reason === "format") {
                    return "QQ 号必须是 5–11 位纯数字";
                }
                if (reason === "placeholder") {
                    return "请填写真实 QQ 号，不能使用模板占位值";
                }
                if (config.accounts.some((account) => account.qq === qq)) {
                    return "该 QQ 号已存在";
                }
                return;
            },
        }),
    ).trim();
    const account = await chooseAccountProtocols({ qq, enabled: true }, config.accounts, true);
    config.accounts.push(account);
}

async function editAccount(
    config: CliConfig,
    account: CliAccountConfig,
): Promise<CliAccountConfig> {
    const otherAccounts = config.accounts.filter(({ qq }) => qq !== account.qq);
    const action = answer(
        await select<ProtocolName | "enabled" | "protocols" | "back">({
            message: `编辑账号 ${account.qq}`,
            options: [
                { value: "enabled", label: account.enabled === false ? "启用账号" : "停用账号" },
                { value: "protocols", label: "增删协议" },
                ...accountProtocols(account).map((value) => ({
                    value,
                    label: `编辑 ${PROTOCOL_LABELS[value]}`,
                })),
                { value: "back", label: "返回" },
            ],
        }),
    );
    switch (action) {
        case "enabled":
            return { ...account, enabled: account.enabled === false };
        case "protocols":
            return await chooseAccountProtocols(account, otherAccounts, false);
        case "back":
            return account;
        default:
            return await editAccountProtocol(account, action, otherAccounts);
    }
}

async function selectAccount(config: CliConfig, action: "edit" | "delete"): Promise<void> {
    if (action === "delete" && config.accounts.length < 2) {
        log.warn("主配置必须保留至少一个账号。");
        return;
    }
    const account = answer(
        await select<CliAccountConfig | "back">({
            message: action === "edit" ? "选择要编辑的账号" : "选择要删除的账号",
            options: [
                ...config.accounts.map((value) => ({ value, label: accountLabel(value) })),
                { value: "back", label: "返回" },
            ],
        }),
    );
    if (account === "back") {
        return;
    }
    if (action === "edit") {
        const edited = await editAccount(config, account);
        config.accounts = config.accounts.map((entry) => (entry === account ? edited : entry));
    } else if (
        answer(await confirm({ message: `删除账号 ${account.qq}？`, initialValue: false }))
    ) {
        config.accounts = config.accounts.filter((entry) => entry !== account);
    }
}

async function editGlobalSettings(config: CliConfig): Promise<void> {
    config.autoRestart = answer(
        await confirm({
            message: "账号遇到可恢复故障后自动重启（autoRestart）？",
            initialValue: config.autoRestart,
        }),
    );
    const delay = String(config.restartDelayMs);
    config.restartDelayMs = Number(
        answer(
            await text({
                message: "重启延迟（restartDelayMs，毫秒）",
                placeholder: delay,
                defaultValue: delay,
                validate(input) {
                    const value = input || delay;
                    if (
                        !/^\d+$/.test(value) ||
                        !Number.isSafeInteger(Number(value)) ||
                        Number(value) <= 0
                    ) {
                        return "请输入正整数毫秒数";
                    }
                    return;
                },
            }),
        ),
    );
    config.nativeMediaPatch = answer(
        await confirm({
            message: "启用 Windows 旧版收图兼容补丁（nativeMediaPatch，会修改进程内存）？",
            initialValue: config.nativeMediaPatch,
        }),
    );

    const { format: currentFormat, ...existingLog } = config.log ?? parseLogConfig(undefined);
    const levels: LogLevel[] = ["trace", "debug", "info", "warn", "error", "fatal", "silent"];
    const formats: LogFormat[] = ["pretty", "single-line", "json"];
    const level = answer(
        await select<LogLevel>({
            message: "日志级别（log.level）",
            options: levels.map((value) => ({ value, label: value })),
            initialValue: existingLog.level,
        }),
    );
    const format = answer(
        await select<LogFormat | "auto">({
            message: "日志格式（log.format）",
            options: [
                { value: "auto", label: "根据终端自动选择" },
                ...formats.map((value) => ({ value, label: value })),
            ],
            initialValue: currentFormat ?? "auto",
        }),
    );
    config.log = { ...existingLog, level, ...(format === "auto" ? {} : { format }) };
}

interface WizardSession {
    store: CliConfigStore;
    dataRoot: string;
    snapshot: string | undefined;
    original: CliConfig;
}

type SaveChoice = "save" | "preview" | "back";

/** 完整 TOML 只在用户要求时展开：淡灰缩进逐行输出，保持无外框排版。 */
function showTomlPreview(preview: string): void {
    log.step("完整脱敏 TOML");
    log.message(
        preview.split("\n").map((line) => (line === "" ? "" : styleText("gray", `  ${line}`))),
    );
}

async function chooseSaveChoice(preview: string): Promise<SaveChoice> {
    while (true) {
        const choice = answer(
            await select<SaveChoice>({
                message: "保存配置？",
                options: [
                    { value: "save", label: "保存配置" },
                    { value: "preview", label: "查看完整脱敏 TOML" },
                    { value: "back", label: "返回继续编辑" },
                ],
                initialValue: "save",
            }),
        );
        if (choice !== "preview") {
            return choice;
        }
        showTomlPreview(preview);
    }
}

async function confirmSave(session: WizardSession, draft: CliConfig): Promise<boolean> {
    let parsed: CliConfig;
    let preview: string;
    try {
        parsed = parseCliConfig(draft);
        validateSandboxConfigPaths(parsed, session.dataRoot);
        await validateProtocolSections(parsed);
        preview = stringifyToml(configOutputRecord(parsed));
    } catch (err) {
        log.error(errorMessage(err));
        return false;
    }
    const summary = renderChangeSummary(session.original, parsed);
    if (summary.length === 0) {
        log.info("没有配置变更。");
        return false;
    }
    log.step("变更摘要");
    log.message(summary.map((line) => `  ${line}`));
    if ((await chooseSaveChoice(preview)) !== "save") {
        return false;
    }
    if ((await readSnapshot(session.store.path)) !== session.snapshot) {
        throw kernelError("配置文件已被其他进程修改，请重新打开向导。", "INVALID_PARAM");
    }
    await session.store.save(parsed);
    outro(`配置已保存到 ${session.store.path}`);
    return true;
}

function accountListLines(accounts: readonly CliAccountConfig[]): string[] {
    return accounts.length === 0
        ? ["  还没有账号"]
        : accounts.map((account) => `  ${accountLabel(account)}`);
}

async function runWizard(session: WizardSession): Promise<void> {
    const draft = structuredClone(session.original);
    intro("Napuketto 配置向导");
    while (true) {
        log.step("当前账号");
        log.message(accountListLines(draft.accounts));
        const action = answer(
            await select({
                message: "配置管理",
                options: [
                    { value: "add", label: "新增账号" },
                    { value: "edit", label: "编辑账号", disabled: draft.accounts.length === 0 },
                    {
                        value: "delete",
                        label: "删除账号",
                        disabled: draft.accounts.length < 2,
                        hint: "至少保留一个账号",
                    },
                    { value: "global", label: "全局与日志设置" },
                    { value: "save", label: "预览并保存" },
                    { value: "exit", label: "退出（不保存）" },
                ],
            }),
        );
        switch (action) {
            case "add":
                await addAccount(draft);
                break;
            case "edit":
            case "delete":
                await selectAccount(draft, action);
                break;
            case "global":
                await editGlobalSettings(draft);
                break;
            case "save":
                if (await confirmSave(session, draft)) {
                    return;
                }
                break;
            case "exit":
                outro("已退出，配置未保存。");
                return;
        }
    }
}

export async function cmdConfigWizard(opts: { dataDir?: string }): Promise<void> {
    const resolved = resolveCliConfigSource(opts);
    if (resolved.source === "inline") {
        throw kernelError(INLINE_READ_ONLY, "INVALID_PARAM");
    }
    const store = new CliConfigStore(resolved.dataRoot);
    const snapshot = await readSnapshot(store.path);
    const original =
        snapshot === undefined || snapshot.replaceAll("\r\n", "\n") === renderConfig()
            ? store.defaults
            : store.parseText(snapshot);
    try {
        await runWizard({ store, dataRoot: resolved.dataRoot, snapshot, original });
    } catch (err) {
        if (!(err instanceof ConfigWizardCancelled)) {
            throw err;
        }
        cancel("已取消，配置未保存。");
    }
}
