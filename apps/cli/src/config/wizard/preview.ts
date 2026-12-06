import { isDeepStrictEqual, styleText } from "node:util";
import { isRecord, parseLogConfig } from "@napuketto/kernel";
import type { CliAccountConfig, CliConfig } from "../schema.js";
import { PROTOCOL_NAMES, type ProtocolName } from "../template.js";
import { isLoopbackHost, protocolListeners, type WizardListener } from "./listeners.js";

const SENSITIVE_KEY = /^(?:token|access[_-]?token|secret|password|authorization|api[_-]?key)$/i;
const URL_SCHEME = /^(?:https?|wss?):\/\//i;
const SENSITIVE_QUERY_KEY =
    /^(?:token|access[_-]?token|secret|key|api[_-]?key|password|authorization)$/i;

/** 脱敏 URL 中的 userinfo 与敏感查询参数；未命中敏感信息时原样返回。 */
export function maskUrlSecrets(raw: string): string {
    if (!URL_SCHEME.test(raw)) {
        return raw;
    }
    const parsed = URL.parse(raw);
    if (parsed === null) {
        return raw;
    }
    let changed = false;
    if (parsed.username !== "" || parsed.password !== "") {
        parsed.username = "***";
        parsed.password = "";
        changed = true;
    }
    for (const key of new Set(parsed.searchParams.keys())) {
        if (
            SENSITIVE_QUERY_KEY.test(key) &&
            parsed.searchParams.getAll(key).some((v) => v !== "")
        ) {
            parsed.searchParams.set(key, "***");
            changed = true;
        }
    }
    return changed ? parsed.toString() : raw;
}

function maskSecrets(value: unknown): unknown {
    if (typeof value === "string") {
        return maskUrlSecrets(value);
    }
    if (Array.isArray(value)) {
        return value.map(maskSecrets);
    }
    return isRecord(value) ? maskRecord(value) : value;
}

/** 空串表示未配置凭据，预览中保留该状态。 */
function maskRecord(record: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(record).map(([key, value]) => [
            key,
            SENSITIVE_KEY.test(key) && typeof value === "string" && value !== ""
                ? "***"
                : maskSecrets(value),
        ]),
    );
}

export function configOutputRecord(
    config: CliConfig,
    showSecrets?: boolean,
): Record<string, unknown> {
    const record = {
        dataDir: config.dataDir,
        autoRestart: config.autoRestart,
        restartDelayMs: config.restartDelayMs,
        accounts: config.accounts,
        nativeMediaPatch: config.nativeMediaPatch,
        ...(config.log === undefined ? {} : { log: config.log }),
    };
    return showSecrets === true ? record : maskRecord(record);
}

/** 账号变更项：`enabled` = 启停切换，其余为协议段变化。 */
type AccountFieldChange = ProtocolName | "enabled";

type AccountChange =
    | { kind: "added"; qq: string; account: CliAccountConfig }
    | { kind: "removed"; qq: string; account: CliAccountConfig }
    | {
          kind: "updated";
          qq: string;
          account: CliAccountConfig;
          fields: readonly AccountFieldChange[];
      };

type UpdatedAccountChange = Extract<AccountChange, { kind: "updated" }>;

const GLOBAL_CONFIG_FIELDS = [
    "dataDir",
    "autoRestart",
    "restartDelayMs",
    "nativeMediaPatch",
    "log",
] as const;

type GlobalConfigField = (typeof GLOBAL_CONFIG_FIELDS)[number];

interface ConfigChangeSet {
    globals: readonly GlobalConfigField[];
    accounts: readonly AccountChange[];
}

/** TOML 解析产物是无原型对象，structuredClone 草稿是普通对象：比较前统一成普通对象。 */
function canonicalValue(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(canonicalValue);
    }
    if (isRecord(value)) {
        return Object.fromEntries(
            Object.entries(value).map(([key, child]) => [key, canonicalValue(child)]),
        );
    }
    return value;
}

