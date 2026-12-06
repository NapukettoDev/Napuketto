import assert from "node:assert/strict";
import { AsyncLocalStorage, createHook } from "node:async_hooks";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { setTimeout as delay, setImmediate } from "node:timers/promises";
import { ChatType, ElementType, isRecord, type RawMessage } from "@napuketto/kernel";
import { expect, test } from "vitest";
import { WebSocket } from "ws";
import { attachFailureDump } from "./harness/flight-recorder.js";
import { createIntegrationHarness } from "./harness/runtime-harness.js";

const host = "127.0.0.1";
const oldToken = "old-token";
const newToken = "new-token";
const listener = { enabled: true, host, port: 0 };
const heartbeatInterval = 30_000;

type Harness = Awaited<ReturnType<typeof createIntegrationHarness>>;
type Endpoint = Pick<
    Awaited<ReturnType<Harness["startOneBot11"]>>,
    "port" | "wsPort" | "wsUrl" | "request"
>;
type Protocol = "onebot11" | "satori";

function ports(endpoint: Endpoint): [number, number] {
    assert.ok(endpoint.wsPort);
    return [endpoint.port, endpoint.wsPort];
}

async function expectRefused(port: number): Promise<void> {
    const socket = createConnection({ host, port });
    try {
        await expect(
            once(socket, "connect", { signal: AbortSignal.timeout(2_000) }),
        ).rejects.toMatchObject({ code: "ECONNREFUSED" });
    } finally {
        socket.destroy();
    }
}

async function expectHttpAuth(
    endpoint: Endpoint,
    path: string,
    token: string,
    status: number,
): Promise<void> {
    const response = await endpoint.request(path, {
        method: "POST",
        headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            connection: "close",
        },
        body: "{}",
        signal: AbortSignal.timeout(2_000),
    });
    expect(response.status).toBe(status);
    await response.text();
}

async function openEvents(
    resources: AsyncDisposableStack,
    harness: Harness,
    endpoint: Endpoint,
    protocol: Protocol,
    token: string,
) {
    assert.ok(endpoint.wsUrl);
    const url = new URL(endpoint.wsUrl);
    if (protocol === "onebot11") url.searchParams.set("access_token", token);
    const socket = new WebSocket(url);
    resources.defer(() => socket.terminate());
    const messages: unknown[] = [];
    socket.on("message", (data) => {
        const frame: unknown = JSON.parse(data.toString());
        if (!isRecord(frame)) return;
        const body = frame["body"];
        if (
            frame["post_type"] === "message" ||
            (frame["op"] === 0 && isRecord(body) && body["type"] === "message-created")
        ) {
            messages.push(frame);
            harness.recorder.record("wire", `${protocol} message received`);
        }
    });
    await once(socket, "open", { signal: AbortSignal.timeout(2_000) });
    if (protocol === "satori") {
        const ready = once(socket, "message", { signal: AbortSignal.timeout(2_000) });
        socket.send(JSON.stringify({ op: 3, body: { token } }));
        const [frame] = await ready;
        expect(JSON.parse(String(frame))).toMatchObject({ op: 4 });
    }
    return { socket, messages };
}

function waitForClose(socket: WebSocket) {
    return once(socket, "close", { signal: AbortSignal.timeout(2_000) });
}

