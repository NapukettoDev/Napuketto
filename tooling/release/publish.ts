import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { archiveDigest, type LoaderArchive, packLoader } from "./pack-loader.ts";

type PublishCommand = (cwd: string, executable: "npm" | "pnpm", args: string[]) => void;

const runCommand: PublishCommand = (cwd, executable, args) => {
    const options = { cwd, stdio: "inherit" } as const;
    if (process.platform === "win32") {
        // Windows 的 npm、pnpm 入口可能是 .cmd。命令只含固定参数，目录由 cwd 传入。
        execFileSync(
            process.env["ComSpec"] ?? "cmd.exe",
            ["/d", "/s", "/c", [executable, ...args].join(" ")],
            options,
        );
    } else {
        execFileSync(executable, args, options);
    }
};

async function loaderPublished(version: string): Promise<boolean> {
    const response = await fetch(`https://registry.npmjs.org/@napuketto%2Floader/${version}`, {
        signal: AbortSignal.timeout(30_000),
    });
    await response.body?.cancel();
    if (response.status === 404) return false;
    if (!response.ok) throw new Error(`npm registry check failed: HTTP ${response.status}`);
    return true;
}

export async function publishPackages(
    root: string,
    loader: LoaderArchive,
    dryRun: boolean,
    run: PublishCommand = runCommand,
): Promise<void> {
    const flags = ["--access", "public"];
    if (dryRun) flags.push("--dry-run");
    if (dryRun || !(await loaderPublished(loader.version))) {
        if (basename(loader.path) !== "loader.tgz") throw new Error("unexpected archive path");
        if (archiveDigest(loader.path) !== loader.sha256) {
            throw new Error("loader.tgz SHA-256 mismatch");
        }
        const npmFlags = ["publish", "./loader.tgz", "--ignore-scripts", ...flags];
        if (!dryRun && process.env["GITHUB_ACTIONS"] === "true") npmFlags.push("--provenance");
        run(dirname(loader.path), "npm", npmFlags);
    } else {
        console.log(`@napuketto/loader@${loader.version} already published`);
    }
    run(root, "pnpm", [
        "-r",
        "--filter=!@napuketto/loader",
        "publish",
        "--no-git-checks",
        ...flags,
    ]);
}

const script = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === script) {
    const args = process.argv.slice(2);
    if (args.some((arg) => arg !== "--dry-run")) throw new Error("expected [--dry-run]");
    const root = resolve(dirname(script), "../..");
    const out = mkdtempSync(join(tmpdir(), "napuketto-publish-"));
    try {
        const dryRun = args.includes("--dry-run") || process.env["npm_config_dry_run"] === "true";
        await publishPackages(root, await packLoader(root, out), dryRun);
    } finally {
        rmSync(out, { recursive: true, force: true });
    }
}