function sameConfigValue(previous: unknown, next: unknown): boolean {
    return isDeepStrictEqual(canonicalValue(previous), canonicalValue(next));
}

function accountChanges(previous: CliAccountConfig, next: CliAccountConfig): AccountFieldChange[] {
    const changes: AccountFieldChange[] = [];
    if ((previous.enabled ?? true) !== (next.enabled ?? true)) {
        changes.push("enabled");
    }
    for (const protocol of PROTOCOL_NAMES) {
        if (!sameConfigValue(previous[protocol], next[protocol])) {
            changes.push(protocol);
        }
    }
    return changes;
}

function diffConfig(previous: CliConfig, next: CliConfig): ConfigChangeSet {
    const globals = GLOBAL_CONFIG_FIELDS.filter(
        (field) => !sameConfigValue(previous[field], next[field]),
    );
    const accounts: AccountChange[] = [];
    const remaining = new Map(previous.accounts.map((account) => [account.qq, account]));
    for (const account of next.accounts) {
        const before = remaining.get(account.qq);
        if (before === undefined) {
            accounts.push({ kind: "added", qq: account.qq, account });
            continue;
        }
        remaining.delete(account.qq);
        const fields = accountChanges(before, account);
        if (fields.length > 0) {
            accounts.push({ kind: "updated", qq: account.qq, account, fields });
        }
    }
    for (const [qq, account] of remaining) {
        accounts.push({ kind: "removed", qq, account });
    }
    return { globals, accounts };
}

function fieldLabel(field: AccountFieldChange, next: CliAccountConfig): string {
    return field === "enabled" ? (next.enabled === false ? "停用" : "启用") : field;
}

export function summarizeConfigChanges(previous: CliConfig, next: CliConfig): string[] {
    const { globals, accounts } = diffConfig(previous, next);
    return [
        ...globals.map((field) => `更新 ${field}`),
        ...accounts.map((change) => {
            if (change.kind === "added") {
                return `新增账号 ${change.qq}`;
            }
            if (change.kind === "removed") {
                return `删除账号 ${change.qq}`;
            }
            const fields = change.fields.map((field) => fieldLabel(field, change.account));
            return `更新账号 ${change.qq}（${fields.join("、")}）`;
        }),
    ];
}

type StyleFormat = Parameters<typeof styleText>[0];

const ACCOUNT_CHANGE_STYLES: Record<
    AccountChange["kind"],
    { readonly symbol: string; readonly format: StyleFormat }
> = {
    added: { symbol: "+", format: "green" },
    updated: { symbol: "~", format: "cyan" },
    removed: { symbol: "-", format: "red" },
};

function hasCredential(value: unknown): boolean {
    return typeof value === "string" && value !== "";
}

function displayValue(value: unknown): string {
    if (value === undefined) {
        return "未设置";
    }
    if (typeof value === "string") {
        return value;
    }
    if (typeof value === "number" || typeof value === "boolean") {
        return String(value);
    }
    return JSON.stringify(value);
}

/** 回环监听省略主机名，保留 `:port` 形状；IPv6 端点按 URL 习惯加方括号。 */
function formatEndpoint(listener: WizardListener): string {
    if (isLoopbackHost(listener.host)) {
        return `:${listener.port}`;
    }
    const host = listener.host.includes(":") ? `[${listener.host}]` : listener.host;
    return `${host}:${listener.port}`;
}

function protocolDetail(protocol: ProtocolName, section: Record<string, unknown>): string {
    if (protocol === "kurobridge") {
        const url =
            typeof section["url"] === "string" && section["url"] !== ""
                ? maskUrlSecrets(section["url"])
                : "未配置地址";
        const token = hasCredential(section["token"]) ? ", token=***" : "";
        return `kurobridge (${url}${token})`;
    }
    const listeners = protocolListeners(protocol, section);
    const endpoints =
        listeners.length === 0 ? "未配置监听" : listeners.map(formatEndpoint).join(", ");
    const token = listeners.some((listener) => hasCredential(listener.token)) ? ", token=***" : "";
    return `${protocol} (${endpoints}${token})`;
}

