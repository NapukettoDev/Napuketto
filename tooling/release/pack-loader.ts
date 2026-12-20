import { type ExecFileSyncOptions, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const LOADER_DIR = "packages/loader";
const NATIVE_DIR = `${LOADER_DIR}/native`;
const STUBS = [
    "prebuilt/win32-x64/QQNT.dll",
    "prebuilt/linux-x64/libnapuketto_stub.so",
    "prebuilt/linux-arm64/libnapuketto_stub.so",
];
const NATIVE_FILES = new Set([
    ...STUBS.map((stub) => `package/native/${stub}`),
    "package/native/prebuilt/win32-x64/NOTICE.md",
]);
const REQUIRED_FILES = [
    "package/package.json",
    "package/dist/index.mjs",
    "package/dist/index.d.mts",
    "package/dist/host/self-host.cjs",
    "package/releases.json",
    ...["7zz", "7z.dll", "7z.exe", "manifest.json", "License.txt", "License-linux.txt"].map(
        (file) => `package/assets/7zip/${file}`,
    ),
];
const ALLOWED_FILES = new Set([...REQUIRED_FILES, ...NATIVE_FILES, "package/README.md"]);
const dependencies = z.record(z.string(), z.string()).optional();
const manifestSchema = z.looseObject({
    name: z.literal("@napuketto/loader"),
    version: z.string().regex(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/),
    dependencies,
    devDependencies: dependencies,
    peerDependencies: dependencies,
    optionalDependencies: dependencies,
});
const DEP_FIELDS = [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
] as const;

export interface LoaderArchive {
    version: string;
    path: string;
    sha256: string;
}

export function archiveDigest(path: string): string {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function parseCatalog(yaml: string): Map<string, string> {
    const specs = new Map<string, string>();
    let inCatalog = false;
    for (const rawLine of yaml.split("\n")) {
        const line = rawLine.replace(/\r$/, "");
        if (/^\S/.test(line)) {
            inCatalog = line.trim() === "catalog:";
            continue;
        }
        if (!inCatalog) {
            continue;
        }
        const commentIdx = line.indexOf(" #");
        const body = (commentIdx === -1 ? line : line.slice(0, commentIdx)).trim();
        if (body === "" || body.startsWith("#")) {
            continue;
        }
        const sepIdx = body.indexOf(":");
        if (sepIdx <= 0) {
            continue;
        }
        const unquote = (v: string): string =>
            (v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))
                ? v.slice(1, -1)
                : v;
        const key = unquote(body.slice(0, sepIdx).trim());
        const value = unquote(body.slice(sepIdx + 1).trim());
        if (key !== "" && value !== "") {
            specs.set(key, value);
        }
    }
    return specs;
}

function resolveLoaderManifest(root: string, raw: string): { version: string; text: string } {
    const pkg = manifestSchema.parse(JSON.parse(raw));
    const catalog = parseCatalog(readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"));
    let changed = false;
    for (const field of DEP_FIELDS) {
        const table = pkg[field];
        if (!table) continue;
        for (const [dep, range] of Object.entries(table)) {
            if (range === "catalog:") {
                const spec = catalog.get(dep);
                if (spec === undefined) {
                    throw new Error(`loader dependency ${dep} uses catalog: without catalog entry`);
                }
                table[dep] = spec;
                changed = true;
            } else if (range.startsWith("workspace:") || range.startsWith("catalog:")) {
                throw new Error(`loader dependency ${dep} has unsupported protocol ${range}`);
            }
        }
    }
    return {
        version: pkg.version,
        text: changed ? `${JSON.stringify(pkg, null, 4)}\n` : raw,
    };
}

function archiveEntry(archive: string, listing: readonly string[], file: string): Buffer {
    if (!listing.includes(file)) {
        throw new Error(`loader tarball is missing ${file}`);
    }
    return execFileSync("tar", ["-xOf", archive, file], { maxBuffer: 16 * 1024 * 1024 });
}

function checkLoaderArchive(root: string, archive: string): void {
    const gitlink = execFileSync("git", ["rev-parse", `HEAD:${NATIVE_DIR}`], {
        cwd: root,
        encoding: "utf8",
    }).trim();
    const native = join(root, NATIVE_DIR);
    const checkout = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: native,
        encoding: "utf8",
    }).trim();
    if (checkout !== gitlink) {
        throw new Error(`loader native checkout ${checkout} does not match gitlink ${gitlink}`);
    }

    const listing = execFileSync("tar", ["-tf", archive], { encoding: "utf8" })
        .trim()
        .split(/\r?\n/);
    const unexpected = listing.find((file) => !ALLOWED_FILES.has(file));
    if (unexpected) throw new Error(`loader tarball contains unexpected file: ${unexpected}`);
    if (new Set(listing).size !== listing.length) throw new Error("duplicate loader tarball entry");
    for (const stub of STUBS) {
        const expected = execFileSync("git", ["show", `${gitlink}:${stub}`], { cwd: native });
        const entry = archiveEntry(archive, listing, `package/native/${stub}`);
        if (expected.length === 0 || !entry.equals(expected)) {
            throw new Error(`loader tarball stub does not match ${gitlink}:${stub}`);
        }
        console.log(
            `native ${gitlink} ${stub} sha256=${createHash("sha256").update(entry).digest("hex")}`,
        );
    }
    for (const file of REQUIRED_FILES) {
        const entry = archiveEntry(archive, listing, file);
        if (entry.length === 0) {
            throw new Error(`loader tarball entry is empty: ${file}`);
        }
    }
}

