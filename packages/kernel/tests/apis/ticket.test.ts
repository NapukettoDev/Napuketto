import { describe, expect, it } from "vitest";
import { parseSetCookieHeaders, TicketApi } from "../../src/apis/ticket.js";
import type { NodeIQQNTWrapperSession } from "../../src/types/index.js";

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