function presentProtocols(account: CliAccountConfig): ProtocolName[] {
    return PROTOCOL_NAMES.filter((protocol) => Object.keys(account[protocol] ?? {}).length > 0);
}

function describeProtocolSelection(account: CliAccountConfig): string[] {
    const protocols = presentProtocols(account);
    return protocols.length === 0
        ? ["无协议"]
        : protocols.map((protocol) => protocolDetail(protocol, account[protocol] ?? {}));
}

function describeUpdatedFields(change: UpdatedAccountChange): string[] {
    return change.fields.map((field) => {
        if (field === "enabled") {
            return styleText("yellow", change.account.enabled === false ? "已停用" : "已启用");
        }
        if (change.account[field] === undefined) {
            return `${field}（已移除）`;
        }
        return protocolDetail(field, change.account[field] ?? {});
    });
}

function describeAccount(change: AccountChange): string {
    const parts =
        change.kind === "updated"
            ? describeUpdatedFields(change)
            : describeProtocolSelection(change.account);
    return [change.qq, ...parts].join(" · ");
}

/** 展平嵌套配置为 `a.b = value`；undefined 表示无值，不产生条目。 */
function flattenConfig(prefix: string, value: unknown, out: Map<string, unknown>): void {
    if (!isRecord(value)) {
        if (prefix !== "") {
            out.set(prefix, value);
        }
        return;
    }
    for (const [key, child] of Object.entries(value)) {
        if (child === undefined) {
            continue;
        }
        flattenConfig(prefix === "" ? key : `${prefix}.${key}`, child, out);
    }
}

/**
 * 日志项只列实际变化的键。缺省日志段与默认值等价，展开默认值只会制造噪声：
 * 两侧先按 parseLogConfig 的缺省值归一，全部一致时退化为一行说明。
 */
function logChangeLines(previous: CliConfig, next: CliConfig, masked: unknown): string[] {
    const before = new Map<string, unknown>();
    const after = new Map<string, unknown>();
    const shown = new Map<string, unknown>();
    flattenConfig("", previous.log ?? parseLogConfig(undefined), before);
    flattenConfig("", next.log ?? parseLogConfig(undefined), after);
    flattenConfig("", masked, shown);
    const lines: string[] = [];
    for (const key of new Set([...before.keys(), ...after.keys()])) {
        if (isDeepStrictEqual(before.get(key), after.get(key))) {
            continue;
        }
        lines.push(`log.${key} = ${displayValue(shown.get(key))}`);
    }
    if (lines.length === 0 && !sameConfigValue(previous.log, next.log)) {
        return ["log = 默认配置"];
    }
    return lines;
}

function globalChangeLines(
    field: GlobalConfigField,
    previous: CliConfig,
    next: CliConfig,
    output: Record<string, unknown>,
): string[] {
    if (field === "log") {
        return logChangeLines(previous, next, output["log"]);
    }
    return [`${field} = ${displayValue(output[field])}`];
}

/**
 * 无外框的语义化变更摘要（一行一条，供 log.message 直接输出）：
 * 账号增删改用 `+` / `~` / `-` 与语义色标注，端点与凭据标记沿用 configOutputRecord 的脱敏结果。
 */
export function renderChangeSummary(previous: CliConfig, next: CliConfig): string[] {
    const changes = diffConfig(previous, next);
    const output = configOutputRecord(next);
    const lines = changes.globals.flatMap((field) =>
        globalChangeLines(field, previous, next, output).map(
            (line) => `${styleText("cyan", "~")} ${line}`,
        ),
    );
    for (const change of changes.accounts) {
        const style = ACCOUNT_CHANGE_STYLES[change.kind];
        lines.push(`${styleText(style.format, style.symbol)} ${describeAccount(change)}`);
    }
    return lines;
}