function runPack(dir: string, destination: string): void {
    const options: ExecFileSyncOptions = {
        cwd: dir,
        env: {
            ...process.env,
            npm_config_pack_destination: destination,
            npm_config_dry_run: "false",
        },
        stdio: ["ignore", "ignore", "pipe"],
    };
    if (process.platform === "win32") {
        execFileSync(
            process.env["ComSpec"] ?? "cmd.exe",
            ["/d", "/s", "/c", "npm pack --ignore-scripts"],
            options,
        );
    } else {
        execFileSync("npm", ["pack", "--ignore-scripts"], options);
    }
}

export async function packLoader(root: string, destination: string): Promise<LoaderArchive> {
    const loaderDir = join(root, LOADER_DIR);
    const original = readFileSync(join(loaderDir, "package.json"), "utf8");
    const { version, text } = resolveLoaderManifest(root, original);

    const tmp = mkdtempSync(join(destination, "napuketto-loader-"));
    try {
        const stage = join(tmp, "package");
        const nativePaths = [...NATIVE_FILES];
        cpSync(loaderDir, stage, {
            recursive: true,
            filter(source) {
                const path = relative(loaderDir, source).split(sep).join("/");
                if (path === "native" || path.startsWith("native/")) {
                    const entry = `package/${path}`;
                    return nativePaths.some(
                        (file) => file === entry || file.startsWith(`${entry}/`),
                    );
                }
                return (
                    path === "" ||
                    path === "README.md" ||
                    path === "releases.json" ||
                    path === "dist" ||
                    path.startsWith("dist/") ||
                    path === "assets" ||
                    path === "assets/7zip" ||
                    path.startsWith("assets/7zip/")
                );
            },
        });
        writeFileSync(join(stage, "package.json"), text);
        runPack(stage, tmp);
        const archive = join(tmp, `napuketto-loader-${version}.tgz`);
        checkLoaderArchive(root, archive);
        const path = join(destination, "loader.tgz");
        const sha256 = archiveDigest(archive);
        renameSync(archive, path);
        console.log(`@napuketto/loader@${version} ${path} sha256=${sha256}`);
        return { version, path, sha256 };
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
}

const script = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === script) {
    const destination = process.argv[2];
    if (!destination) {
        throw new Error("usage: node tooling/release/pack-loader.ts <existing output directory>");
    }
    await packLoader(resolve(dirname(script), "../.."), resolve(destination));
}
