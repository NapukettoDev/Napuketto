import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
    extractLinuxWrapperFiles,
    extractWrapperFiles,
    managedCacheDir,
} from "../../src/artifacts/extract.js";
import { resolveQqInstall } from "../../src/artifacts/install-probe.js";
import { ensureQqFiles, resolveQqFiles } from "../../src/artifacts/locate.js";
import type { QqReleaseEntry, QqReleasePlatform } from "../../src/artifacts/manifests/releases.js";
import { latestRelease, loadQqReleases } from "../../src/artifacts/releases.js";

const VERSION = "9.9.10-10";
const HOST = process.platform === "win32" ? "win32" : "linux";

function nativeHeader(platform: QqReleasePlatform, arm64 = process.arch === "arm64"): Buffer {
    const header = Buffer.alloc(70);
    if (platform === "linux") {
        header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
        header.writeUInt16LE(arm64 ? 0xb7 : 0x3e, 18);
    } else {
        header.writeUInt16LE(0x5a4d);
        header.writeUInt32LE(64, 0x3c);
        header.writeUInt32LE(0x4550, 64);
        header.writeUInt16LE(arm64 ? 0xaa64 : 0x8664, 68);
    }
    return header;
}

async function fakeGroup(
    app: string,
    platform: QqReleasePlatform,
    major = nativeHeader(platform),
): Promise<void> {
    await mkdir(app, { recursive: true });
    await writeFile(join(app, "wrapper.node"), nativeHeader(platform));
    await writeFile(join(app, "major.node"), major);
}

describe("QQ artifact resolution and publication", () => {
    let root: string;

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "napuketto-qq-artifact-"));
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    it("sorts same-platform releases by numeric version and numeric build", () => {
        const makeEntry = (version: string, platform: QqReleasePlatform): QqReleaseEntry => ({
            version,
            platform,
            url: "",
            sha256: "",
            appid: 0,
            source: "fixture",
        });
        expect(
            latestRelease(
                {
                    schema: 2,
                    known: [
                        makeEntry("9.9.10-10", "win32"),
                        makeEntry("9.9.99-1", "linux"),
                        makeEntry("9.9.10-9", "win32"),
                        makeEntry("9.9.9-99", "win32"),
                    ],
                },
                { platform: "win32", arch: "x64" },
            ).version,
        ).toBe(VERSION);
    });

    it("skips incomplete and wrong-architecture groups and accepts legacy package layout", async () => {
        const appDir = (version: string) => join(root, "versions", version, "resources", "app");
        await fakeGroup(appDir(VERSION), HOST);
        await fakeGroup(appDir("9.9.9-99"), HOST);
        await fakeGroup(appDir("9.9.11-1"), HOST, nativeHeader(HOST, process.arch !== "arm64"));
        const incomplete = appDir("9.9.12-1");
        await mkdir(incomplete, { recursive: true });
        await writeFile(join(incomplete, "wrapper.node"), nativeHeader(HOST));
        await expect(
            resolveQqFiles({ qqFilesDir: root, autoDownload: false }),
        ).resolves.toMatchObject({
            version: VERSION,
            origin: "pinned",
            wrapperPath: join(appDir(VERSION), "wrapper.node"),
        });
        expect(resolveQqInstall(join(appDir("9.9.9-99"), "wrapper.node")).version).toBe("9.9.9-99");
        expect(() => resolveQqInstall(join(incomplete, "wrapper.node"))).toThrow("major.node");
    });

    it("rejects a selected group with a different package version", async () => {
        const appDir = join(root, "versions", VERSION, "resources", "app");
        await fakeGroup(appDir, HOST);
        await writeFile(join(appDir, "package.json"), JSON.stringify({ version: "9.9.10-2" }));
        expect(() => resolveQqInstall(join(appDir, "wrapper.node"))).toThrow("不一致");
    });

    it.each(["win32", "linux"] as const)(
        "publishes one complete %s group when concurrent extraction attempts finish",
        async (platform) => {
            const extracted = join(root, "extract");
            const appDir =
                platform === "linux"
                    ? join(extracted, "opt", "QQ", "resources", "app")
                    : join(extracted, "Files", "versions", VERSION, "resources", "app");
            const cache = join(root, "cache");
            const prepare = platform === "linux" ? extractLinuxWrapperFiles : extractWrapperFiles;
            await fakeGroup(appDir, platform);
            await writeFile(join(appDir, "package.json"), JSON.stringify({ version: VERSION }));
            await rm(join(appDir, "major.node"));
            await expect(prepare(extracted, VERSION, cache)).rejects.toThrow("major.node");
            expect(await readdir(managedCacheDir(cache, platform))).toEqual([]);

            await writeFile(join(appDir, "major.node"), nativeHeader(platform));
            const [first, second] = await Promise.all([
                prepare(extracted, VERSION, cache),
                prepare(extracted, VERSION, cache),
            ]);
            expect(first).toEqual(second);
            expect(await readdir(managedCacheDir(cache, platform))).toEqual([VERSION]);
            expect(await readdir(dirname(first.wrapperPath))).toEqual([
                "major.node",
                "package.json",
                "wrapper.node",
            ]);
        },
    );

    it.runIf(process.arch === "x64")(
        "prepares an existing complete bundled version offline without replacing the legacy cache",
        async () => {
            const latest = latestRelease(loadQqReleases()).version;
            const legacy = join(root, "qq-files", latest, "versions", latest, "resources", "app");
            await fakeGroup(legacy, HOST);
            await expect(ensureQqFiles({ dataRoot: root, update: true })).resolves.toMatchObject({
                version: latest,
                wrapperPath: join(legacy, "wrapper.node"),
                origin: "managed-cache",
            });
            expect(await readdir(root)).toEqual(["qq-files"]);
        },
    );

    it("skips a published cache that lost a runtime dependency", async () => {
        const extracted = join(root, "extract");
        const appDir =
            HOST === "linux"
                ? join(extracted, "resources", "app")
                : join(extracted, "Files", "versions", VERSION, "resources", "app");
        const cache = join(root, "qq-files");
        const dependency = HOST === "linux" ? "libtest.so" : "test.dll";
        await fakeGroup(appDir, HOST);
        await writeFile(join(appDir, dependency), "fixture");
        const prepare = HOST === "linux" ? extractLinuxWrapperFiles : extractWrapperFiles;
        const published = await prepare(extracted, VERSION, cache);
        const older = "9.9.9-99";
        const legacy = join(cache, older, "versions", older, "resources", "app");
        await fakeGroup(legacy, HOST);
        await expect(ensureQqFiles({ dataRoot: root })).resolves.toMatchObject({
            version: VERSION,
        });
        await rm(join(dirname(published.wrapperPath), dependency));
        await expect(ensureQqFiles({ dataRoot: root })).resolves.toMatchObject({
            version: older,
            wrapperPath: join(legacy, "wrapper.node"),
        });
    });
});
