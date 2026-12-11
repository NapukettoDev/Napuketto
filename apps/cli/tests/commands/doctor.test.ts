import { once } from "node:events";
import { chmod, mkdir, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import process from "node:process";
import { latestRelease, loadQqReleases } from "@napuketto/loader";
import { expect } from "vitest";
import { cliTest, ttyArgs } from "./support.js";

const FIRST_ACCOUNT = "10001";
const SECOND_ACCOUNT = "10002";
const CONFIG = `[[accounts]]\nqq = "${FIRST_ACCOUNT}"\n`;
const FIXTURE_VERSION = "9.9.8-12";
const WINDOWS_UNOBSERVED_PATH = process.platform === "win32" ? 1 : 0;

function nativeHeader(): Buffer {
    const header = Buffer.alloc(70);
    if (process.platform === "win32") {
        header.writeUInt16LE(0x5a4d);
        header.writeUInt32LE(64, 0x3c);
        header.writeUInt32LE(0x4550, 64);
        header.writeUInt16LE(process.arch === "arm64" ? 0xaa64 : 0x8664, 68);
    } else {
        header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
        header.writeUInt16LE(process.arch === "arm64" ? 0xb7 : 0x3e, 18);
    }
    return header;
}

async function localArtifacts(root: string): Promise<NodeJS.ProcessEnv> {
    const stub = join(root, "stub");
    const qq = join(root, "qq");
    const app = join(qq, "versions", FIXTURE_VERSION, "resources", "app");
    await mkdir(stub);
    await mkdir(app, { recursive: true });
    await writeFile(join(stub, "QQNT.dll"), "fixture");
    const linuxStub = join(stub, "libnapuketto_stub.so");
    await writeFile(linuxStub, "fixture");
    await writeFile(join(app, "wrapper.node"), nativeHeader());
    await writeFile(join(app, "major.node"), nativeHeader());
    return { NAPUKETTO_STUB_DIR: stub, NAPUKETTO_LINUX_STUB: linuxStub, NAPUKETTO_QQ_FILES: qq };
}

cliTest(
    "doctor reports real port conflicts and missing tokens in a single JSON report",
    async ({ cli }) => {
        const server = createServer();
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        if (address === null || typeof address === "string") {
            throw new Error("Test listener has no TCP port");
        }
        try {
            const env = await localArtifacts(cli.root);
            await mkdir(cli.dataDir);
            await writeFile(
                cli.configPath,
                `${CONFIG}
[accounts.onebot11]
token = "test-inherited-token"
[[accounts.onebot11.httpServers]]
enabled = true
port = ${address.port}
[[accounts.onebot11.wsServers]]
enabled = true
host = "0.0.0.0"
port = 0

[[accounts]]
qq = "${SECOND_ACCOUNT}"
[accounts.satori]
[[accounts.satori.wsServers]]
enabled = true
host = "0.0.0.0"
port = 0
[accounts.milky]
enabled = true
port = ${address.port}

[[accounts]]
qq = "10003"
enabled = false
[accounts.milky]
enabled = true
port = ${address.port}
`,
                { mode: 0o600 },
            );
            const result = await cli.run(["doctor", "--json"], env, ttyArgs);
            expect(result.code, result.stderr).toBe(1);
            expect(result.stderr).toBe("");
            expect(result.stdout).not.toContain("test-inherited-token");
            expect(result.stdout).not.toContain("10003");
            const report: unknown = JSON.parse(result.stdout);
            expect(report).toMatchObject({
                status: "fail",
                summary: { fail: 5, warn: WINDOWS_UNOBSERVED_PATH },
                checks: expect.arrayContaining([
                    expect.objectContaining({ id: "node-version", status: "pass" }),
                    expect.objectContaining({ id: "config", status: "fail" }),
                    expect.objectContaining({
                        id: "port-overlap",
                        status: "fail",
                        fix: expect.any(String),
                    }),
                    expect.objectContaining({
                        id: "port-bind",
                        status: "fail",
                        message: expect.stringContaining("EADDRINUSE"),
                    }),
                    expect.objectContaining({
                        id: "port-bind",
                        status: "pass",
                        message: expect.stringContaining("TCP 0"),
                    }),
                    expect.objectContaining({
                        id: "listener-token",
                        status: "fail",
                        message: expect.stringContaining(SECOND_ACCOUNT),
                    }),
                    expect.objectContaining({ id: "data-dir", status: "pass" }),
                    expect.objectContaining({ id: "stub", status: "pass" }),
                    expect.objectContaining({ id: "qq-native", status: "pass" }),
                ]),
            });
        } finally {
            await new Promise<void>((resolve, reject) =>
                server.close((err) => (err ? reject(err) : resolve())),
            );
        }
    },
);

cliTest.runIf(process.platform !== "win32")(
    "doctor warns about POSIX file permissions without chmod",
    async ({ cli }) => {
        const env = await localArtifacts(cli.root);
        await mkdir(cli.dataDir);
        await writeFile(cli.configPath, CONFIG);
        await chmod(cli.configPath, 0o644);
        const result = await cli.run(["doctor"], env);
        expect(result.code, result.stderr).toBe(0);
        const report: unknown = JSON.parse(result.stdout);
        expect(report).toMatchObject({
            status: "warn",
            summary: { warn: 1, fail: 0 },
            checks: expect.arrayContaining([
                expect.objectContaining({
                    id: "config-permissions",
                    status: "warn",
                    fix: expect.stringContaining("chmod 600"),
                }),
            ]),
        });
        expect((await stat(cli.configPath)).mode & 0o777).toBe(0o644);
    },
);

cliTest(
    "doctor reports stale state without removing it and prefers the inline config",
    async ({ cli }) => {
        const env = await localArtifacts(cli.root);
        const accountDir = join(cli.dataDir, FIRST_ACCOUNT);
        const lockPath = join(accountDir, "instance.lock");
        const oldSentinel = join(cli.dataDir, `napuketto.stop.${FIRST_ACCOUNT}`);
        const newSentinel = join(cli.dataDir, "napuketto.stop");
        const expired = new Date(Date.now() - 60_000);
        await mkdir(accountDir, { recursive: true });
        await writeFile(
            lockPath,
            JSON.stringify({ pid: 2_147_483_647, startedAt: expired.getTime() }),
        );
        await writeFile(oldSentinel, FIRST_ACCOUNT);
        await utimes(oldSentinel, expired, expired);
        await writeFile(newSentinel, "all");
        await writeFile(cli.configPath, "invalid on purpose");
        const inline = {
            ...env,
            NAPUKETTO_CONFIG_JSON: JSON.stringify({ accounts: [{ qq: FIRST_ACCOUNT }] }),
        };
        const result = await cli.run(["doctor"], inline);
        expect(result.code, result.stderr).toBe(0);
        const report: unknown = JSON.parse(result.stdout);
        expect(report).toMatchObject({
            status: "warn",
            summary: { warn: 2 + WINDOWS_UNOBSERVED_PATH, fail: 0 },
            checks: expect.arrayContaining([
                expect.objectContaining({
                    id: "config",
                    status: "pass",
                    message: expect.stringContaining("NAPUKETTO_CONFIG_JSON"),
                }),
                expect.objectContaining({
                    id: "instance-lock",
                    status: "warn",
                    message: expect.stringContaining(lockPath),
                }),
                expect.objectContaining({
                    id: "stop-sentinel",
                    status: "warn",
                    message: expect.stringContaining(oldSentinel),
                }),
            ]),
        });
        expect(await readFile(lockPath, "utf8")).toContain("2147483647");
        expect(await readFile(oldSentinel, "utf8")).toBe(FIRST_ACCOUNT);
        expect(await readFile(newSentinel, "utf8")).toBe("all");

        const tty = await cli.run(["doctor"], inline, ttyArgs);
        expect(tty.code, tty.stderr).toBe(0);
        expect(tty.stdout).toContain("数据目录与残留状态");
        expect(tty.stdout).toContain(`${2 + WINDOWS_UNOBSERVED_PATH} warn / 0 fail`);
    },
);

cliTest(
    "doctor reports selected QQ, previous ready version and native paths offline",
    async ({ cli }) => {
        const env = await localArtifacts(cli.root);
        const cfgDir = join(cli.dataDir, FIRST_ACCOUNT);
        const defaultDir = join(cli.dataDir, "default");
        const globalPath = join(cli.dataDir, "nt_qq", "global");
        const downloadPath = join(globalPath, "FileRecv");
        await mkdir(cfgDir, { recursive: true });
        await mkdir(defaultDir);
        for (const dir of [cfgDir, defaultDir]) {
            await writeFile(
                join(dir, "instance.lock"),
                JSON.stringify({
                    pid: process.pid,
                    startedAt: Date.now(),
                }),
            );
        }
        await writeFile(cli.configPath, CONFIG, { mode: 0o600 });
        await writeFile(
            join(cfgDir, "qq-ready.json"),
            JSON.stringify({
                readyAt: Date.now(),
                version: "9.9.10-1",
                platform: process.platform,
                arch: process.arch,
                globalPath,
                downloadPath,
            }),
        );
        const result = await cli.run(["doctor", "--json"], env);
        expect(result.code, result.stderr).toBe(0);
        const report: unknown = JSON.parse(result.stdout);
        expect(report).toMatchObject({
            status: "warn",
            checks: expect.arrayContaining([
                expect.objectContaining({
                    id: "qq-native",
                    message: expect.stringContaining(`QQ ${FIXTURE_VERSION}`),
                }),
                expect.objectContaining({
                    id: "qq-known-version",
                    message: expect.stringContaining(`${process.platform}/${process.arch}`),
                }),
                expect.objectContaining({
                    id: "qq-last-ready",
                    status: "warn",
                    message: expect.stringContaining("9.9.10-1"),
                }),
                expect.objectContaining({
                    id: "qq-data-paths",
                    message: expect.stringContaining(downloadPath),
                }),
                expect.objectContaining({
                    id: "qq-lock-scope",
                    message: expect.stringContaining("instance.lock"),
                }),
                expect.objectContaining({
                    id: "qq-data-contention",
                    status: "warn",
                }),
            ]),
        });
    },
);

cliTest.runIf(process.arch === "x64")(
    "qq update reuses a complete cached bundled release without loading config",
    async ({ cli }) => {
        const version = latestRelease(loadQqReleases()).version;
        const app = join(cli.dataDir, "qq-files", version, "versions", version, "resources", "app");
        await mkdir(app, { recursive: true });
        await writeFile(join(app, "wrapper.node"), nativeHeader());
        await writeFile(join(app, "major.node"), nativeHeader());
        const result = await cli.run(["qq", "update"]);
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout).toContain(`已准备 QQ ${version}`);
        expect(await readdir(cli.dataDir)).toEqual(["qq-files"]);
    },
);

