import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MediaPreparer, sanitizeMediaFileName } from "../../../src/apis/msg/media-prep.js";
import type { NodeIKernelMsgService } from "../../../src/types/index.js";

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

describe("sanitizeMediaFileName", () => {
    it("清洗 Windows/POSIX 路径穿越、控制字符与 NUL", () => {
        expect(sanitizeMediaFileName("..\\..\\evil.txt")).toBe("evil.txt");
        expect(sanitizeMediaFileName("../../secret/report.pdf")).toBe("report.pdf");
        expect(sanitizeMediaFileName("foo\u0000bar\n.png")).toBe("foobar.png");
    });

    it("空名、点号与纯控制字符回退默认名", () => {
        expect(sanitizeMediaFileName("")).toBe("file");
        expect(sanitizeMediaFileName(".")).toBe("file");
        expect(sanitizeMediaFileName("..")).toBe("file");
        expect(sanitizeMediaFileName("/")).toBe("file");
        expect(sanitizeMediaFileName("\\")).toBe("file");
        expect(sanitizeMediaFileName("\u0000\u0007")).toBe("file");
    });
});

describe("MediaPreparer 路径边界与文件名清洗", () => {
    it("清洗 file 元素名称并在允许目录内放置文件", async () => {
        const root = createTempDir("napuketto-media-ok-");
        const src = join(root, "source.bin");
        writeFileSync(src, "hello world");

        const requestedNames: string[] = [];
        const copiedTargets: Array<{ from: string; to: string }> = [];
        const service = {
            getRichMediaFilePathForGuild(req: { fileName: string }) {
                requestedNames.push(req.fileName);
                return join(root, "nt_data", "File", req.fileName);
            },
        } as unknown as NodeIKernelMsgService;
        const util = {
            copyFile(from: string, to: string) {
                copiedTargets.push({ from, to });
            },
        };

        const preparer = new MediaPreparer(service, util, [root]);
        const elements = await preparer.prepareSendElements([
            { type: "file", path: src, name: "..\\..\\payload\u0000.txt" },
        ]);

        expect(requestedNames).toEqual(["payload.txt"]);
        expect(copiedTargets).toEqual([
            { from: src, to: join(root, "nt_data", "File", "payload.txt") },
        ]);
        expect(elements[0]).toMatchObject({
            fileElement: {
                fileName: "payload.txt",
                filePath: join(root, "nt_data", "File", "payload.txt"),
            },
        });
    });

    it("目标路径越出允许目录边界时拒绝并阻止 copyFile", async () => {
        const root = createTempDir("napuketto-media-root-");
        const outside = createTempDir("napuketto-media-out-");
        const src = join(root, "source.bin");
        writeFileSync(src, "hello world");

        let copyCalled = false;
        const service = {
            getRichMediaFilePathForGuild() {
                return join(outside, "escaped.bin");
            },
        } as unknown as NodeIKernelMsgService;
        const util = {
            copyFile() {
                copyCalled = true;
            },
        };

        const preparer = new MediaPreparer(service, util, [root]);
        await expect(
            preparer.prepareSendElements([{ type: "file", path: src, name: "ok.bin" }]),
        ).rejects.toMatchObject({
            code: "INVALID_PARAM",
        });
        expect(copyCalled).toBe(false);
    });
});
