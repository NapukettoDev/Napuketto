import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readMediaPatchStatus } from "../../../src/host/bootstrap/media-patch-status.js";

it("补丁状态拒绝上次启动残留并识别本次 stub 禁用状态", async () => {
    const dir = await mkdtemp(join(tmpdir(), "napuketto-patch-status-"));
    try {
        const path = join(dir, "media-patch-status.json");
        const notBefore = Date.now() - 500;
        const prior = new Date(notBefore - 5000);
        await writeFile(path, '{"state":"applied"}');
        await utimes(path, prior, prior);
        expect(readMediaPatchStatus(path, notBefore)).toBeUndefined();
        await writeFile(
            path,
            '{"state":"disabled_by_env","componentA":"skipped","componentB":"skipped"}',
        );
        expect(readMediaPatchStatus(path, notBefore)).toEqual({
            state: "disabled_by_env",
            componentA: "skipped",
            componentB: "skipped",
        });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
