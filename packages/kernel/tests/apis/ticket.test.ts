import { once } from "node:events";
import { createServer, get as httpGet, type RequestListener, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { fetchJumpCookies, parseSetCookieHeaders, TicketApi } from "../../src/apis/ticket.js";
import type { NodeIQQNTWrapperSession } from "../../src/types/index.js";

const servers: Server[] = [];

afterEach(async () => {
    for (const server of servers.splice(0)) {
        const closed = once(server, "close");
        server.close();
        server.closeAllConnections();
        await closed;
    }
});

async function startHttpServer(handler: RequestListener): Promise<string> {
    const server = createServer(handler);
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") {
        throw new Error("未取得环回端口");
    }
    return `http://127.0.0.1:${addr.port}`;
}

function createTicketApi(): { api: TicketApi; getCalls: () => number } {
    let calls = 0;
    const session = {
        getTicketService() {
            return {
                async forceFetchClientKey() {
                    calls += 1;
                    return { result: 0, errMsg: "", clientKey: "fake-key" };
                },
            };
        },
    } as unknown as NodeIQQNTWrapperSession;
    return { api: new TicketApi(session), getCalls: () => calls };
}

describe("TicketApi 输入校验与 Set-Cookie 解析", () => {
    it.each([
        "evil.com",
        "evilqq.com",
        "qq.com.evil.com",
        "qun.qq.com:8443",
        "qun.qq.com/path",
        "",
    ])("getCookies 拒绝非法域名 %s 且不调用原生服务", async (domain) => {
        const { api, getCalls } = createTicketApi();
        await expect(api.getCookies(domain, "10001")).rejects.toMatchObject({
            code: "INVALID_PARAM",
        });
        expect(getCalls()).toBe(0);
    });

    it.each(["", "0", "01234", "123a", "-10001", "10001&x=1"])(
        "getCookies 拒绝非法 uin %s 且不调用原生服务",
        async (uin) => {
            const { api, getCalls } = createTicketApi();
            await expect(api.getCookies("qun.qq.com", uin)).rejects.toMatchObject({
                code: "INVALID_PARAM",
            });
            expect(getCalls()).toBe(0);
        },
    );

    it("parseSetCookieHeaders 使用 null 原型避免原型键碰撞", () => {
        const cookies = parseSetCookieHeaders([
            "skey=abc; Path=/",
            "__proto__=polluted; Path=/",
            "constructor=boom; HttpOnly",
            "toString=bad",
        ]);
        expect(Object.getPrototypeOf(cookies)).toBeNull();
        expect(cookies["skey"]).toBe("abc");
        const protoKey = "__proto__";
        expect(cookies[protoKey]).toBe("polluted");
        expect(cookies["constructor"]).toBe("boom");
        expect(cookies["toString"]).toBe("bad");
        expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    });
});

describe("fetchJumpCookies 3xx 重定向与跨跳 Cookie 累积", () => {
    it("跟随 302 跳转链携带前序 Cookie 并合并最终 p_skey 与 p_uin", async () => {
        const seenCookies: Array<string | undefined> = [];
        const baseUrl = await startHttpServer((req, res) => {
            seenCookies.push(req.headers.cookie);
            if (req.url === "/jump") {
                res.writeHead(302, {
                    Location: "/check_sig?sig=ok",
                    "Set-Cookie": [
                        "uin=o10001; Path=/; Domain=.qq.com",
                        "skey=@abc123; Path=/; Domain=.qq.com",
                        "p_skey=; Path=/; Domain=.qq.com",
                    ],
                });
                res.end();
                return;
            }
            if (req.url === "/check_sig?sig=ok") {
                res.writeHead(302, {
                    Location: "/10001/infocenter",
                    "Set-Cookie": [
                        "p_uin=o10001; Path=/; Domain=qun.qq.com",
                        "p_skey=real-qun-pskey; Path=/; Domain=qun.qq.com; HttpOnly",
                    ],
                });
                res.end();
                return;
            }
            res.writeHead(200, {
                "Set-Cookie": ["p_skey=; Max-Age=0; Path=/", "extra=v1; Path=/"],
            });
            res.end("ok");
        });

        const cookies = await fetchJumpCookies(`${baseUrl}/jump`, {
            requester: httpGet,
            validateRedirectUrl: (u) => u.hostname === "127.0.0.1",
        });

        expect(Object.getPrototypeOf(cookies)).toBeNull();
        expect(seenCookies).toEqual([
            undefined,
            "uin=o10001; skey=@abc123",
            "uin=o10001; skey=@abc123; p_skey=real-qun-pskey; p_uin=o10001",
        ]);
        expect(cookies).toEqual({
            uin: "o10001",
            skey: "@abc123",
            p_uin: "o10001",
            p_skey: "real-qun-pskey",
            extra: "v1",
        });
    });

    it("超出最大重定向跳数时抛出 UNKNOWN KernelError", async () => {
        const baseUrl = await startHttpServer((_req, res) => {
            res.writeHead(302, { Location: "/loop" });
            res.end();
        });

        await expect(
            fetchJumpCookies(`${baseUrl}/loop`, {
                requester: httpGet,
                maxRedirects: 2,
                validateRedirectUrl: (u) => u.hostname === "127.0.0.1",
            }),
        ).rejects.toMatchObject({
            code: "UNKNOWN",
            message: expect.stringContaining("重定向次数超限"),
        });
    });

    it("重定向目标不在 *.qq.com HTTPS 白名单时拒绝跟随并抛出 INVALID_PARAM", async () => {
        const baseUrl = await startHttpServer((_req, res) => {
            res.writeHead(302, {
                Location: "https://evil.example.com/steal",
                "Set-Cookie": ["skey=secret; Path=/"],
            });
            res.end();
        });

        await expect(
            fetchJumpCookies(`${baseUrl}/jump`, {
                requester: httpGet,
            }),
        ).rejects.toMatchObject({
            code: "INVALID_PARAM",
            message: expect.stringContaining("白名单"),
        });
    });
});
