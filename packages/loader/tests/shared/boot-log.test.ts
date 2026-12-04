import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { appendPrivateLogLine, resolveBootLogPath } from "../../src/shared/boot-log.js";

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

describe("boot-log 安全落盘", () => {
    it("无 NAPUKETTO_CFG_DIR 时不直接落到共享 tmpdir/napuketto-boot.log", () => {
        const logPath = resolveBootLogPath(undefined);
        expect(logPath).not.toBe(join(tmpdir(), "napuketto-boot.log"));
        expect(logPath.endsWith("napuketto-boot.log")).toBe(true);
    });

    it("appendPrivateLogLine 正常写入普通文件并拒绝目录或符号链接", () => {
        const dir = createTempDir("napuketto-boot-log-");
        const logFile = join(dir, "boot.log");
        appendPrivateLogLine(logFile, "line-1\n");
        appendPrivateLogLine(logFile, "line-2\n");
        expect(readFileSync(logFile, "utf8")).toBe("line-1\nline-2\n");
        if (process.platform !== "win32") {
            expect(statSync(logFile).mode & 0o777).toBe(0o600);
        }

        expect(() => appendPrivateLogLine(dir, "nope\n")).toThrow();

        const target = join(dir, "target.txt");
        writeFileSync(target, "original");
        const link = join(dir, "link.log");
        let symlinkCreated = false;
        try {
            symlinkSync(target, link);
            symlinkCreated = true;
        } catch {
            // Windows 无开发者模式/管理员权限时可能不允许创建符号链接
        }
        if (symlinkCreated) {
            expect(() => appendPrivateLogLine(link, "injected\n")).toThrow();
            expect(readFileSync(target, "utf8")).toBe("original");
        }
    });
});
