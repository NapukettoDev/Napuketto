import { writeFile } from "node:fs/promises";
import { expect } from "vitest";
import { cliTest } from "../commands/support.js";

cliTest("单账号启动在定位 QQ 前拒绝坏内联配置", async ({ cli }) => {
    await writeFile(cli.configPath, '[[accounts]]\nqq = "20001"');
    for (const text of [
        '{"accounts":[{"qq":"20002"}]}',
        '{"token":"fixture-secret",',
        '{"accounts":[{"qq":"20001"}],"nativeMediaPatch":"true"}',
    ]) {
        const result = await cli.run(["-q", "20001"], { NAPUKETTO_CONFIG_JSON: text });
        expect(result.code).toBe(78);
        expect(result.stdout + result.stderr).not.toContain("fixture-secret");
    }
});
