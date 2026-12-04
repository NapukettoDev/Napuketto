import { describe, expect, it } from "vitest";
import { linuxPreload } from "../../src/boot/linux-native.js";

describe("linuxPreload 路径注入防护", () => {
    it("拼接合法的 stub 与 gnutls 路径", () => {
        expect(
            linuxPreload(
                "/opt/napuketto/libnapuketto_stub.so",
                "/usr/lib/x86_64-linux-gnu/libgnutls.so.30",
            ),
        ).toBe("/opt/napuketto/libnapuketto_stub.so:/usr/lib/x86_64-linux-gnu/libgnutls.so.30");
    });

    it.each([
        ["/tmp/a:b.so", "/usr/lib/libgnutls.so.30"],
        ["/tmp/a b.so", "/usr/lib/libgnutls.so.30"],
        ["/tmp/a\tb.so", "/usr/lib/libgnutls.so.30"],
        ["/tmp/a\nb.so", "/usr/lib/libgnutls.so.30"],
        ["/tmp/a.so", "/usr/lib/libgnutls.so.30:/tmp/evil.so"],
        ["/tmp/a.so", "/usr/lib/lib gnutls.so.30"],
        ["", "/usr/lib/libgnutls.so.30"],
        ["/tmp/a.so", ""],
    ])("拒绝含冒号、空白或空路径 (%j, %j)", (stub, gnutls) => {
        expect(() => linuxPreload(stub, gnutls)).toThrow();
    });
});
