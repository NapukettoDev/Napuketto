import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "@napuketto/kernel";
import { afterEach, expect, it, vi } from "vitest";
import { readLaunchMediaPatch, resolveCliConfigSource } from "../../src/config/store.js";

afterEach(() => vi.unstubAllEnvs());

it("直启读取内联优先，其次读取配置文件，缺文件时保持关闭且不生成模板", async () => {
    const dir = await mkdtemp(join(tmpdir(), "napuketto-launch-config-"));
    try {
        const path = join(dir, "napuketto.toml");
        vi.stubEnv("NAPUKETTO_CONFIG", path);
        vi.stubEnv("NAPUKETTO_CONFIG_JSON", undefined);
        const read = () => readLaunchMediaPatch(resolveCliConfigSource({ dataDir: dir }));
        await expect(read()).resolves.toBe(false);
        await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });

        await writeFile(path, "nativeMediaPatch = true\n");
        await expect(read()).resolves.toBe(true);

        vi.stubEnv("NAPUKETTO_CONFIG_JSON", "{}");
        await expect(read()).resolves.toBe(false);
        vi.stubEnv("NAPUKETTO_CONFIG_JSON", '{"nativeMediaPatch":false}');
        await expect(read()).resolves.toBe(false);
        vi.stubEnv("NAPUKETTO_CONFIG_JSON", '{"nativeMediaPatch":"true"}');
        await expect(read()).rejects.toThrow(ConfigError);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
