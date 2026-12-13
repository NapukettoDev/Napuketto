import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NTEventChannel } from "@napuketto/kernel";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { captureListeners } from "../../../../../tests/harness/runtime-harness.js";
import { stub } from "../../../../adapter/tests/internal/stub.js";
import type { IpcActionHandler } from "../../../src/host/ipc/actions.js";
import { attachOb11IpcBridge, type Ob11BridgeDeps } from "../../../src/host/ipc/ob11-bridge.js";
import { assembleNetworkProtocols } from "../../../src/host/protocols/protocols.js";
import { env } from "../../../src/host/runtime/env.js";
import { ConfigError } from "../../../src/host/runtime/errors.js";
import { protocolSections, readHostConfig } from "../../../src/host/runtime/load-config.js";
import { importFileUrl } from "../../../src/host/runtime/module-loader.js";
import type { KernelServices } from "../../../src/host/runtime/service-types.js";
import type { KernelLike, MsgApiLike } from "../../../src/host/runtime/types.js";

const originalEnv = { ...env };
let dir: string;
beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "napuketto-ob11-bridge-test-"));
});
afterEach(async () => {
    Object.assign(env, originalEnv);
    await rm(dir, { recursive: true, force: true });
});

function bridgeFixture(maxItems: number, maxBytes: number) {
    const uin = randomUUID();
    env.NAPUKETTO_CONFIG_JSON = JSON.stringify({
        accounts: [
            {
                qq: "other",
                onebot11: { media: { messageBudget: { maxItems: 99, maxBytes: 999999 } } },
            },
            {
                qq: uin,
                onebot11: {
                    httpServers: [{ enabled: true, host: "127.0.0.1", port: 0 }],
                    media: { messageBudget: { maxItems, maxBytes }, localMediaRoots: [dir] },
                },
            },
        ],
    });
    const send = vi.fn<MsgApiLike["sendMessage"]>().mockResolvedValue({ msgId: "sent" });
    const services = stub<KernelServices>({
        kernel: stub<KernelLike>({}),
        mediaBaseDir: () => undefined,
        self: { uin, nickname: "fixture", uid: "u_fixture" },
        channel: new NTEventChannel("Msg"),
        msgApi: stub<MsgApiLike>({ sendMessage: send }),
    });
    const deps: Ob11BridgeDeps = {
        env: {
            adapterEntry: fileURLToPath(
                new URL("../../../../adapter/dist/index.mjs", import.meta.url),
            ),
            networkEntry: fileURLToPath(
                new URL("../../../../network/dist/index.mjs", import.meta.url),
            ),
            cfgDir: dir,
            dataRoot: dir,
        },
    };
    return { services, deps, send, actions: new Map<string, IpcActionHandler>() };
}

it("实际 IPC 动作读取对应账号的项数与字节限制", async () => {
    await writeFile(join(dir, "image.png"), "12345");
    const { actions, send, services, deps } = bridgeFixture(1, 4);
    const snapshot = readHostConfig(services.kernel);
    env.NAPUKETTO_CONFIG_JSON = "{";
    const stop = await attachOb11IpcBridge(actions, services, snapshot, deps);
    try {
        const action = actions.get("send_group_msg");
        expect(action).toBeDefined();
        const image = { type: "image", data: { file: "image.png" } };
        expect(await action?.({ group_id: 1, message: [image, image] })).toMatchObject({
            status: "failed",
            retcode: 105,
            data: null,
            message: "消息媒体项数超过 1",
        });
        expect(await action?.({ group_id: 1, message: [image] })).toMatchObject({
            status: "failed",
            retcode: 105,
            data: null,
            message: "本地媒体超过消息剩余字节预算",
        });
        expect(send).not.toHaveBeenCalled();
    } finally {
        stop();
    }
    expect(actions.size).toBe(0);
});

it("同一账号快照在真实 HTTP 和 IPC 入口执行相同的发送限制", async () => {
    const { actions, services, deps, send } = bridgeFixture(1, 4);
    const snapshot = readHostConfig(services.kernel);
    env.NAPUKETTO_CONFIG_JSON = "{";
    env.NAPUKETTO_ADAPTER_ENTRY = deps.env?.adapterEntry;
    env.NAPUKETTO_NETWORK_ENTRY = deps.env?.networkEntry;
    env.NAPUKETTO_CFG_DIR = dir;
    const stopBridge = await attachOb11IpcBridge(actions, services, snapshot, deps);
    let stopNetwork: (() => Promise<void>) | undefined;
    try {
        const [server] = await captureListeners(async () => {
            stopNetwork = await assembleNetworkProtocols(
                services,
                protocolSections(snapshot, services.self.uin),
            );
        });
        const address = server?.address();
        if (!address || typeof address === "string") throw new Error("HTTP 未监听");
        const image = { type: "image", data: { file: "image.png" } };
        const body = { group_id: 1, message: [image, image] };
        const ipc = await actions.get("send_group_msg")?.(body);
        const response = await fetch(`http://127.0.0.1:${address.port}/send_group_msg`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
        });
        const failure = {
            status: "failed",
            retcode: 105,
            data: null,
            message: "消息媒体项数超过 1",
        };
        expect(ipc).toMatchObject(failure);
        expect(await response.json()).toMatchObject(failure);
        expect(send).not.toHaveBeenCalled();
    } finally {
        stopBridge();
        await stopNetwork?.();
    }
});

