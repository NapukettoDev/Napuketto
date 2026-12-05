import { type ExecFileSyncOptions, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const LOADER_DIR = "packages/loader";
const NATIVE_DIR = `${LOADER_DIR}/native`;
const STUBS = ["prebuilt/win32-x64/QQNT.dll", "prebuilt/linux-x64/libnapuketto_stub.so"];
const NATIVE_FILES = new Set([
    ...STUBS.map((stub) => `package/native/${stub}`),
    "package/native/prebuilt/win32-x64/NOTICE.md",
]);
const DEP_FIELDS = [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
] as const;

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
    const pkg = JSON.parse(raw) as Record<string, unknown>;
    const version = typeof pkg["version"] === "string" ? pkg["version"] : "0.0.0";
    const catalog = parseCatalog(readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"));
    let changed = false;
    for (const field of DEP_FIELDS) {
        const deps = pkg[field];
        if (typeof deps !== "object" || deps === null) {
            continue;
        }
        const table = deps as Record<string, unknown>;
        for (const [dep, range] of Object.entries(table)) {
            if (range === "catalog:") {
                const spec = catalog.get(dep);
                if (spec === undefined) {
                    throw new Error(`loader dependency ${dep} uses catalog: without catalog entry`);
                }
                table[dep] = spec;
                changed = true;
            } else if (
                typeof range === "string" &&
                (range.startsWith("workspace:") || range.startsWith("catalog:"))
            ) {
                throw new Error(`loader dependency ${dep} has unsupported protocol ${range}`);
            }
        }
    }
    return {
        version,
        text: changed ? `${JSON.stringify(pkg, null, 4)}\n` : raw,
    };
}

function archiveEntry(archive: string, listing: readonly string[], file: string): Buffer {
    if (!listing.includes(file)) {
        throw new Error(`loader tarball is missing ${file}`);
    }
    return execFileSync("tar", ["-xOf", archive, file]);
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
    if (listing.some((file) => file.startsWith("package/native/") && !NATIVE_FILES.has(file))) {
        throw new Error("loader tarball contains unexpected files under native/");
    }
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
    for (const file of [
        "dist/index.mjs",
        "dist/index.d.mts",
        "dist/host/self-host.cjs",
        "releases.json",
    ]) {
        const entry = archiveEntry(archive, listing, `package/${file}`);
        if (entry.length === 0) {
            throw new Error(`loader tarball entry is empty: ${file}`);
        }
    }
}

function runPack(dir: string, destination: string): void {
    const options: ExecFileSyncOptions = {
        cwd: dir,
        env: { ...process.env, npm_config_pack_destination: destination },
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

export async function packLoader(root: string, destination: string): Promise<void> {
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
                return path !== "node_modules" && path !== ".git";
            },
        });
        writeFileSync(join(stage, "package.json"), text);
        runPack(stage, tmp);
        const archive = join(tmp, `napuketto-loader-${version}.tgz`);
        checkLoaderArchive(root, archive);
        renameSync(archive, join(destination, "loader.tgz"));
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