test("OB11 and Satori reload HTTP/WS ports and credentials without duplicate message delivery", async () => {
    await using harness = await createIntegrationHarness();
    await using resources = new AsyncDisposableStack();
    attachFailureDump(harness.recorder);
    const ob11Path = join(harness.tmpDir, "ob11.json");
    const satoriPath = join(harness.tmpDir, "satori.json");
    const [ob11, satori] = await Promise.all([
        harness.startOneBot11({ configPath: ob11Path, token: oldToken, webSocket: true }),
        harness.startSatori({ configPath: satoriPath, token: oldToken, webSocket: true }),
    ]);
    const ob11Action = "/get_login_info";
    const satoriAction = "/v1/login.get";
    const [oldOb11, oldSatori] = await Promise.all([
        openEvents(resources, harness, ob11, "onebot11", oldToken),
        openEvents(resources, harness, satori, "satori", oldToken),
        expectHttpAuth(ob11, ob11Action, oldToken, 200),
        expectHttpAuth(satori, satoriAction, oldToken, 200),
    ]);

    const nextConfig = { token: newToken, httpServers: [listener], wsServers: [listener] };
    await Promise.all([
        writeFile(ob11Path, JSON.stringify({ ...nextConfig, heartbeatInterval: 0 })),
        writeFile(
            satoriPath,
            JSON.stringify({ ...nextConfig, cacheDir: join(harness.tmpDir, "satori") }),
        ),
    ]);
    const [newOb11, newSatori] = await Promise.all([
        ob11.reload(),
        satori.reload(),
        waitForClose(oldOb11.socket),
        waitForClose(oldSatori.socket),
    ]);
    expect(
        new Set([...ports(ob11), ...ports(satori), ...ports(newOb11), ...ports(newSatori)]).size,
    ).toBe(8);
    const [ob11Client, satoriClient] = await Promise.all([
        openEvents(resources, harness, newOb11, "onebot11", newToken),
        openEvents(resources, harness, newSatori, "satori", newToken),
        ...[...ports(ob11), ...ports(satori)].map(expectRefused),
        expectHttpAuth(newOb11, ob11Action, oldToken, 401),
        expectHttpAuth(newSatori, satoriAction, oldToken, 401),
        expectHttpAuth(newOb11, ob11Action, newToken, 200),
        expectHttpAuth(newSatori, satoriAction, newToken, 200),
    ]);

    const text = "first group message after reload";
    const message: RawMessage = {
        msgId: "1234567890000001",
        msgSeq: "41",
        msgTime: String(Math.floor(Date.now() / 1000)),
        msgType: 2,
        chatType: ChatType.GROUP,
        peerUid: "20010",
        peerUin: "20010",
        peerName: "Lifecycle test group",
        senderUid: "u_lifecycle_sender",
        senderUin: "10010",
        sendNickName: "Group sender",
        sendType: 0,
        elements: [{ elementType: ElementType.TEXT, textElement: { content: text } }],
    };
    harness.driver.emitRecvMsg([message]);
    await harness.waitFor(() => ob11Client.messages.length > 0 && satoriClient.messages.length > 0);
    // Allow a second dispatch from an overlapping subscription to reach the sockets.
    await delay(75);
    expect(ob11Client.messages).toMatchObject([
        { post_type: "message", message_type: "group", group_id: 20010, raw_message: text },
    ]);
    expect(satoriClient.messages).toMatchObject([
        { op: 0, body: { type: "message-created", message: { id: message.msgId, content: text } } },
    ]);
});

type TimerHandle = Pick<NodeJS.Timeout, "hasRef">;

function isTimerHandle(resource: unknown): resource is TimerHandle {
    return isRecord(resource) && typeof resource["hasRef"] === "function";
}

function observeLifecycleTimers() {
    const scope = new AsyncLocalStorage<boolean>();
    const timers = new Map<number, TimerHandle>();
    const hook = createHook({
        init(id, type, _triggerAsyncId, resource) {
            if (type === "Timeout" && scope.getStore() === true && isTimerHandle(resource)) {
                timers.set(id, resource);
            }
        },
        destroy(id) {
            timers.delete(id);
        },
    }).enable();
    return {
        run: <T>(operation: () => T) => scope.run(true, operation),
        hasBlockingTimer: () => [...timers.values()].some((timer) => timer.hasRef()),
        get count() {
            return timers.size;
        },
        [Symbol.dispose]: () => {
            hook.disable();
            scope.disable();
        },
    };
}

test("stop and runtime disposal close live sockets, release ports, and clear timers and native listeners", async () => {
    await using harness = await createIntegrationHarness();
    await using resources = new AsyncDisposableStack();
    using timers = observeLifecycleTimers();
    attachFailureDump(harness.recorder);
    const [ob11, satori, milky] = await timers.run(() =>
        Promise.all([
            harness.startOneBot11({ webSocket: true, token: oldToken, heartbeatInterval }),
            harness.startSatori({ webSocket: true, token: oldToken }),
            harness.startMilky({ token: oldToken }),
        ]),
    );
    const [ob11Client, satoriClient] = await Promise.all([
        openEvents(resources, harness, ob11, "onebot11", oldToken),
        openEvents(resources, harness, satori, "satori", oldToken),
    ]);
    expect(harness.driver.activeListenerCount()).toBeGreaterThan(0);
    expect(timers.hasBlockingTimer()).toBe(true);

    const stopAdapters = () =>
        Promise.all([ob11.adapter.stop(), satori.adapter.stop(), milky.adapter.stop()]);
    await Promise.all([
        waitForClose(ob11Client.socket),
        waitForClose(satoriClient.socket),
        stopAdapters(),
    ]);
    harness.runtime.dispose();
    await stopAdapters();
    harness.runtime.dispose();

    expect(harness.driver.activeListenerCount()).toBe(0);
    await Promise.all([...ports(ob11), ...ports(satori), milky.port].map(expectRefused));
    // async_hooks reports cleared timers in a later event loop turn.
    await setImmediate();
    expect(timers.count).toBe(0);
});
