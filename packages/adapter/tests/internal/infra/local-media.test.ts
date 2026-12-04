import { randomUUID } from "node:crypto";
import {
    link,
    lstat,
    mkdir,
    mkdtemp,
    open,
    readdir,
    readFile,
    realpath,
    rename,
    rm,
    symlink,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    hardLinkOwnerMismatch,
    resolveLocalMedia,
} from "../../../src/internal/infra/local-media.js";
import { MEDIA_TEMP_ROOT, MediaCache } from "../../../src/internal/infra/media-cache.js";

vi.mock("node:fs/promises", async (importOriginal) => {
    const fs = await importOriginal<typeof import("node:fs/promises")>();
    return { ...fs, open: vi.fn(fs.open) };
});

describe("resolveLocalMedia", () => {
    let temp: string;
    let allowed: string;
    let sibling: string;
    let cacheRoot: string;
    let cache: MediaCache;

    beforeEach(async () => {
        temp = await realpath(await mkdtemp(join(tmpdir(), "nk-local-media-")));
        allowed = join(temp, "allowed");
        sibling = join(temp, "allowed-other");
        await mkdir(allowed);
        await mkdir(sibling);
        cache = new MediaCache({ owner: { protocol: "onebot11", account: randomUUID() } });
        const seed = await cache.run(() =>
            cache.create(MEDIA_TEMP_ROOT, ".bin", (path) => writeFile(path, "cache seed")),
        );
        cacheRoot = dirname(dirname(seed));
    });

    afterEach(async () => {
        vi.mocked(open).mockReset();
        await rm(cacheRoot, { recursive: true, force: true });
        await rm(temp, { recursive: true, force: true });
    });

    async function expectDenied(
        input: string,
        roots: readonly string[] = [allowed],
        message = "本地媒体路径未授权或文件不可用",
    ) {
        await cache.run(async () => {
            await expect(resolveLocalMedia(input, roots)).rejects.toMatchObject({
                code: "INVALID_PARAM",
                message,
            });
            expect(await readdir(cacheRoot)).toEqual([]);
        });
    }

    it("裸相对路径和本机 file URI 都交付可重开的独立副本", async () => {
        const name = "原始 媒体.bin";
        const source = join(allowed, name);
        const original = Buffer.from([0, 1, 127, 255]);
        await writeFile(source, original);

        const copies = await cache.run(async () => {
            const relative = await resolveLocalMedia(name, [allowed]);
            const fileUrl = await resolveLocalMedia(pathToFileURL(source).href, [allowed]);
            expect(relative).not.toBe(fileUrl);
            await rename(source, join(allowed, "moved.bin"));
            await writeFile(source, "replacement");
            for (const copy of [relative, fileUrl]) {
                expect(basename(copy)).toBe(name);
                expect(await readFile(copy)).toEqual(original);
            }
            return [relative, fileUrl];
        });

        for (const copy of copies) {
            await expect(lstat(copy)).rejects.toMatchObject({ code: "ENOENT" });
        }
        expect(await readdir(cacheRoot)).toEqual([]);
        expect(await readFile(source, "utf8")).toBe("replacement");
        expect(await readFile(join(allowed, "moved.bin"))).toEqual(original);
    });

    it("未配置授权根时拒绝普通文件", async () => {
        const source = join(allowed, "media.bin");
        await writeFile(source, "original");

        await expectDenied(source, []);

        expect(await readFile(source, "utf8")).toBe("original");
    });

    it("拒绝同名前缀兄弟目录的绝对路径及相对越根路径", async () => {
        const outside = join(sibling, "media.bin");
        await writeFile(outside, "outside");

        await expectDenied(outside);
        await expectDenied(join("..", "allowed-other", "media.bin"));

        expect(await readdir(allowed)).toEqual([]);
        expect(await readFile(outside, "utf8")).toBe("outside");
    });

    it("相对路径在多个授权根命中不同文件时拒绝歧义", async () => {
        const inside = join(allowed, "media.bin");
        const outside = join(sibling, "media.bin");
        await writeFile(inside, "inside");
        await writeFile(outside, "outside");

        await expectDenied("media.bin", [allowed, sibling]);

        expect(await readFile(inside, "utf8")).toBe("inside");
        expect(await readFile(outside, "utf8")).toBe("outside");
    });

    it("拒绝解析到授权根外的目录链接", async () => {
        const outside = join(sibling, "media.bin");
        const alias = join(allowed, "linked");
        await writeFile(outside, "outside");
        await symlink(sibling, alias, process.platform === "win32" ? "junction" : "dir");

        await expectDenied(join("linked", "media.bin"));

        expect((await lstat(alias)).isSymbolicLink()).toBe(true);
        expect(await readFile(join(alias, "media.bin"), "utf8")).toBe("outside");
    });

    it("硬链接文件按目录项授权交付独立副本，经其他链接名写入不影响副本", async () => {
        const outside = join(sibling, "media.bin");
        const alias = join(allowed, "hard.bin");
        await writeFile(outside, "original");
        await link(outside, alias);
        expect((await lstat(alias)).nlink).toBe(2);

        await cache.run(async () => {
            const copy = await resolveLocalMedia(alias, [allowed]);
            expect(basename(copy)).toBe("hard.bin");
            await writeFile(outside, "rewritten through other link");
            expect(await readFile(copy, "utf8")).toBe("original");
        });

        expect(await readdir(cacheRoot)).toEqual([]);
        expect(await readFile(alias, "utf8")).toBe("rewritten through other link");
    });

    it("拒绝非普通文件并报明原因", async () => {
        const directory = join(allowed, "directory.bin");
        await mkdir(directory);

        await expectDenied(directory, [allowed], "本地媒体不是普通文件");

        expect(await readdir(directory)).toEqual([]);
    });

    it.each([
        ["ftp://example.com/media.bin", "ftp:"],
        ["base64://AAAA", "base64:"],
        ["internal:qq/1/_tmp/x/y", "internal:"],
    ])("本地入口对 URI 协议 %s 报明不支持而非未授权", async (input, scheme) => {
        await expectDenied(input, [allowed], `不支持的媒体 URI 协议：${scheme}`);
    });

    it("打开期间删除其他硬链接名只改变链接数，仍交付同一文件", async () => {
        const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
        const persisted = join(sibling, "persisted.bin");
        const source = join(allowed, "media.bin");
        await writeFile(persisted, "original");
        await link(persisted, source);
        vi.mocked(open).mockImplementationOnce(async (path, flags, mode) => {
            await rm(persisted);
            return await fs.open(path, flags, mode);
        });

        await cache.run(async () => {
            const copy = await resolveLocalMedia(source, [allowed]);
            expect(await readFile(copy, "utf8")).toBe("original");
        });

        expect((await lstat(source)).nlink).toBe(1);
    });

    it("打开前硬链接名被换成另一 inode 时拒绝交付", async () => {
        const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
        const persisted = join(sibling, "persisted.bin");
        const secret = join(sibling, "secret.bin");
        const source = join(allowed, "media.bin");
        await writeFile(persisted, "original");
        await writeFile(secret, "secret");
        await link(persisted, source);
        vi.mocked(open).mockImplementationOnce(async (path, flags, mode) => {
            await rm(source);
            await link(secret, source);
            return await fs.open(path, flags, mode);
        });

        await expectDenied(source);

        expect(await readFile(source, "utf8")).toBe("secret");
        expect(await readFile(persisted, "utf8")).toBe("original");
    });

    it("打开前文件被换成另一普通文件时拒绝交付", async () => {
        const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
        const source = join(allowed, "media.bin");
        const replacement = join(allowed, "next.bin");
        const moved = join(allowed, "moved.bin");
        await writeFile(source, "original");
        await writeFile(replacement, "replacement");
        vi.mocked(open).mockImplementationOnce(async (path, flags, mode) => {
            await rename(source, moved);
            await rename(replacement, source);
            return await fs.open(path, flags, mode);
        });

        await expectDenied(source);

        expect(await readFile(moved, "utf8")).toBe("original");
        expect(await readFile(source, "utf8")).toBe("replacement");
        await expect(lstat(replacement)).rejects.toMatchObject({ code: "ENOENT" });
    });
});

describe("hardLinkOwnerMismatch", () => {
    const service = 1000;
    const other = 2000n;

    it.each([
        { file: { nlink: 1n, uid: 1000n }, dir: { uid: other }, uid: service, expected: false },
        { file: { nlink: 2n, uid: 1000n }, dir: { uid: 1000n }, uid: service, expected: false },
        { file: { nlink: 2n, uid: other }, dir: { uid: 1000n }, uid: service, expected: false },
        { file: { nlink: 2n, uid: other }, dir: { uid: other }, uid: service, expected: false },
        { file: { nlink: 3n, uid: 1000n }, dir: { uid: other }, uid: service, expected: true },
        { file: { nlink: 2n, uid: 1000n }, dir: { uid: other }, uid: undefined, expected: false },
    ])("文件 $file 目录 $dir 服务 uid $uid → $expected", ({ file, dir, uid, expected }) => {
        expect(hardLinkOwnerMismatch(file, { nlink: 2n, ...dir }, uid)).toBe(expected);
    });
});
