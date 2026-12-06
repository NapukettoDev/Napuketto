import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { readAdapterVersion } from "../../src/internal/adapter-version.js";
import type { MilkyApi as MilkyApiType } from "../../src/milky/api.js";
import { MessageSeqIndex } from "../../src/milky/helper/state/seq-index.js";
import { stub } from "./stub.js";

vi.mock("node:fs", async (importOriginal) => {
    const fs = await importOriginal<typeof import("node:fs")>();
    return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

interface AdapterPackageJson {
    name: string;
    version: string;
}

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function readExpectedPackage(): AdapterPackageJson {
    const raw = readFileSync(resolve(PACKAGE_DIR, "package.json"), "utf8");
    return JSON.parse(raw) as AdapterPackageJson;
}

/** 收集入口文件及其相对 `.mjs` 依赖链，覆盖 tsdown chunk 拆分后的实际代码。 */
function collectLocalMjsFiles(entryPath: string): string[] {
    const visited = new Set<string>();
    const queue = [entryPath];
    while (queue.length > 0) {
        const current = queue.shift();
        if (current === undefined || visited.has(current) || !existsSync(current)) {
            continue;
        }
        visited.add(current);
        const content = readFileSync(current, "utf8");
        const importPattern = /(?:from|import)\s+["'](\.\.?\/[^"']+\.mjs)["']/g;
        for (const match of content.matchAll(importPattern)) {
            const rel = match[1];
            if (rel !== undefined) {
                queue.push(resolve(dirname(current), rel));
            }
        }
    }
    return [...visited];
}

describe("readAdapterVersion", () => {
    it("从源码路径读取当前 @napuketto/adapter package.json 的真实 version 且仅读取一次并缓存", () => {
        const expected = readExpectedPackage();
        expect(expected.name).toBe("@napuketto/adapter");

        const mockedReadFileSync = vi.mocked(readFileSync);
        mockedReadFileSync.mockClear();

        const first = readAdapterVersion();
        const callsAfterFirst = mockedReadFileSync.mock.calls.length;
        const second = readAdapterVersion();

        expect(first).toBe(expected.version);
        expect(second).toBe(expected.version);
        expect(callsAfterFirst).toBeGreaterThan(0);
        expect(mockedReadFileSync).toHaveBeenCalledTimes(callsAfterFirst);
    });

    it("tsdown 构建产物 dist/milky/index.mjs 不再静态内联版本号且运行时可读取真实 version", async () => {
        const expected = readExpectedPackage();
        const distMilkyEntry = resolve(PACKAGE_DIR, "dist/milky/index.mjs");
        expect(existsSync(distMilkyEntry)).toBe(true);

        const bundleFiles = collectLocalMjsFiles(distMilkyEntry);
        const bundleContents = bundleFiles.map((file) => readFileSync(file, "utf8")).join("\n");

        expect(bundleContents).not.toContain(expected.version);
        expect(bundleContents).toContain("package.json");
        expect(bundleContents).toContain("readFileSync");

        const builtMilky = (await import(pathToFileURL(distMilkyEntry).href)) as {
            MilkyApi: typeof MilkyApiType;
        };
        const api = new builtMilky.MilkyApi(
            stub<ConstructorParameters<typeof MilkyApiType>[0]>({
                self: { uin: "10000", nickname: "机器人" },
            }),
            new MessageSeqIndex(),
        );
        expect(api.implVersion).toBe(expected.version);
    });
});
