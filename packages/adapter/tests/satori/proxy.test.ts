/**
 * satori/proxy.test.ts：GET /v1/proxy/* 媒体代理与 proxy_urls 集成测试
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { EventBroadcaster } from "@napuketto/network";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket as WsClient } from "ws";
import { MediaCache } from "../../src/internal/infra/media-cache.js";
import { createSatoriActionRegistry } from "../../src/satori/action/index.js";
import { satoriConfigSchema, toLogin } from "../../src/satori/helper/index.js";
import { assembleSatoriTransports, type SatoriTransportSet } from "../../src/satori/transport.js";
import { Opcode } from "../../src/satori/types/index.js";
import { openLoopback } from "../internal/infra/loopback.js";
import { stubSatoriApi } from "./test-support.js";

const SELF = { uin: "10001", nickname: "机器人" };
const TOKEN = "satori-proxy-token";
const PNG_1X1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
);
const SILK_HEADER = Buffer.from("#!SILK_V3\x01\x02\x03\x04");
const RAW_BYTES = Buffer.from([0x01, 0x02, 0x03, 0xff, 0x00, 0xfe]);

interface ProxyFixture {
    dir: string;
    mediaCache: MediaCache;
    set: SatoriTransportSet;
    ports: { http: number; ws: number };
    setNow: (ms: number) => void;
    close: () => Promise<void>;
}

async function createFixture(token?: string): Promise<ProxyFixture> {
    const dir = await mkdtemp(join(tmpdir(), "napuketto-satori-proxy-"));
    let currentTime = 1_700_000_000_000;
    const mediaCache = new MediaCache({
        root: dir,
        owner: { protocol: "satori", account: SELF.uin },
        ttlMs: 60_000,
        now: () => currentTime,
    });
    const api = stubSatoriApi();
    const broadcaster = new EventBroadcaster();
    const registry = createSatoriActionRegistry({ api: api as never });
    const set = assembleSatoriTransports({
        config: satoriConfigSchema.parse({
            ...(token !== undefined ? { token } : {}),
            httpServers: [{ enabled: true, host: "127.0.0.1", port: 0 }],
            wsServers: [{ enabled: true, host: "127.0.0.1", port: 0 }],
        }),
        broadcaster,
        registry,
        login: () => toLogin(SELF, 0, true),
        mediaProxy: {
            cacheDir: dir,
            account: SELF.uin,
            mediaCache,
        },
    });
    const [http, ws] = set.adapters;
    const ports = {
        http: await openLoopback(http),
        ws: await openLoopback(ws),
    };
    return {
        dir,
        mediaCache,
        set,
        ports,
        setNow: (ms: number) => {
            currentTime = ms;
        },
        close: async () => {
            await set.close();
            await rm(dir, { recursive: true, force: true });
        },
    };
}

function toInternalRef(filePath: string): string {
    return `internal:qq/${SELF.uin}/_tmp/${basename(dirname(filePath))}/${basename(filePath)}`;
}

function waitReady(port: number, token?: string): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
        const ws = new WsClient(`ws://127.0.0.1:${port}/v1/events`);
        const timer = setTimeout(() => {
            ws.terminate();
            reject(new Error("等待 READY 超时"));
        }, 3000);
        ws.once("error", (err) => {
            clearTimeout(timer);
            reject(err);
        });
        ws.once("open", () => {
            ws.send(
                JSON.stringify({
                    op: Opcode.IDENTIFY,
                    body: token !== undefined ? { token } : {},
                }),
            );
        });
        ws.once("message", (data: unknown) => {
            clearTimeout(timer);
            ws.close();
            resolve(JSON.parse(String(data)) as Record<string, unknown>);
        });
    });
}

describe("Satori 媒体代理 GET /v1/proxy/*", () => {
    let openFixture: ProxyFixture;
    let authFixture: ProxyFixture;
    let pngRef: string;
    let silkRef: string;
    let binRef: string;

    beforeAll(async () => {
        openFixture = await createFixture();
        authFixture = await createFixture(TOKEN);

        const pngFile = await openFixture.mediaCache.create(
            openFixture.dir,
            ".png",
            async (path) => {
                await writeFile(path, PNG_1X1);
            },
            "reference",
        );
        pngRef = toInternalRef(pngFile);

        const silkFile = await openFixture.mediaCache.create(
            openFixture.dir,
            ".silk",
            async (path) => {
                await writeFile(path, SILK_HEADER);
            },
            "reference",
        );
        silkRef = toInternalRef(silkFile);

        const binFile = await openFixture.mediaCache.create(
            openFixture.dir,
            ".bin",
            async (path) => {
                await writeFile(path, RAW_BYTES);
            },
            "reference",
        );
        binRef = toInternalRef(binFile);
    });

    afterAll(async () => {
        await openFixture.close();
        await authFixture.close();
    });

    it("READY 与 POST /v1/meta 在装配媒体代理时宣告 proxy_urls: ['internal:']", async () => {
        const metaRes = await fetch(`http://127.0.0.1:${openFixture.ports.http}/v1/meta`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
        });
        expect(metaRes.status).toBe(200);
        await expect(metaRes.json()).resolves.toMatchObject({
            logins: [{ platform: "qq", status: 1 }],
            proxy_urls: ["internal:"],
        });

        const ready = await waitReady(openFixture.ports.ws);
        expect(ready["op"]).toBe(Opcode.READY);
        expect(ready["body"]).toMatchObject({
            logins: [{ platform: "qq", status: 1 }],
            proxy_urls: ["internal:"],
        });
    });

    it("原始路径 GET /v1/proxy/internal:... 返回 200、准确 Content-Type 与完整二进制字节", async () => {
        const res = await fetch(`http://127.0.0.1:${openFixture.ports.http}/v1/proxy/${pngRef}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toBe("image/png");
        expect(res.headers.get("content-length")).toBe(String(PNG_1X1.length));
        const bytes = Buffer.from(await res.arrayBuffer());
        expect(bytes.equals(PNG_1X1)).toBe(true);
    });

    it("URL 编码路径（encodeURIComponent）正常解码并返回媒体内容", async () => {
        const encoded = encodeURIComponent(pngRef);
        const res = await fetch(`http://127.0.0.1:${openFixture.ports.http}/v1/proxy/${encoded}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toBe("image/png");
        const bytes = Buffer.from(await res.arrayBuffer());
        expect(bytes.equals(PNG_1X1)).toBe(true);
    });

    it("魔数无法识别时按扩展名兜底（.silk → audio/silk，未知扩展名 → application/octet-stream）", async () => {
        const silkRes = await fetch(
            `http://127.0.0.1:${openFixture.ports.http}/v1/proxy/${encodeURIComponent(silkRef)}`,
        );
        expect(silkRes.status).toBe(200);
        expect(silkRes.headers.get("content-type")).toBe("audio/silk");
        expect(Buffer.from(await silkRes.arrayBuffer()).equals(SILK_HEADER)).toBe(true);

        const binRes = await fetch(
            `http://127.0.0.1:${openFixture.ports.http}/v1/proxy/${encodeURIComponent(binRef)}`,
        );
        expect(binRes.status).toBe(200);
        expect(binRes.headers.get("content-type")).toBe("application/octet-stream");
        expect(Buffer.from(await binRes.arrayBuffer()).equals(RAW_BYTES)).toBe(true);
    });

    it("跨账号或非 QQ 平台引用返回 403", async () => {
        const parts = pngRef.split("/");
        const otherAccount = `internal:qq/20002/_tmp/${parts[3]}/${parts[4]}`;
        const otherPlatform = `internal:discord/${SELF.uin}/_tmp/${parts[3]}/${parts[4]}`;

        for (const target of [otherAccount, otherPlatform]) {
            const res = await fetch(
                `http://127.0.0.1:${openFixture.ports.http}/v1/proxy/${encodeURIComponent(target)}`,
            );
            expect(res.status).toBe(403);
        }
    });

    it.each([
        "/v1/proxy",
        "/v1/proxy/",
        "/v1/proxy/internal:qq%ZZ",
        `/v1/proxy/${encodeURIComponent("https://example.com/a.png")}`,
        `/v1/proxy/${encodeURIComponent(`internal:qq/${SELF.uin}/_tmp/../secret`)}`,
        `/v1/proxy/${encodeURIComponent(`internal:qq/${SELF.uin}/_tmp/entry-1-00000000-0000-0000-0000-000000000000/..`)}`,
        `/v1/proxy/${encodeURIComponent(`internal:qq/${SELF.uin}/other/entry-1-00000000-0000-0000-0000-000000000000/media.png`)}`,
    ])("非法路径、非 internal 协议或路径穿越 (%s) 返回 400", async (path) => {
        const res = await fetch(`http://127.0.0.1:${openFixture.ports.http}${path}`);
        expect(res.status).toBe(400);
    });

    it("非 GET 方法访问 /v1/proxy/* 返回 405", async () => {
        const res = await fetch(
            `http://127.0.0.1:${openFixture.ports.http}/v1/proxy/${encodeURIComponent(pngRef)}`,
            {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: "{}",
            },
        );
        expect(res.status).toBe(405);
        await expect(res.json()).resolves.toEqual({ error: "method not allowed" });
    });

    it("不存在或已过期的缓存文件返回 404", async () => {
        const missingRef = `internal:qq/${SELF.uin}/_tmp/entry-1-00000000-0000-0000-0000-000000000000/media.png`;
        const missingRes = await fetch(
            `http://127.0.0.1:${openFixture.ports.http}/v1/proxy/${encodeURIComponent(missingRef)}`,
        );
        expect(missingRes.status).toBe(404);

        const expiringFile = await openFixture.mediaCache.create(
            openFixture.dir,
            ".png",
            async (path) => {
                await writeFile(path, PNG_1X1);
            },
            "reference",
        );
        const expiringRef = toInternalRef(expiringFile);
        openFixture.setNow(1_700_000_120_000);
        const expiredRes = await fetch(
            `http://127.0.0.1:${openFixture.ports.http}/v1/proxy/${encodeURIComponent(expiringRef)}`,
        );
        expect(expiredRes.status).toBe(404);
    });

    it("鉴权优先于代理：缺 token 或错误 token 返回 401，正确 token 放行", async () => {
        const authPng = await authFixture.mediaCache.create(
            authFixture.dir,
            ".png",
            async (path) => {
                await writeFile(path, PNG_1X1);
            },
            "reference",
        );
        const ref = toInternalRef(authPng);
        const url = `http://127.0.0.1:${authFixture.ports.http}/v1/proxy/${encodeURIComponent(ref)}`;

        const noAuth = await fetch(url);
        expect(noAuth.status).toBe(401);

        const wrongAuth = await fetch(url, { headers: { authorization: "Bearer wrong" } });
        expect(wrongAuth.status).toBe(401);

        const okAuth = await fetch(url, { headers: { authorization: `Bearer ${TOKEN}` } });
        expect(okAuth.status).toBe(200);
        expect(Buffer.from(await okAuth.arrayBuffer()).equals(PNG_1X1)).toBe(true);
    });
});
