import { createServer } from "node:net";
import { getErrorCode } from "@napuketto/kernel";
import type { CliAccountConfig } from "../../config/schema.js";
import {
    listenerKey,
    protocolListeners,
    type WizardListener,
} from "../../config/wizard/listeners.js";

export interface AccountListener extends WizardListener {
    label: string;
}

export function activeListeners(accounts: CliAccountConfig[]): AccountListener[] {
    return accounts
        .filter((account) => account.enabled !== false)
        .flatMap((account) =>
            (["onebot11", "satori", "milky"] as const).flatMap((protocol) =>
                protocolListeners(protocol, account[protocol] ?? {})
                    .filter((listener) => listener.enabled)
                    .map((listener) => ({
                        ...listener,
                        label: `${account.qq} ${listenerKey(listener.ref)}`,
                    })),
            ),
        );
}

export function overlappingPorts(listeners: AccountListener[]): [number, AccountListener[]][] {
    return [
        ...Map.groupBy(
            listeners.filter(({ port }) => port > 0),
            ({ port }) => port,
        ),
    ].filter(([, owners]) => owners.length > 1);
}

const BIND_TIMEOUT_MS = 1000;

/** Resolve the result only after the temporary listener has released its port. */
export function probeListener({ host, port }: AccountListener): Promise<string | undefined> {
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
        return Promise.resolve("ERR_SOCKET_BAD_PORT");
    }
    return new Promise((resolve) => {
        const server = createServer((socket) => socket.destroy());
        const controller = new AbortController();
        const timer = setTimeout(() => {
            controller.abort();
            resolve("ETIMEDOUT");
        }, BIND_TIMEOUT_MS);
        server.once("error", (err) => {
            clearTimeout(timer);
            resolve(getErrorCode(err) ?? "UNKNOWN");
        });
        server.listen({ host, port, exclusive: true, signal: controller.signal }, () => {
            clearTimeout(timer);
            server.close((err) => resolve(err ? (getErrorCode(err) ?? "UNKNOWN") : undefined));
        });
    });
}
