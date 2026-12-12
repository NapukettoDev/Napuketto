import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";

it("原生 Node 直接运行更新入口，离线请求失败时报告错误", () => {
    const offline = 'globalThis.fetch = async url => { throw new Error("offline " + url) }';
    const result = spawnSync(
        process.execPath,
        [
            "--import",
            `data:text/javascript,${encodeURIComponent(offline)}`,
            join(import.meta.dirname, "update-releases.ts"),
            "--dry-run",
        ],
        { encoding: "utf8" },
    );
    expect(result.stderr).toMatch(/offline https:\/\/.*pcConfig\.json/);
    expect(result.status).toBe(1);
});
