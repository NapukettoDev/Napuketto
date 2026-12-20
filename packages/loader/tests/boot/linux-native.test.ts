import { describe, expect, it } from "vitest";
import {
    defaultLinuxStubPath,
    gnutlsCandidates,
    linuxPreload,
    uuidCandidates,
} from "../../src/boot/linux-native.js";

describe("linuxPreload 路径注入防护", () => {
    it("拼接合法的 stub 与 gnutls 路径", () => {
        expect(
            linuxPreload(
                "/opt/napuketto/libnapuketto_stub.so",
                "/usr/lib/x86_64-linux-gnu/libgnutls.so.30",
            ),
        ).toBe("/opt/napuketto/libnapuketto_stub.so:/usr/lib/x86_64-linux-gnu/libgnutls.so.30");
    });

    it("支持追加 arm64 等架构所需的额外 preload 库（如 libuuid）", () => {
        expect(
            linuxPreload(
                "/opt/napuketto/libnapuketto_stub.so",
                "/usr/lib/aarch64-linux-gnu/libgnutls.so.30",
                ["/usr/lib/aarch64-linux-gnu/libuuid.so.1"],
            ),
        ).toBe(
            "/opt/napuketto/libnapuketto_stub.so:/usr/lib/aarch64-linux-gnu/libgnutls.so.30:/usr/lib/aarch64-linux-gnu/libuuid.so.1",
        );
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

    it.each(["/usr/lib/libuuid.so.1:/tmp/evil.so", "/usr/lib/lib uuid.so.1", ""])(
        "拒绝非法的额外 preload 路径 (%j)",
        (extra) => {
            expect(() =>
                linuxPreload("/opt/napuketto/libnapuketto_stub.so", "/usr/lib/libgnutls.so.30", [
                    extra,
                ]),
            ).toThrow();
        },
    );
});

describe("Linux 架构路径解析", () => {
    it("按架构解析默认 stub 路径", () => {
        expect(defaultLinuxStubPath("x64").replaceAll("\\", "/")).toMatch(
            /native\/prebuilt\/linux-x64\/libnapuketto_stub\.so$/,
        );
        expect(defaultLinuxStubPath("arm64").replaceAll("\\", "/")).toMatch(
            /native\/prebuilt\/linux-arm64\/libnapuketto_stub\.so$/,
        );
    });

    it("按架构返回 gnutls 与 libuuid 候选路径", () => {
        expect(gnutlsCandidates("x64")).toEqual(["/usr/lib/x86_64-linux-gnu/libgnutls.so.30"]);
        expect(gnutlsCandidates("arm64")).toEqual(["/usr/lib/aarch64-linux-gnu/libgnutls.so.30"]);
        expect(uuidCandidates("x64")).toEqual(["/usr/lib/x86_64-linux-gnu/libuuid.so.1"]);
        expect(uuidCandidates("arm64")).toEqual(["/usr/lib/aarch64-linux-gnu/libuuid.so.1"]);
    });
});
