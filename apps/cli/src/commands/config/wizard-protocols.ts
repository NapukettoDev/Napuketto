import {
    type CANCEL_SYMBOL,
    isCancel,
    log,
    multiselect,
    password,
    select,
    text,
} from "@clack/prompts";
import { configError, isRecord, parseToml } from "@napuketto/kernel";
import type { CliAccountConfig } from "../../config/schema.js";
import { PROTOCOL_NAMES, type ProtocolName, renderConfig } from "../../config/template.js";
import {
    DEFAULT_LISTENER_HOST,
    type ListenerRef,
    MAX_LISTENER_PORT,
    occupiedListenerPorts,
    protocolListeners,
    requiresListenerToken,
    suggestListenerPort,
    type WizardListener,
} from "../../config/wizard/listeners.js";
import { generateConfigToken } from "./commands.js";

export const PROTOCOL_LABELS: Record<ProtocolName, string> = {
    onebot11: "OneBot 11",
    satori: "Satori",
    kurobridge: "KuroBridge",
    milky: "Milky",
};

export class ConfigWizardCancelled extends Error {}

export function answer<T>(value: T | typeof CANCEL_SYMBOL): T {
    if (isCancel(value)) {
        throw new ConfigWizardCancelled();
    }
    return value;
}

export function accountProtocols(account: CliAccountConfig): ProtocolName[] {
    return PROTOCOL_NAMES.filter((protocol) => Object.keys(account[protocol] ?? {}).length > 0);
}

async function askToken(current: string | undefined, host?: string): Promise<string | undefined> {
    const required = host !== undefined && requiresListenerToken(host, current);
    if (required) {
        log.warn("非回环监听必须设置有效 Token，可立即生成随机 Token。");
    }
    const choice = answer(
        await select({
            message: "Token",
            options: [
                { value: "generate", label: "生成随机 Token" },
                { value: "input", label: "输入 Token", hint: "隐藏输入" },
                { value: "keep", label: current ? "保留现有 Token" : "不设置", disabled: required },
            ],
            initialValue: required || current === undefined ? "generate" : "keep",
        }),
    );
    if (choice === "generate") {
        return generateConfigToken();
    }
    if (choice === "keep") {
        return current;
    }
    return answer(
        await password({
            message: "输入 Token",
            validate(input) {
                const value = input ?? "";
                if (
                    value.trim() === "" ||
                    (host !== undefined && requiresListenerToken(host, value))
                ) {
                    return "请输入有效的非空 Token";
                }
                return;
            },
        }),
    );
}

function listenerLabel(ref: ListenerRef): string {
    if (ref.protocol === "milky") {
        return "Milky HTTP";
    }
    const transport = ref.field === "httpServers" ? "HTTP" : "WS";
    return `${PROTOCOL_LABELS[ref.protocol]} ${transport} #${ref.index + 1}`;
}

async function askPort(
    label: string,
    current: number,
    occupied: ReadonlySet<number>,
): Promise<number> {
    const start =
        Number.isInteger(current) && current >= 0 && current <= MAX_LISTENER_PORT ? current : 1;
    const suggestion = suggestListenerPort(start, occupied);
    if (occupied.has(current)) {
        log.warn(
            suggestion === undefined
                ? `端口 ${current} 已被占用，请选择其他端口。`
                : `端口 ${current} 已被占用，建议使用 ${suggestion}。`,
        );
    }
    const fallback = suggestion === undefined ? undefined : String(suggestion);
    const input = answer(
        await text({
            message: `${label} 监听端口`,
            ...(fallback === undefined ? {} : { defaultValue: fallback, placeholder: fallback }),
            validate(input) {
                const value = input || fallback || "";
                const port = Number(value);
                if (!/^\d+$/.test(value) || port > MAX_LISTENER_PORT) {
                    return "请输入 0–65535 的整数（0 由系统分配）";
                }
                if (occupied.has(port)) {
                    const next = suggestListenerPort(port, occupied);
                    return next === undefined ? "端口已被占用" : `端口已被占用，建议使用 ${next}`;
                }
                return;
            },
        }),
    );
    return Number(input);
}

