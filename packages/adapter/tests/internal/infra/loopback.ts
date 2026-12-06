import { Server } from "node:net";
import type { TransportAdapter } from "@napuketto/network";
import { vi } from "vitest";

export function loopbackPort(server: Server): number {
    const address = server.address();
    if (address === null || typeof address === "string" || address.address !== "127.0.0.1") {
        throw new Error("Server did not bind a loopback TCP port");
    }
    return address.port;
}

export async function openLoopback(
    adapter: Pick<TransportAdapter, "open"> | undefined,
): Promise<number> {
    if (adapter === undefined) throw new Error("Missing loopback adapter");
    // Observe the real listen call to read the assigned port without reserving it separately.
    const listen = vi.spyOn(Server.prototype, "listen");
    try {
        await adapter.open();
        const server = listen.mock.contexts[0];
        if (!(server instanceof Server)) throw new Error("Adapter did not open a TCP server");
        return loopbackPort(server);
    } finally {
        listen.mockRestore();
    }
}
