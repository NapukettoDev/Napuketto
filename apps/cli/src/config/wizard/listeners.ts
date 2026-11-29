import { isIP } from "node:net";
import { isRecord } from "@napuketto/kernel";
import type { CliAccountConfig } from "../schema.js";

export type MultiListenerProtocol = "onebot11" | "satori";
export type ListenerProtocol = MultiListenerProtocol | "milky";
export type ListenerField = "httpServers" | "wsServers";

export type ListenerRef =
    | { protocol: MultiListenerProtocol; field: ListenerField; index: number }
    | { protocol: "milky" };

export interface WizardListener {
    ref: ListenerRef;
    enabled: boolean;
    host: string;
    port: number;
    token?: string | undefined;
}

export const DEFAULT_LISTENER_HOST = "127.0.0.1";
export const MAX_LISTENER_PORT = 65535;

const DEFAULT_PORTS = {
    onebot11: { httpServers: 3000, wsServers: 3001 },
    satori: { httpServers: 5500, wsServers: 5501 },
};

function defaultListenerPort(ref: ListenerRef): number {
    return ref.protocol === "milky" ? 3001 : DEFAULT_PORTS[ref.protocol][ref.field];
}

export function listenerKey(ref: ListenerRef): string {
    return ref.protocol === "milky" ? "milky" : `${ref.protocol}.${ref.field}.${ref.index}`;
}

function readListener(
    ref: ListenerRef,
    raw: Record<string, unknown>,
    inheritedToken?: string,
): WizardListener {
    const { enabled, host, port, token } = raw;
    return {
        ref,
        enabled: enabled === true,
        host: typeof host === "string" ? host : DEFAULT_LISTENER_HOST,
        port: typeof port === "number" ? port : defaultListenerPort(ref),
        token: typeof token === "string" ? token : inheritedToken,
    };
}

function readMultiListeners(
    protocol: MultiListenerProtocol,
    section: Record<string, unknown>,
): WizardListener[] {
    const token = typeof section["token"] === "string" ? section["token"] : undefined;
    const listeners: WizardListener[] = [];
    for (const field of ["httpServers", "wsServers"] as const) {
        const entries = section[field];
        if (!Array.isArray(entries)) {
            continue;
        }
        for (const [index, entry] of entries.entries()) {
            if (isRecord(entry)) {
                listeners.push(readListener({ protocol, field, index }, entry, token));
            }
        }
    }
    return listeners;
}

export function protocolListeners(
    protocol: ListenerProtocol,
    section: Record<string, unknown>,
): WizardListener[] {
    return protocol === "milky"
        ? [readListener({ protocol }, section)]
        : readMultiListeners(protocol, section);
}

export interface ListenerOwner {
    qq: string;
    ref: ListenerRef;
}

/** 多账号监听共用进程所在机器的 TCP 端口空间。端口 0 由系统动态分配。 */
export function occupiedListenerPorts(
    accounts: readonly CliAccountConfig[],
    editing?: ListenerOwner,
): ReadonlySet<number> {
    const used = new Set<number>();
    const editingKey = editing === undefined ? undefined : listenerKey(editing.ref);
    for (const account of accounts) {
        if (account.enabled === false) {
            continue;
        }
        for (const protocol of ["onebot11", "satori", "milky"] as const) {
            for (const listener of protocolListeners(protocol, account[protocol] ?? {})) {
                if (account.qq === editing?.qq && listenerKey(listener.ref) === editingKey) {
                    continue;
                }
                if (listener.enabled && listener.port > 0) {
                    used.add(listener.port);
                }
            }
        }
    }
    return used;
}

export function suggestListenerPort(
    start: number,
    occupied: ReadonlySet<number>,
): number | undefined {
    for (let port = start; port <= MAX_LISTENER_PORT; port += 1) {
        if (!occupied.has(port)) {
            return port;
        }
    }
    return;
}

/** 与协议 schema 一致，只确认数值回环 IP，避免依赖主机名解析结果。 */
export function isLoopbackHost(host: string): boolean {
    const family = isIP(host);
    if (family === 4) {
        return host.startsWith("127.");
    }
    if (family !== 6 || host.includes("%")) {
        return false;
    }
    const { hostname } = new URL(`http://[${host}]`);
    return hostname === "[::1]" || /^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/.test(hostname);
}

export function requiresListenerToken(host: string, token: string | undefined): boolean {
    const value = token?.trim().toLowerCase();
    return (
        !isLoopbackHost(host) &&
        (!value || ["change-me", "changeme", "replace_with_random_token"].includes(value))
    );
}