interface ListenerUpdate {
    host: string;
    port: number;
    enabled?: boolean;
    token?: string;
}

function updateListener(account: CliAccountConfig, ref: ListenerRef, patch: ListenerUpdate): void {
    const section = account[ref.protocol] ?? {};
    if (ref.protocol === "milky") {
        account.milky = { ...section, ...patch };
        return;
    }
    const current = section[ref.field];
    const entries: unknown[] = Array.isArray(current) ? [...current] : [];
    const original = entries[ref.index];
    entries[ref.index] = { ...(isRecord(original) ? original : {}), ...patch };
    account[ref.protocol] = { ...section, [ref.field]: entries };
}

async function configureListener(
    account: CliAccountConfig,
    listener: WizardListener,
    otherAccounts: readonly CliAccountConfig[],
    adding: boolean,
): Promise<void> {
    const { ref } = listener;
    const occupied = occupiedListenerPorts([...otherAccounts, { ...account, enabled: true }], {
        qq: account.qq,
        ref,
    });
    const label = listenerLabel(ref);
    const port = await askPort(label, listener.port, occupied);
    const defaultHost = listener.host || DEFAULT_LISTENER_HOST;
    const host = answer(
        await text({
            message: `${label} 监听地址`,
            defaultValue: defaultHost,
            placeholder: defaultHost,
            validate(input) {
                const value = (input || defaultHost).trim();
                return !value || /\s/.test(value) ? "请输入主机名或 IP 地址" : undefined;
            },
        }),
    ).trim();
    const token =
        adding || requiresListenerToken(host, listener.token)
            ? await askToken(listener.token, host)
            : undefined;
    updateListener(account, ref, {
        host,
        port,
        ...(adding ? { enabled: true } : {}),
        ...(token === undefined ? {} : { token }),
    });
}

export function validateKurobridgeUrl(
    input: string | undefined,
    fallback = "",
): string | undefined {
    const value = (input || fallback).trim();
    const url = URL.parse(value);
    if (
        !/^wss?:\/\/[^/]/.test(value) ||
        !url?.hostname ||
        url.username !== "" ||
        url.password !== "" ||
        value.includes("#")
    ) {
        return "请输入有效的 ws:// 或 wss:// 服务端地址，地址中不能包含用户名、密码或片段。";
    }
    return;
}

async function configureKurobridge(
    section: Record<string, unknown>,
): Promise<Record<string, unknown>> {
    const current = typeof section["url"] === "string" ? section["url"] : "ws://127.0.0.1:25580";
    const url = answer(
        await text({
            message: "KuroBridge 服务端地址",
            placeholder: current,
            defaultValue: current,
            validate: (input) => validateKurobridgeUrl(input, current),
        }),
    ).trim();
    log.info("KuroBridge Token 需与服务端配置一致。");
    const token = await askToken(
        typeof section["token"] === "string" ? section["token"] : undefined,
    );
    return { ...section, url, ...(token === undefined ? {} : { token }) };
}

function templateAccount(qq: string, protocols: readonly ProtocolName[]): CliAccountConfig {
    const { accounts } = parseToml(
        renderConfig({ preset: "custom", accounts: [{ qq, protocols }] }),
    );
    const account: unknown = Array.isArray(accounts) ? accounts[0] : undefined;
    if (!isRecord(account)) {
        throw configError("无法读取默认账号模板");
    }
    const result: CliAccountConfig = { qq };
    for (const protocol of protocols) {
        const section = account[protocol];
        if (isRecord(section)) {
            result[protocol] = section;
        }
    }
    return result;
}

