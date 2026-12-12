import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { NapukettoMilkyAdapter } from "@napuketto/adapter/milky";
import {
    NapukettoOneBot11Adapter,
    type OB11Config,
    ob11ConfigSchema,
} from "@napuketto/adapter/onebot11";
import { NapukettoSatoriAdapter } from "@napuketto/adapter/satori";
import { ConfigBase } from "@napuketto/kernel";
import { EventBroadcaster } from "@napuketto/network";
import { expect, test, vi } from "vitest";
import { captureListeners, createIntegrationHarness } from "./harness/runtime-harness.js";

type Harness = Awaited<ReturnType<typeof createIntegrationHarness>>;
const host = "127.0.0.1";

function portOf(server: Server | undefined): number {
    const address = server?.address();
    assert.ok(address && typeof address !== "string");
    return address.port;
}

async function bind(port = 0): Promise<Server> {
    const server = createServer();
    server.listen(port, host);
    await once(server, "listening");
    return server;
}

async function expectFree(port: number): Promise<void> {
    await using probe = await bind(port);
    expect(portOf(probe)).toBe(port);
}

function common({ runtime, driver, tmpDir, recorder }: Harness, broadcaster: EventBroadcaster) {
    return {
        ...runtime,
        broadcaster,
        self: { uin: driver.login.uin, uid: driver.login.uid, nickname: driver.login.nick },
        logger: recorder.logger,
        localMediaBaseDir: tmpDir,
        system: { appVersion: "test", cacheDir: tmpDir, mediaBaseDir: driver.qqDataDir },
    };
}

// 历史消息在订阅回调中同步拦截，每个存活的订阅会留下独立的日志。
function expectSubscriptions(harness: Harness, count: number): void {
    const hits = () => harness.recorder.format().match(/启动前历史消息已拦截/g)?.length ?? 0;
    const before = hits();
    harness.driver.emitRawRecvMsg([
        { msgId: "123", msgTime: "1", peerUid: "123", chatType: 2, elements: [] },
    ]);
    expect(hits() - before).toBe(count);
}

test.each(["ob11", "ob11-busy-first", "satori", "milky"])(
    "%s releases failed bindings and retries on the same instance",
    async (protocol) => {
        await using harness = await createIntegrationHarness();
        await using occupied = await bind();
        await using reserved = await bind();
        const busy = portOf(occupied);
        const free = portOf(reserved);
        const broadcaster = new EventBroadcaster();
        const options = common(harness, broadcaster);
        const [httpPort, wsPort] = protocol === "ob11-busy-first" ? [busy, free] : [free, busy];
        const config = {
            heartbeatInterval: 0,
            httpServers: [{ enabled: true, host, port: httpPort }],
            wsServers: [{ enabled: true, host, port: wsPort, heartbeatInterval: 0 }],
        };
        function createAdapter() {
            switch (protocol) {
                case "milky":
                    return new NapukettoMilkyAdapter({
                        ...options,
                        mediaDir: harness.tmpDir,
                        config: { host, port: busy, enabled: true, cacheDir: harness.tmpDir },
                    });
                case "satori":
                    return new NapukettoSatoriAdapter({
                        ...options,
                        cacheDir: harness.tmpDir,
                        mediaBaseDir: harness.driver.qqDataDir,
                        config,
                    });
                default:
                    return new NapukettoOneBot11Adapter({ ...options, config });
            }
        }
        await using adapter = createAdapter();
        await reserved[Symbol.asyncDispose]();
        await expect(adapter.start()).rejects.toMatchObject({ code: "EADDRINUSE", port: busy });
        expect(broadcaster.size).toBe(0);
        expectSubscriptions(harness, 0);
        if (protocol !== "milky") await expectFree(free);
        await adapter.stop();
        await occupied[Symbol.asyncDispose]();
        const listeners = await captureListeners(() => adapter.start());
        expect(listeners.map(portOf)).toEqual(protocol === "milky" ? [busy] : [httpPort, wsPort]);
        expect(broadcaster.size).toBe(2);
        expectSubscriptions(harness, 1);
        await adapter.stop();
        expect(broadcaster.size).toBe(0);
        expectSubscriptions(harness, 0);
        await expectFree(busy);
        if (protocol !== "milky") await expectFree(free);
    },
);

test("registration failure before open rolls back the entire transport set", async () => {
    await using harness = await createIntegrationHarness();
    const failure = new Error("registration limit");
    class LimitedBroadcaster extends EventBroadcaster {
        override register(...args: Parameters<EventBroadcaster["register"]>): void {
            super.register(...args);
            if (this.size > 1) throw failure;
        }
    }
    const broadcaster = new LimitedBroadcaster();
    await using adapter = new NapukettoOneBot11Adapter({
        ...common(harness, broadcaster),
        config: {
            httpServers: Array.from({ length: 2 }, () => ({ enabled: true, host, port: 0 })),
        },
    });
    await expect(adapter.start()).rejects.toBe(failure);
    expect(broadcaster.size).toBe(0);
    expectSubscriptions(harness, 0);
});

