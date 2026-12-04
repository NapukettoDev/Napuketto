import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseSilkDurationMs, probeSilkDurationMs } from "../../../src/apis/msg/silk-meta.js";

const dirs: string[] = [];

function createTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
}

function buildSilkBuffer(
    frameLengths: readonly number[],
    options: { tencent?: boolean; terminator?: boolean; trailing?: Uint8Array } = {},
): Buffer {
    const tencent = options.tencent ?? true;
    const header = Buffer.from(tencent ? "\u0002#!SILK_V3" : "#!SILK_V3", "latin1");
    const parts: Buffer[] = [header];
    for (const len of frameLengths) {
        const lenBuf = Buffer.alloc(2);
        lenBuf.writeUInt16LE(len, 0);
        parts.push(lenBuf, Buffer.alloc(len, 0x5a));
    }
    if (options.terminator) {
        parts.push(Buffer.from([0xff, 0xff]));
    }
    if (options.trailing !== undefined) {
        parts.push(Buffer.from(options.trailing));
    }
    return Buffer.concat(parts);
}

afterAll(() => {
    for (const dir of dirs) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("parseSilkDurationMs", () => {
    it("精确统计腾讯头高码率 SILK 帧时长（含 DTX 零长帧）", () => {
        // 500 帧 × 20ms = 10_000ms，其中穿插 0 字节 DTX 帧与 120 字节高码率帧
        const frames = Array.from({ length: 500 }, (_, i) => (i % 50 === 0 ? 0 : 120));
        const silk = buildSilkBuffer(frames, { tencent: true, terminator: false });
        expect(parseSilkDurationMs([silk])).toBe(10_000);
    });

    it("支持标准 #!SILK_V3 头与 0xFFFF 结束符", () => {
        const silk = buildSilkBuffer([40, 60, 80], { tencent: false, terminator: true });
        expect(parseSilkDurationMs([silk])).toBe(60);
    });

    it("支持逐字节极小分块跨头与跨长度字段扫描", () => {
        const tencentSilk = buildSilkBuffer([10, 20, 30, 40], { tencent: true });
        const stdSilk = buildSilkBuffer([15, 25, 35], { tencent: false, terminator: true });
        const byteChunks = (buf: Buffer): Uint8Array[] =>
            Array.from({ length: buf.length }, (_, i) => buf.subarray(i, i + 1));

        expect(parseSilkDurationMs(byteChunks(tencentSilk))).toBe(80);
        expect(parseSilkDurationMs(byteChunks(stdSilk))).toBe(60);
    });

    it("拒绝非 SILK、空帧、截断帧、非法帧长与结束符后冗余字节", () => {
        expect(parseSilkDurationMs([Buffer.from("not-a-silk-file")])).toBeUndefined();
        expect(parseSilkDurationMs([buildSilkBuffer([], { tencent: true })])).toBeUndefined();
        expect(
            parseSilkDurationMs([buildSilkBuffer([20, 30], { tencent: true }).subarray(0, -1)]),
        ).toBeUndefined();
        expect(
            parseSilkDurationMs([
                buildSilkBuffer([20], { tencent: true, trailing: Buffer.from([0x05]) }),
            ]),
        ).toBeUndefined();
        expect(
            parseSilkDurationMs([
                buildSilkBuffer([20], {
                    tencent: false,
                    terminator: true,
                    trailing: Buffer.from([0x00]),
                }),
            ]),
        ).toBeUndefined();

        const badLen = Buffer.concat([
            Buffer.from("\u0002#!SILK_V3", "latin1"),
            Buffer.from([0x00, 0x80]), // 0x8000 > 0x7fff
        ]);
        expect(parseSilkDurationMs([badLen])).toBeUndefined();
    });
});

describe("probeSilkDurationMs", () => {
    it("跨 64 KiB 读取块精确探测本地大 SILK 文件时长", async () => {
        const dir = createTempDir("napuketto-silk-meta-");
        // 600 帧 × 150B = 90 KiB（跨越 64 KiB 分块边界），时长 12_000ms
        const frames = Array.from({ length: 600 }, () => 150);
        const file = join(dir, "high-bitrate.silk");
        writeFileSync(file, buildSilkBuffer(frames, { tencent: true }));

        expect(await probeSilkDurationMs(file)).toBe(12_000);
    });

    it("非 SILK 文件或缺失路径静默返回 undefined", async () => {
        const dir = createTempDir("napuketto-silk-meta-bad-");
        const plain = join(dir, "plain.bin");
        writeFileSync(plain, Buffer.alloc(1024, 0x11));

        expect(await probeSilkDurationMs(plain)).toBeUndefined();
        expect(await probeSilkDurationMs(join(dir, "missing.silk"))).toBeUndefined();
    });
});