cliTest(
    "doctor reports a missing config and local QQ without creating anything",
    async ({ cli }) => {
        const missing = join(cli.root, "missing");
        const result = await cli.run(["doctor"], {
            NAPUKETTO_QQ_FILES: missing,
            NAPUKETTO_STUB_DIR: missing,
            NAPUKETTO_LINUX_STUB: join(missing, "stub.so"),
        });
        expect(result.code, result.stderr).toBe(1);
        const report: unknown = JSON.parse(result.stdout);
        expect(report).toMatchObject({
            status: "fail",
            checks: expect.arrayContaining([
                expect.objectContaining({
                    id: "config",
                    status: "fail",
                    fix: expect.stringContaining("config init"),
                }),
                expect.objectContaining({ id: "data-dir", status: "warn" }),
                expect.objectContaining({ id: "stub", status: "fail" }),
                expect.objectContaining({ id: "qq-native", status: "warn" }),
            ]),
        });
        expect(await readdir(cli.root)).toEqual([]);
    },
);

cliTest(
    "doctor checks the Node version and sandbox paths without opening the configured log",
    async ({ cli }) => {
        const env = await localArtifacts(cli.root);
        const sandbox = join(cli.root, "sandbox");
        const escapedLog = join(cli.root, "escaped.log");
        const overrideVersion =
            "Object.defineProperty(process.versions, 'node', { value: '24.10.0' });";
        await mkdir(sandbox);
        const result = await cli.run(
            ["doctor", "--data-dir", sandbox],
            {
                ...env,
                NAPUKETTO_SANDBOX_ROOT: sandbox,
                NAPUKETTO_CONFIG_JSON: JSON.stringify({
                    accounts: [{ qq: FIRST_ACCOUNT }],
                    log: { file: { path: escapedLog } },
                }),
            },
            ["--import", `data:text/javascript,${encodeURIComponent(overrideVersion)}`],
        );
        expect(result.code, result.stderr).toBe(1);
        const report: unknown = JSON.parse(result.stdout);
        expect(report).toMatchObject({
            status: "fail",
            checks: expect.arrayContaining([
                expect.objectContaining({
                    id: "node-version",
                    status: "fail",
                    message: expect.stringContaining("24.10.0"),
                }),
                expect.objectContaining({
                    id: "config",
                    status: "fail",
                    message: expect.stringContaining("沙箱"),
                }),
                expect.objectContaining({ id: "data-dir", status: "pass" }),
            ]),
        });
        await expect(stat(escapedLog)).rejects.toMatchObject({ code: "ENOENT" });
    },
);
