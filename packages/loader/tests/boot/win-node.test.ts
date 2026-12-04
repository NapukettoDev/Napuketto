import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
    assertValidNodeVersion,
    DEFAULT_WIN_NODE_VERSION,
    DEFAULT_WIN_NODE_ZIP_SHA256,
    ensureWinNode,
    resolveWinNodeUrl,
} from "../../src/boot/win-node.js";

const dirs: string[] = [];
const originalUrl = process.env["NAPUKETTO_WIN_NODE_URL"];
const originalVersion = process.env["NAPUKETTO_WIN_NODE_VERSION"];
const originalPath = process.env["NAPUKETTO_WIN_NODE_PATH"];

function createTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
}

afterEach(() => {
    if (originalUrl === undefined) {
        delete process.env["NAPUKETTO_WIN_NODE_URL"];
    } else {
        process.env["NAPUKETTO_WIN_NODE_URL"] = originalUrl;
    }
    if (originalVersion === undefined) {
        delete process.env["NAPUKETTO_WIN_NODE_VERSION"];
    } else {
        process.env["NAPUKETTO_WIN_NODE_VERSION"] = originalVersion;
    }
    if (originalPath === undefined) {
        delete process.env["NAPUKETTO_WIN_NODE_PATH"];
    } else {
        process.env["NAPUKETTO_WIN_NODE_PATH"] = originalPath;
    }
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("ensureWinNode 路径、协议与完整性校验", () => {
    it.each(["../v24.16.0", "v24.16.0/../../x", "24.16.0", "v24.16", "v24.16.0-rc1", ""])(
        "拒绝非法版本号 %j",
        async (badVersion) => {
            expect(() => assertValidNodeVersion(badVersion)).toThrow();
            const root = createTempDir("napuketto-win-node-ver-");
            await expect(ensureWinNode({ dataRoot: root, version: badVersion })).rejects.toThrow();
        },
    );

    it.each([
        "http://nodejs.org/dist/v24.16.0/node-v24.16.0-win-x64.zip",
        "file:///C:/Windows/System32/calc.exe",
        "ftp://example.invalid/node.zip",
        "not-a-url",
    ])("拒绝非 https 的自定义下载地址 %j", (badUrl) => {
        expect(() => resolveWinNodeUrl(DEFAULT_WIN_NODE_VERSION, badUrl)).toThrow(/HTTPS/);
    });

    it("默认版本传官方 SHA-256、原子落地缓存并校验篡改", async () => {
        delete process.env["NAPUKETTO_WIN_NODE_PATH"];
        delete process.env["NAPUKETTO_WIN_NODE_URL"];
        delete process.env["NAPUKETTO_WIN_NODE_VERSION"];

        const root = createTempDir("napuketto-win-node-cache-");
        let downloadCount = 0;
        let seenExpectedSha = "";
        const fakeExeContent = Buffer.from("MZ-fake-node-binary-v24.16.0");

        const deps = {
            downloadFile: async (opts: { dest: string; url?: string; expectedSha256?: string }) => {
                downloadCount += 1;
                seenExpectedSha = opts.expectedSha256 ?? "";
                writeFileSync(opts.dest, "fake-zip-bytes");
                return {
                    sha256:
                        opts.expectedSha256 ??
                        createHash("sha256").update("fake-zip-bytes").digest("hex"),
                    verified: true,
                };
            },
            extractInstaller: async (_archive: string, destDir: string) => {
                const nested = join(destDir, `node-${DEFAULT_WIN_NODE_VERSION}-win-x64`);
                mkdirSync(nested, { recursive: true });
                writeFileSync(join(nested, "node.exe"), fakeExeContent);
            },
        };

        const first = await ensureWinNode({ dataRoot: root }, deps);
        expect(first.version).toBe(DEFAULT_WIN_NODE_VERSION);
        expect(seenExpectedSha).toBe(DEFAULT_WIN_NODE_ZIP_SHA256);
        expect(downloadCount).toBe(1);
        expect(readFileSync(first.exePath)).toEqual(fakeExeContent);

        // 再次调用命中清单哈希校验，不重复下载
        const second = await ensureWinNode({ dataRoot: root }, deps);
        expect(second.exePath).toBe(first.exePath);
        expect(downloadCount).toBe(1);

        // 篡改缓存 node.exe 后，不信任旧缓存并重新下载恢复
        writeFileSync(first.exePath, "tampered-binary");
        const third = await ensureWinNode({ dataRoot: root }, deps);
        expect(downloadCount).toBe(2);
        expect(readFileSync(third.exePath)).toEqual(fakeExeContent);
    });
});
