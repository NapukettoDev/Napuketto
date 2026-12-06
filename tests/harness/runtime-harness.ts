import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import { mkdtemp, rm } from "node:fs/promises";
import { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MilkyConfig, NapukettoMilkyAdapter } from "@napuketto/adapter/milky";
import {
    NapukettoOneBot11Adapter,
    type OB11Config,
    ob11ConfigSchema,
} from "@napuketto/adapter/onebot11";
import {
    NapukettoSatoriAdapter,
    type SatoriConfig,
    satoriConfigSchema,
} from "@napuketto/adapter/satori";
import {
    ConfigBase,
    type ConfigSchema,
    createKernelRuntime,
    isRecord,
    type KernelRuntime,
} from "@napuketto/kernel";
import { FakeNativeDriver, type FakeNativeOptions } from "./fake-native.js";
import { FlightRecorder } from "./flight-recorder.js";

const HOST = "127.0.0.1";
const LOOPBACK_LISTENER = { enabled: true, host: HOST, port: 0 };
const listenStart = channel("tracing:net.server.listen:asyncStart");
const startingServers = new AsyncLocalStorage<Server[]>();

interface IntegrationHarnessOptions extends FakeNativeOptions {
    seed?: (driver: FakeNativeDriver) => void;
}

interface RunningAdapter<Adapter> {
    adapter: Adapter;
    port: number;
    url: string;
    wsPort?: number;
    wsUrl?: string;
    request(path: string, init?: RequestInit): Promise<Response>;
    reload(): Promise<RunningAdapter<Adapter>>;
}

interface ServerOptions {
    webSocket?: boolean;
    configPath?: string;
}

type OneBotOptions = Partial<Omit<OB11Config, "httpServers" | "wsServers">> & ServerOptions;
type MilkyOptions = Partial<Omit<MilkyConfig, "enabled" | "host" | "port" | "cacheDir">>;
type SatoriOptions = Partial<Omit<SatoriConfig, "httpServers" | "wsServers" | "cacheDir">> &
    ServerOptions;

interface IntegrationHarness {
    tmpDir: string;
    driver: FakeNativeDriver;
    recorder: FlightRecorder;
    runtime: KernelRuntime;
    startOneBot11(options?: OneBotOptions): Promise<RunningAdapter<NapukettoOneBot11Adapter>>;
    startMilky(options?: MilkyOptions): Promise<RunningAdapter<NapukettoMilkyAdapter>>;
    startSatori(options?: SatoriOptions): Promise<RunningAdapter<NapukettoSatoriAdapter>>;
    waitFor(predicate: () => boolean, timeoutMs?: number): Promise<void>;
    dispose(): Promise<void>;
    [Symbol.asyncDispose](): Promise<void>;
}

interface AdapterLifecycle {
    protocol: string;
    start(): Promise<void>;
    reload(): Promise<void>;
    stop(): Promise<void>;
}

async function captureListeners(operation: () => Promise<void>): Promise<Server[]> {
    const servers: Server[] = [];
    const observe = (entry: unknown): void => {
        if (
            startingServers.getStore() === servers &&
            isRecord(entry) &&
            entry["server"] instanceof Server
        ) {
            servers.push(entry["server"]);
        }
    };
    // Attribute sockets to this lifecycle operation even when other adapters start concurrently.
    listenStart.subscribe(observe);
    try {
        await startingServers.run(servers, operation);
        return servers;
    } catch (error) {
        // A lifecycle operation can fail after one transport has bound its port.
        await Promise.all(
            servers.map(
                (server) =>
                    new Promise<void>((resolve) => {
                        server.close(() => resolve());
                    }),
            ),
        );
        throw error;
    } finally {
        listenStart.unsubscribe(observe);
    }
}

function configInput<Config>(
    path: string | undefined,
    schema: ConfigSchema<Config>,
    initial: Partial<Config>,
): Partial<Config> | ConfigBase<Config> {
    return path === undefined
        ? initial
        : new ConfigBase({ path, schema, defaults: schema.parse(initial) });
}

