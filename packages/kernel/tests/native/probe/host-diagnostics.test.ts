import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHostDiagnostics } from "../../../src/native/probe/host-diagnostics.js";
import { probeRuntime } from "../../../src/native/probe/probe.js";
import { startListenerRecording } from "../../../src/native/probe/probe-listener.js";
import type { WrapperContext } from "../../../src/native/wrapper/lifecycle.js";

const dirs: string[] = [];
const originalCfgDir = process.env["NAPUKETTO_CFG_DIR"];
const originalSandbox = process.env["NAPUKETTO_SANDBOX_ROOT"];

function createTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
}

afterEach(() => {
    if (originalCfgDir === undefined) {
        delete process.env["NAPUKETTO_CFG_DIR"];
    } else {
        process.env["NAPUKETTO_CFG_DIR"] = originalCfgDir;
    }
    if (originalSandbox === undefined) {
        delete process.env["NAPUKETTO_SANDBOX_ROOT"];
    } else {
        process.env["NAPUKETTO_SANDBOX_ROOT"] = originalSandbox;
    }
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("host-diagnostics 白名单收紧", () => {
    it("拒绝 util.copyFile、richMediaService.downloadFileByUrl 与 uploadRMFileWithoutMsg", async () => {
        let called = false;
        const util = {
            copyFile() {
                called = true;
            },
        };
        const richMediaService = {
            downloadFileByUrl() {
                called = true;
            },
            uploadRMFileWithoutMsg() {
                called = true;
            },
        };
        const session = {
            getRichMediaService: () => richMediaService,
        };
        const actions = createHostDiagnostics({ session, util });

        const utilRes = await actions.get("diag.utilCall")?.({
            method: "copyFile",
            args: ["a", "b"],
        });
        expect(utilRes).toMatchObject({ ok: false });

        const dlRes = await actions.get("diag.richMediaCall")?.({
            method: "downloadFileByUrl",
            args: ["https://example.invalid"],
        });
        expect(dlRes).toMatchObject({ ok: false });

        const ulRes = await actions.get("diag.richMediaCall")?.({
            method: "uploadRMFileWithoutMsg",
            args: ["/etc/passwd"],
        });
        expect(ulRes).toMatchObject({ ok: false });

        expect(called).toBe(false);

        const methodsRes = await actions.get("diag.utilCall")?.({ method: "__methods" });
        expect(methodsRes).toMatchObject({ methods: expect.arrayContaining(["copyFile"]) });
    });
});

describe("probe 与 listener 录制输出脱敏及路径校验", () => {
    it("startListenerRecording 对凭据字段脱敏并拒绝非纯文件名", () => {
        const dir = createTempDir("napuketto-probe-listener-");
        process.env["NAPUKETTO_CFG_DIR"] = dir;
        process.env["NAPUKETTO_SANDBOX_ROOT"] = dir;

        const listeners: Record<string, (...args: unknown[]) => void>[] = [];
        const ctx = {
            exports: {},
            engine: {},
            session: {
                getMsgService: () => ({
                    addKernelMsgListener(listener: Record<string, (...args: unknown[]) => void>) {
                        listeners.push(listener);
                        return 1;
                    },
                }),
            },
        } as unknown as WrapperContext;

        expect(() => startListenerRecording(ctx, "../escape.jsonl")).toThrow();

        const res = startListenerRecording(ctx, "rec.jsonl");
        listeners[0]?.["onRecvMsg"]?.({
            a2: "secret-a2",
            d2Key: "secret-d2key",
            pngBase64QrcodeData: "secret-qr",
            normal: "visible",
        });

        const content = readFileSync(res.file, "utf8");
        expect(content).not.toContain("secret-a2");
        expect(content).not.toContain("secret-d2key");
        expect(content).not.toContain("secret-qr");
        expect(content).toContain("[Redacted]");
        expect(content).toContain("visible");
    });

    it("probeRuntime 拒绝路径穿越文件名并在沙箱内脱敏落盘", () => {
        const dir = createTempDir("napuketto-probe-runtime-");
        process.env["NAPUKETTO_CFG_DIR"] = dir;
        process.env["NAPUKETTO_SANDBOX_ROOT"] = dir;

        const ctx = {
            exports: {},
            engine: {},
            session: {},
        } as unknown as WrapperContext;

        const bad = probeRuntime(ctx, "../escape.json");
        expect(bad["probeFileError"]).toBeDefined();

        const ok = probeRuntime(ctx, "probe.json");
        expect(ok["probeFile"]).toBe(join(dir, "probe.json"));
        expect(readFileSync(join(dir, "probe.json"), "utf8")).toContain('"timestamp"');
    });
});
