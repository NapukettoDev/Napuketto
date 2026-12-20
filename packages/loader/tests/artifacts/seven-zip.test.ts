import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
    linuxArm64SevenZip,
    linuxSevenZip,
    linuxSevenZipForArch,
} from "../../src/artifacts/manifests/seven-zip.js";
import {
    bundledSevenZipSupported,
    ensureLinuxSevenZip,
    linuxSevenZipUrl,
} from "../../src/artifacts/seven-zip.js";

describe("7-Zip 多架构解析", () => {
    let dir: string;
    const savedEnv: Record<string, string | undefined> = {};

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), "napuketto-7z-"));
        for (const key of ["NAPUKETTO_7Z_PATH", "NAPUKETTO_7Z_URL", "PATH"]) {
            savedEnv[key] = process.env[key];
        }
    });

    afterEach(async () => {
        for (const [key, value] of Object.entries(savedEnv)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
        await rm(dir, { recursive: true, force: true });
    });

    it("仅 Linux x64 使用内置 7zz，arm64 走独立清单", () => {
        expect(bundledSevenZipSupported("linux", "x64")).toBe(true);
        expect(bundledSevenZipSupported("linux", "arm64")).toBe(false);
        expect(bundledSevenZipSupported("win32", "x64")).toBe(true);

        expect(linuxSevenZipForArch("x64")).toBe(linuxSevenZip);
        expect(linuxSevenZipForArch("arm64")).toBe(linuxArm64SevenZip);
        expect(linuxSevenZipForArch("riscv64")).toBeNull();
    });

    it("按架构返回官方下载 URL 并允许 NAPUKETTO_7Z_URL 覆盖", () => {
        delete process.env["NAPUKETTO_7Z_URL"];
        expect(linuxSevenZipUrl("x64")).toBe(linuxSevenZip.archive.url);
        expect(linuxSevenZipUrl("arm64")).toBe(linuxArm64SevenZip.archive.url);

        process.env["NAPUKETTO_7Z_URL"] = "https://mirror.example.com/7z-arm64.tar.xz";
        expect(linuxSevenZipUrl("arm64")).toBe("https://mirror.example.com/7z-arm64.tar.xz");
    });

    it("ensureLinuxSevenZip 优先尊重 NAPUKETTO_7Z_PATH", async () => {
        const fake7z = join(dir, "custom-7zz");
        await writeFile(fake7z, "stub");
        process.env["NAPUKETTO_7Z_PATH"] = fake7z;

        const result = await ensureLinuxSevenZip({ dataRoot: dir, arch: "arm64" });
        expect(result.exe).toBe(fake7z);
        expect(result.source).toContain("NAPUKETTO_7Z_PATH");
    });

    it("arm64 在系统 PATH 存在 7zz 时直接复用系统工具", async () => {
        delete process.env["NAPUKETTO_7Z_PATH"];
        const fakeBinDir = join(dir, "bin");
        const fake7zz = join(fakeBinDir, "7zz");
        const { mkdir } = await import("node:fs/promises");
        await mkdir(fakeBinDir, { recursive: true });
        await writeFile(fake7zz, "stub");
        process.env["PATH"] = fakeBinDir;

        if (process.platform === "win32") {
            // findSystemSevenZip 按 process.platform 选分隔符与文件名，Windows 上无 7zz 候选
            return;
        }
        const result = await ensureLinuxSevenZip({ dataRoot: dir, arch: "arm64" });
        expect(result.exe).toBe(fake7zz);
        expect(result.source).toContain("系统 PATH");
    });

    it("不支持的 Linux 架构且无系统 7z 时报可读错误", async () => {
        delete process.env["NAPUKETTO_7Z_PATH"];
        process.env["PATH"] = dir;

        await expect(ensureLinuxSevenZip({ dataRoot: dir, arch: "riscv64" })).rejects.toThrow(
            /riscv64/,
        );
    });
});