it.each([undefined, {}])(
    "OB11 段为 %j 时只加载当前账号的 Milky，独立提供 HTTP 服务",
    async (onebot11) => {
        const { services, deps } = bridgeFixture(1, 4);
        // 只提供真实 core 和 Milky 子路径，误导入包根或 OB11 会直接失败。
        for (const [name, exports] of [
            ["core", "ProtocolConfig"],
            ["milky", "NapukettoMilkyAdapter, milkyConfigSchema"],
        ] as const) {
            const url = new URL(`../../../../adapter/dist/${name}/index.mjs`, import.meta.url);
            await mkdir(join(dir, name));
            await writeFile(
                join(dir, name, "index.mjs"),
                `export { ${exports} } from "${url.href}";`,
            );
        }
        env.NAPUKETTO_ADAPTER_ENTRY = join(dir, "index.mjs");
        env.NAPUKETTO_NETWORK_ENTRY = deps.env?.networkEntry;
        env.NAPUKETTO_CFG_DIR = dir;
        env.NAPUKETTO_CONFIG_JSON = JSON.stringify({
            accounts: [
                { qq: "other", onebot11: { httpServers: [] } },
                { qq: services.self.uin, onebot11, milky: { enabled: true, port: 0 } },
            ],
        });
        const selected = protocolSections(readHostConfig(services.kernel), services.self.uin);
        let stop: (() => Promise<void>) | undefined;
        try {
            const servers = await captureListeners(async () => {
                stop = await assembleNetworkProtocols(services, selected);
            });
            expect(servers).toHaveLength(1);
            const address = servers[0]?.address();
            if (!address || typeof address === "string") throw new Error("Milky 未监听");
            const response = await fetch(`http://127.0.0.1:${address.port}/api/get_impl_info`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: "{}",
            });
            expect(await response.json()).toMatchObject({ status: "ok", retcode: 0 });
            await stop?.();
            expect(servers[0]?.listening).toBe(false);
        } finally {
            await stop?.();
        }
    },
);

it("无协议时不依赖网络模块，IPC 桥仍提供 OB11 动作", async () => {
    const { services, actions, deps } = bridgeFixture(1, 4);
    env.NAPUKETTO_CONFIG_JSON = JSON.stringify({ accounts: [{ qq: services.self.uin }] });
    const config = readHostConfig(services.kernel);
    env.NAPUKETTO_ADAPTER_ENTRY = join(dir, "index.mjs");
    env.NAPUKETTO_NETWORK_ENTRY = join(dir, "missing.mjs");
    const stop = await assembleNetworkProtocols(
        services,
        protocolSections(config, services.self.uin),
    );
    await stop();
    const stopBridge = await attachOb11IpcBridge(actions, services, config, deps);
    try {
        expect(await actions.get("get_version_info")?.({})).toMatchObject({
            status: "ok",
            retcode: 0,
        });
    } finally {
        stopBridge();
    }
    expect(actions.size).toBe(0);
});

it("OB11 非空段没有启用传输时仍校验字段", async () => {
    const { services, deps } = bridgeFixture(1, 4);
    env.NAPUKETTO_ADAPTER_ENTRY = deps.env?.adapterEntry;
    env.NAPUKETTO_NETWORK_ENTRY = deps.env?.networkEntry;
    env.NAPUKETTO_CONFIG_JSON = JSON.stringify({
        accounts: [{ qq: services.self.uin, onebot11: { heartbeatInterval: "invalid" } }],
    });
    const selected = protocolSections(readHostConfig(services.kernel), services.self.uin);
    await expect(assembleNetworkProtocols(services, selected)).rejects.toBeInstanceOf(ConfigError);
});

it("后续协议校验失败时回收已启动的 OB11 监听", async () => {
    const { services, deps } = bridgeFixture(1, 4);
    env.NAPUKETTO_ADAPTER_ENTRY = deps.env?.adapterEntry;
    env.NAPUKETTO_NETWORK_ENTRY = deps.env?.networkEntry;
    env.NAPUKETTO_CFG_DIR = dir;
    const selected = protocolSections(readHostConfig(services.kernel), services.self.uin);
    selected.sections.milky = { port: -1 };
    const servers = await captureListeners(async () => {
        await expect(assembleNetworkProtocols(services, selected)).rejects.toThrow(/milky/);
    });
    expect(servers).toHaveLength(1);
    expect(servers[0]?.listening).toBe(false);
});

it("旧动态 schema 剥离预算时 IPC 不挂载 OB11 动作", async () => {
    const { actions, services, deps } = bridgeFixture(1, 4);
    const oldSchema = z.object({
        media: z
            .object({
                outboundPolicy: z.enum(["public-only", "compat"]).optional(),
                localMediaRoots: z.array(z.string()).optional(),
            })
            .optional(),
    });
    const stop = await attachOb11IpcBridge(actions, services, readHostConfig(services.kernel), {
        ...deps,
        importModule: async (url) => {
            if (url.endsWith("/onebot11/index.mjs")) {
                const adapter = await import("@napuketto/adapter/onebot11");
                return { ...adapter, ob11ConfigSchema: oldSchema };
            }
            return await importFileUrl(url);
        },
    });
    try {
        expect(actions.size).toBe(0);
    } finally {
        stop();
    }
});

it("账号的非法预算仍从 IPC 装配抛出配置错误", async () => {
    const { actions, services, deps } = bridgeFixture(0, 4);
    await expect(
        attachOb11IpcBridge(actions, services, readHostConfig(services.kernel), deps),
    ).rejects.toBeInstanceOf(ConfigError);
    expect(actions.size).toBe(0);
});