export async function chooseAccountProtocols(
    account: CliAccountConfig,
    otherAccounts: readonly CliAccountConfig[],
    adding: boolean,
): Promise<CliAccountConfig> {
    const protocols = answer(
        await multiselect<ProtocolName>({
            message: "启用哪些协议？",
            options: PROTOCOL_NAMES.map((value) => ({ value, label: PROTOCOL_LABELS[value] })),
            initialValues: adding ? ["onebot11"] : accountProtocols(account),
            required: false,
        }),
    );
    const current = accountProtocols(account);
    const added = protocols.filter((protocol) => !current.includes(protocol));
    const defaults = templateAccount(account.qq, added);
    const next = { ...account };
    for (const protocol of PROTOCOL_NAMES) {
        if (!protocols.includes(protocol)) {
            delete next[protocol];
        }
    }
    for (const protocol of added) {
        const section = defaults[protocol] ?? {};
        if (protocol === "kurobridge") {
            next[protocol] = await configureKurobridge(section);
        } else {
            next[protocol] = section;
            for (const listener of protocolListeners(protocol, section)) {
                await configureListener(next, listener, otherAccounts, true);
            }
        }
    }
    return next;
}

async function editListener(
    account: CliAccountConfig,
    listener: WizardListener,
    otherAccounts: readonly CliAccountConfig[],
): Promise<void> {
    const action = answer(
        await select({
            message: listenerLabel(listener.ref),
            options: [
                { value: "address", label: "修改监听地址和端口" },
                { value: "rotate", label: "轮换此监听的随机 Token" },
                { value: "back", label: "返回" },
            ],
        }),
    );
    if (action === "address") {
        await configureListener(account, listener, otherAccounts, false);
    } else if (action === "rotate") {
        updateListener(account, listener.ref, {
            host: listener.host,
            port: listener.port,
            token: generateConfigToken(),
        });
    }
}

async function editMediaPolicy(section: Record<string, unknown>): Promise<Record<string, unknown>> {
    const media = isRecord(section["media"]) ? section["media"] : {};
    const outboundPolicy = answer(
        await select({
            message: "媒体出站策略",
            options: [
                { value: "public-only", label: "public-only（仅公网）" },
                { value: "compat", label: "compat（允许访问受信任的局域网媒体服务）" },
            ],
            initialValue: media["outboundPolicy"] === "compat" ? "compat" : "public-only",
        }),
    );
    return { ...section, media: { ...media, outboundPolicy } };
}

export async function editAccountProtocol(
    account: CliAccountConfig,
    protocol: ProtocolName,
    otherAccounts: readonly CliAccountConfig[],
): Promise<CliAccountConfig> {
    const next = { ...account };
    const section = account[protocol] ?? {};
    const listeners = protocol === "kurobridge" ? [] : protocolListeners(protocol, section);
    const action = answer(
        await select<WizardListener | "endpoint" | "media" | "rotate" | "back">({
            message: PROTOCOL_LABELS[protocol],
            options: [
                ...listeners.map((value) => ({
                    value,
                    label: `${listenerLabel(value.ref)} · ${value.host}:${value.port}`,
                    ...(value.enabled ? {} : { hint: "已停用" }),
                })),
                {
                    value: "endpoint",
                    label: "修改服务端地址和 Token",
                    disabled: protocol !== "kurobridge",
                },
                {
                    value: "media",
                    label: "调整 media.outboundPolicy",
                    disabled: protocol === "kurobridge",
                },
                { value: "rotate", label: "轮换协议级随机 Token", hint: "实例级 Token 保持原值" },
                { value: "back", label: "返回" },
            ],
        }),
    );
    if (typeof action === "object") {
        await editListener(next, action, otherAccounts);
    } else if (action === "endpoint") {
        next[protocol] = await configureKurobridge(section);
    } else if (action === "media") {
        next[protocol] = await editMediaPolicy(section);
    } else if (action === "rotate") {
        next[protocol] = { ...section, token: generateConfigToken() };
    }
    return next;
}