function portOf(server: Server | undefined): number {
    const address = server?.address();
    if (
        address === null ||
        address === undefined ||
        typeof address === "string" ||
        address.address !== HOST ||
        address.port === 0
    ) {
        throw new Error("Adapter did not bind a loopback TCP port");
    }
    return address.port;
}

export async function createIntegrationHarness({
    seed,
    ...options
}: IntegrationHarnessOptions = {}): Promise<IntegrationHarness> {
    const tmpDir = await mkdtemp(join(tmpdir(), "napuketto-integration-"));
    try {
        const recorder = new FlightRecorder();
        const driver = new FakeNativeDriver(tmpDir, recorder, options);
        seed?.(driver);
        const runtime = createKernelRuntime({
            session: driver.session,
            login: driver.login,
            wrapperExports: driver.wrapperExports,
            loginService: driver.loginService,
            logger: recorder.logger,
        });
        return assembleHarness(tmpDir, driver, recorder, runtime);
    } catch (error) {
        await rm(tmpDir, { recursive: true, force: true });
        throw error;
    }
}

function assembleHarness(
    tmpDir: string,
    driver: FakeNativeDriver,
    recorder: FlightRecorder,
    runtime: KernelRuntime,
): IntegrationHarness {
    const adapters = new Set<AdapterLifecycle>();
    const lifecycle = new AbortController();
    let disposal: Promise<void> | undefined;
    for (const channel of [
        runtime.msgChannel,
        runtime.groupChannel,
        runtime.friendChannel,
        runtime.recentContactChannel,
        runtime.loginChannel,
        runtime.buddyCache.events,
    ]) {
        channel.onAny((event, ...args) => recorder.record("channel", event, args));
        channel.onError((error) =>
            recorder.record("channel", `${channel.serviceName}/error`, error),
        );
    }
    const common = {
        ...runtime,
        localMediaBaseDir: tmpDir,
        self: { uin: driver.login.uin, uid: driver.login.uid, nickname: driver.login.nick },
        logger: recorder.logger,
    };

    async function start<Adapter extends AdapterLifecycle>(
        adapter: Adapter,
        wsPath?: string,
        sharedPort = false,
    ): Promise<RunningAdapter<Adapter>> {
        lifecycle.signal.throwIfAborted();
        adapters.add(adapter);
        return listen(adapter, () => adapter.start(), wsPath, sharedPort);
    }

    async function listen<Adapter extends AdapterLifecycle>(
        adapter: Adapter,
        operation: () => Promise<void>,
        wsPath: string | undefined,
        sharedPort: boolean,
    ): Promise<RunningAdapter<Adapter>> {
        lifecycle.signal.throwIfAborted();
        const servers = await captureListeners(operation);
        lifecycle.signal.throwIfAborted();
        const port = portOf(servers[0]);
        const url = `http://${HOST}:${port}`;
        const wsPort = wsPath === undefined ? undefined : sharedPort ? port : portOf(servers[1]);
        recorder.record("wire", `${adapter.protocol} listening`, { port, wsPort });
        return {
            adapter,
            port,
            url,
            ...(wsPort === undefined ? {} : { wsPort, wsUrl: `ws://${HOST}:${wsPort}${wsPath}` }),
            reload: () => listen(adapter, () => adapter.reload(), wsPath, sharedPort),
            async request(path, init) {
                const target = new URL(path, url);
                if (target.origin !== url) throw new Error("Request must target the adapter");
                const event = `${init?.method ?? "GET"} ${target.pathname}`;
                recorder.record("wire", event);
                try {
                    const response = await fetch(target, { ...init, redirect: "manual" });
                    recorder.record("wire", `${event} response`, { status: response.status });
                    return response;
                } catch (error) {
                    recorder.record("wire", `${event} failed`, error);
                    throw error;
                }
            },
        };
    }

    function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
        const signal = lifecycle.signal;
        return new Promise((resolve, reject) => {
            signal.throwIfAborted();
            const off = recorder.onRecord(() => queueMicrotask(check));
            const timer = setTimeout(
                () => finish(new Error(`Condition timed out after ${timeoutMs}ms`)),
                timeoutMs,
            );
            let active = true;
            signal.addEventListener("abort", abort, { once: true });
            check();

            function cleanup(): void {
                active = false;
                off();
                clearTimeout(timer);
                signal.removeEventListener("abort", abort);
            }

            function finish(error: unknown): void {
                cleanup();
                reject(error);
            }

            function abort(): void {
                finish(signal.reason);
            }

            function check(): void {
                if (!active) return;
                try {
                    if (predicate()) {
                        cleanup();
                        resolve();
                    }
                } catch (error) {
                    finish(error);
                }
            }
        });
    }

    async function release(): Promise<void> {
        lifecycle.abort(new Error("Integration harness disposed"));
        const stopped = await Promise.allSettled([...adapters].map((adapter) => adapter.stop()));
        const errors = stopped.flatMap((result) =>
            result.status === "rejected" ? [result.reason] : [],
        );
        try {
            runtime.dispose();
            const listenerCount = driver.activeListenerCount();
            if (listenerCount !== 0)
                errors.push(new Error(`Leaked ${listenerCount} native listeners`));
        } catch (error) {
            errors.push(error);
        }
        try {
            await rm(tmpDir, { recursive: true, force: true, maxRetries: 3 });
        } catch (error) {
            errors.push(error);
        }
        if (errors.length > 0)
            throw new AggregateError(errors, "Integration harness cleanup failed");
    }

    const dispose = (): Promise<void> => {
        disposal ??= release();
        return disposal;
    };
    return {
        tmpDir,
        driver,
        recorder,
        runtime,
        startOneBot11({ webSocket = false, configPath, ...config } = {}) {
            return start(
                new NapukettoOneBot11Adapter({
                    ...common,
                    buddyCacheEvents: runtime.buddyCache.events,
                    system: {
                        appVersion: "integration-test",
                        cacheDir: join(tmpDir, "onebot11"),
                        mediaBaseDir: driver.qqDataDir,
                    },
                    config: configInput<OB11Config>(configPath, ob11ConfigSchema, {
                        heartbeatInterval: 0,
                        ...config,
                        httpServers: [LOOPBACK_LISTENER],
                        wsServers: webSocket
                            ? [{ ...LOOPBACK_LISTENER, heartbeatInterval: 0 }]
                            : [],
                    }),
                }),
                webSocket ? "/" : undefined,
            );
        },
        startMilky(config = {}) {
            const cacheDir = join(tmpDir, "milky");
            return start(
                new NapukettoMilkyAdapter({
                    ...common,
                    buddyChannel: runtime.friendChannel,
                    mediaDir: cacheDir,
                    config: { ...config, ...LOOPBACK_LISTENER, cacheDir },
                }),
                (config.eventModes ?? ["ws"]).includes("ws") ? "/event" : undefined,
                true,
            );
        },
        startSatori({ webSocket = false, configPath, ...config } = {}) {
            const cacheDir = join(tmpDir, "satori");
            return start(
                new NapukettoSatoriAdapter({
                    ...common,
                    cacheDir,
                    mediaBaseDir: driver.qqDataDir,
                    config: configInput<SatoriConfig>(configPath, satoriConfigSchema, {
                        ...config,
                        cacheDir,
                        httpServers: [LOOPBACK_LISTENER],
                        wsServers: webSocket ? [LOOPBACK_LISTENER] : [],
                    }),
                }),
                webSocket ? "/v1/events" : undefined,
            );
        },
        waitFor,
        dispose,
        [Symbol.asyncDispose]: dispose,
    };
}
