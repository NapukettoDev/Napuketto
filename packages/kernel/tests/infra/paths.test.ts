import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PathWrapper } from "../../src/infra/paths.js";

const dirs: string[] = [];

function createTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
}

afterAll(() => {
    for (const dir of dirs) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("PathWrapper 安全校验", () => {
    it.each(["..", ".", "a/b", "a\\b", "../escape", "100\u00001", "100\n1"])(
        "拒绝非法 account 目录段 %j",
        (account) => {
            const root = createTempDir("napuketto-paths-");
            expect(() => new PathWrapper({ dataRoot: root, account })).toThrow();
        },
    );

    it("允许合法单段 account 并创建子目录", () => {
        const root = createTempDir("napuketto-paths-ok-");
        const paths = new PathWrapper({ dataRoot: root, account: "10001" });
        paths.ensure();
        expect(paths.accountDir).toBe(join(root, "10001"));
        expect(statSync(paths.configDir).isDirectory()).toBe(true);
        expect(statSync(paths.logsDir).isDirectory()).toBe(true);
        expect(statSync(paths.cacheDir).isDirectory()).toBe(true);
        if (process.platform !== "win32") {
            expect(statSync(paths.configDir).mode & 0o777).toBe(0o700);
        }
    });
});
