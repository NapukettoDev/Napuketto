import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { toFileUrl } from "../../../src/host/runtime/module-loader.js";

describe("module-loader toFileUrl", () => {
    it("使用 pathToFileURL 规范编码路径与特殊字符", () => {
        const sample = resolve("dir with spaces", "hash#entry?v=1", "index.mjs");
        const url = toFileUrl(sample);
        expect(url).toBe(pathToFileURL(sample).href);
        expect(url).toContain("%20");
        expect(url).toContain("%23");
        expect(url).toContain("%3F");
    });
});