class PausedConfig extends ConfigBase<OB11Config> {
    private gate: (() => Promise<void>) | undefined;

    pauseNextRead() {
        const reached = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        this.gate = () => {
            reached.resolve();
            return resume.promise;
        };
        return { paused: reached.promise, resume: resume.resolve };
    }

    override async load(): Promise<OB11Config> {
        const config = await super.load();
        const wait = this.gate;
        this.gate = undefined;
        await wait?.();
        return config;
    }
}

function reloadFixture(harness: Harness) {
    const broadcaster = new EventBroadcaster();
    const config = new PausedConfig({
        path: join(harness.tmpDir, "ob11.json"),
        schema: ob11ConfigSchema,
        defaults: ob11ConfigSchema.parse({
            heartbeatInterval: 0,
            httpServers: [{ enabled: true, host, port: 0 }],
        }),
    });
    const adapter = new NapukettoOneBot11Adapter({ ...common(harness, broadcaster), config });
    return { adapter, config, broadcaster };
}

test("stop waits for the pending reload and closes the replacement listener", async () => {
    await using harness = await createIntegrationHarness();
    const { adapter, config, broadcaster } = reloadFixture(harness);
    await using resources = adapter;
    const [original] = await captureListeners(() => resources.start());
    const port = portOf(original);
    const gate = config.pauseNextRead();
    const reloading = captureListeners(() => resources.reload());
    await gate.paused;
    const stopping = resources.stop();
    gate.resume();
    const [listeners] = await Promise.all([reloading, stopping]);
    expect(listeners).toHaveLength(1);
    expect(listeners[0]?.listening).toBe(false);
    expect(original?.listening).toBe(false);
    expect(broadcaster.size).toBe(0);
    expectSubscriptions(harness, 0);
    await expectFree(port);
});

test("overlapping reloads keep only the last listener and one subscription", async () => {
    await using harness = await createIntegrationHarness();
    const { adapter, config, broadcaster } = reloadFixture(harness);
    await using resources = adapter;
    const [original] = await captureListeners(() => resources.start());
    const first = config.pauseNextRead();
    const firstReload = captureListeners(() => resources.reload());
    await first.paused;
    const second = config.pauseNextRead();
    const secondReload = captureListeners(() => resources.reload());
    first.resume();
    await second.paused;
    const [middle] = await firstReload;
    expect(original?.listening).toBe(false);
    expect(middle?.listening).toBe(true);
    expectSubscriptions(harness, 1);
    second.resume();
    const [last] = await secondReload;
    expect(middle?.listening).toBe(false);
    expect(last?.listening).toBe(true);
    expectSubscriptions(harness, 1);
    expect(broadcaster.size).toBe(1);
    const port = portOf(last);
    await resources.stop();
    await expectFree(port);
    expectSubscriptions(harness, 0);
});

test("invalid reload keeps the original service, failed rebinding leaves a stopped adapter", async () => {
    await using harness = await createIntegrationHarness();
    const { adapter, config, broadcaster } = reloadFixture(harness);
    await using resources = adapter;
    const [original] = await captureListeners(() => resources.start());
    const port = portOf(original);
    await writeFile(config.path, "{");
    await expect(resources.reload()).rejects.toThrow();
    expect(original?.listening).toBe(true);
    expectSubscriptions(harness, 1);
    await using occupied = await bind();
    const busy = portOf(occupied);
    await config.save({
        ...config.defaults,
        wsServers: [{ host, enabled: true, port: busy, heartbeatInterval: 0 }],
    });
    await expect(resources.reload()).rejects.toMatchObject({ code: "EADDRINUSE", port: busy });
    expect(original?.listening).toBe(false);
    await expectFree(port);
    expectSubscriptions(harness, 0);
    expect(broadcaster.size).toBe(0);
    await occupied[Symbol.asyncDispose]();
    await resources.reload();
    expect(broadcaster.size).toBe(0);
    await resources.start();
    expect(broadcaster.size).toBe(2);
    expectSubscriptions(harness, 1);
    await resources.stop();
    await expectFree(busy);
});

test("failed close detaches subscriptions, blocks reload and allows cleanup retry", async () => {
    await using harness = await createIntegrationHarness();
    const { adapter, broadcaster } = reloadFixture(harness);
    await using resources = adapter;
    const [server] = await captureListeners(() => resources.start());
    assert.ok(server);
    const port = portOf(server);
    const failure = new Error("close failed");
    const close = vi.spyOn(server, "close").mockImplementationOnce(() => {
        throw failure;
    });
    try {
        await expect(resources.stop()).rejects.toMatchObject({ errors: [failure] });
    } finally {
        close.mockRestore();
    }
    await resources.reload();
    expect(server.listening).toBe(true);
    expect(broadcaster.size).toBe(0);
    expectSubscriptions(harness, 0);
    await resources.stop();
    await expectFree(port);
});
