import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { packLoader } from "./pack-loader.ts";
import { publishPackages } from "./publish.ts";

function git(cwd: string, ...args: string[]): string {
    return execFileSync(
        "git",
        [
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.test",
            "-c",
            "commit.gpgsign=false",
            ...args,
        ],
        { cwd, encoding: "utf8" },
    ).trim();
}

it("转交与 gitlink 对应的真实 npm tarball，stub 字节变化或缺件时拒绝打包", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "napuketto-pack-"));
    t.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const loader = join(root, "packages/loader");
    const native = join(loader, "native");
    const out = join(root, "out");
    const manifest = JSON.stringify({
        name: "@napuketto/loader",
        version: "0.0.0",
        files: ["dist", "native", "assets", "releases.json"],
        dependencies: { zod: "catalog:" },
    });
    const stub = join(native, "prebuilt/win32-x64/QQNT.dll");
    const linux = join(native, "prebuilt/linux-x64/libnapuketto_stub.so");
    const linuxArm64 = join(native, "prebuilt/linux-arm64/libnapuketto_stub.so");
    const files = new Map([
        [stub, "windows stub"],
        [linux, "linux stub"],
        [linuxArm64, "linux arm64 stub"],
        [join(native, "private.cpp"), "private source fixture"],
        [join(loader, "dist/index.mjs"), "export {};"],
        [join(loader, "dist/index.d.mts"), "export {};"],
        [join(loader, "dist/host/self-host.cjs"), "module.exports = {};"],
        [join(loader, "package.json"), manifest],
        [join(loader, "releases.json"), "{}"],
        [join(root, "pnpm-workspace.yaml"), "catalog:\n  zod: ^4.0.0\n"],
    ]);
    for (const name of [
        "7zz",
        "7z.dll",
        "7z.exe",
        "manifest.json",
        "License.txt",
        "License-linux.txt",
    ]) {
        files.set(join(loader, "assets/7zip", name), "bundled tool fixture");
    }
    for (const [path, contents] of files) {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, contents);
    }
    await mkdir(out);
    git(native, "init", "-q");
    git(native, "add", ".");
    git(native, "commit", "-qm", "native fixture");
    const sha = git(native, "rev-parse", "HEAD");
    git(root, "init", "-q");
    git(root, "update-index", "--add", "--cacheinfo", `160000,${sha},packages/loader/native`);
    git(root, "commit", "-qm", "gitlink fixture");

    const artifact = await packLoader(root, out);
    const archive = join(out, "loader.tgz");
    const good = await readFile(archive);
    const options = { encoding: "utf8" as const };
    const published = execFileSync("tar", ["-xOf", archive, "package/package.json"], options);
    expect(JSON.parse(published)).toMatchObject({ dependencies: { zod: "^4.0.0" } });
    expect(execFileSync("tar", ["-tf", archive], options)).not.toContain("private.cpp");
    expect(await readFile(join(loader, "package.json"), "utf8")).toBe(manifest);

    const publishers: string[] = [];
    await publishPackages(root, artifact, true, (cwd, exe, args) => {
        publishers.push(exe);
        expect(args).toContain("--dry-run");
        if (exe === "npm") {
            expect(args[0]).toBe("publish");
            const input = resolve(cwd, args[1] ?? "");
            expect(input).toBe(archive);
            expect(createHash("sha256").update(readFileSync(input)).digest("hex")).toBe(
                artifact.sha256,
            );
        } else {
            expect(args).toContain("--filter=!@napuketto/loader");
        }
    });
    expect(publishers).toEqual(["npm", "pnpm"]);
    const registry = vi.spyOn(globalThis, "fetch");
    try {
        for (const status of [404, 200, 503]) {
            registry.mockResolvedValueOnce(new Response(null, { status }));
            const commands: string[] = [];
            const request = publishPackages(root, artifact, false, (cwd, exe, args) => {
                commands.push(exe);
                expect(args).not.toContain("--dry-run");
                if (exe === "npm") {
                    expect(resolve(cwd, args[1] ?? "")).toBe(archive);
                } else {
                    expect(args).toContain("--filter=!@napuketto/loader");
                }
            });
            if (status === 503) {
                await expect(request).rejects.toThrow("HTTP 503");
                expect(commands).toEqual([]);
            } else {
                await request;
                expect(commands).toEqual(status === 404 ? ["npm", "pnpm"] : ["pnpm"]);
            }
        }
    } finally {
        registry.mockRestore();
    }
    const otherPath = join(out, "other.tgz");
    await writeFile(otherPath, good);
    await expect(
        publishPackages(root, { ...artifact, path: otherPath }, true, () => {
            throw new Error("unexpected publish");
        }),
    ).rejects.toThrow("unexpected archive path");
    await writeFile(archive, "changed after verification");
    await expect(
        publishPackages(root, artifact, true, () => {
            throw new Error("unexpected publish");
        }),
    ).rejects.toThrow("SHA-256 mismatch");
    await writeFile(archive, good);
    const stray = join(loader, "dist/private.txt");
    await writeFile(stray, "private");
    await expect(packLoader(root, out)).rejects.toThrow(
        "unexpected file: package/dist/private.txt",
    );
    await rm(stray);

    await writeFile(stub, "changed stub");
    await expect(packLoader(root, out)).rejects.toThrow("does not match");
    await writeFile(stub, "windows stub");
    await rm(linux);
    await expect(packLoader(root, out)).rejects.toThrow("libnapuketto_stub.so");
    expect(await readFile(archive)).toEqual(good);
}, 30_000);
