import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { milkyConfigSchema, ob11ConfigSchema, satoriConfigSchema } from "@napuketto/adapter";
import * as kernel from "@napuketto/kernel";
import { afterEach, expect, vi } from "vitest";
import { cmdConfigValidate } from "../apps/cli/src/commands/config/commands.js";
import { loadCliConfigWithSource } from "../apps/cli/src/config/store.js";
import { cliTest } from "../apps/cli/tests/commands/support.js";
import { isKernelModule } from "../packages/loader/src/host/runtime/module-guards.js";

const qq = "76543210";
const cliArgs = ["config", "validate"];
const diskConfig = `[[accounts]]
qq = "${qq}"
[accounts.onebot11]
token = "disk-token"
[accounts.satori]
token = "disk-only-token"
`;

const schemas = {
    onebot11: ob11ConfigSchema,
    milky: milkyConfigSchema,
    satori: satoriConfigSchema,
};
const loaderKernel: unknown = kernel;
assert.ok(isKernelModule(loaderKernel));

async function loadLoaderConfig() {
    // Loader captures its environment at module evaluation, once per host process.
    vi.resetModules();
    return import("../packages/loader/src/host/runtime/load-config.js");
}

afterEach(() => {
    vi.unstubAllEnvs();
});

cliTest(
    "CLI and loader select inline config over root TOML without merging or rewriting it",
    async ({ cli }) => {
        await writeFile(cli.configPath, diskConfig);
        vi.stubEnv("NAPUKETTO_CFG_DIR", cli.root);
        vi.stubEnv("NAPUKETTO_CONFIG", cli.configPath);
        vi.stubEnv("NAPUKETTO_SANDBOX_ROOT", cli.root);
        vi.stubEnv("NAPUKETTO_CONFIG_JSON", undefined);

        const disk = (await loadLoaderConfig()).loadProtocolSections(loaderKernel, qq);
        expect(disk.cfgFile).toBe(cli.configPath);
        expect(disk.sections.onebot11).toEqual({ token: "disk-token" });
        expect(disk.sections.satori).toEqual({ token: "disk-only-token" });
        const diskCli = await cli.run(cliArgs);
        expect(diskCli.code, diskCli.stderr).toBe(0);
        expect(diskCli.stdout).toContain(`来源: file ${cli.configPath}`);
        const { mtimeMs } = await stat(cli.configPath);

        const inlineAccount = {
            qq,
            onebot11: { token: "inline-token" },
            milky: { host: "127.0.0.1", port: 0, token: "inline-milky-token" },
        };
        const inline = JSON.stringify({ dataDir: cli.dataDir, accounts: [inlineAccount] });
        vi.stubEnv("NAPUKETTO_CONFIG_JSON", inline);
        const loader = await loadLoaderConfig();
        const { cfgFile, sections } = loader.loadProtocolSections(loaderKernel, qq);
        expect(cfgFile).toBe("<inline>");
        expect(sections).toEqual({
            onebot11: inlineAccount.onebot11,
            milky: inlineAccount.milky,
            satori: {},
            kurobridge: {},
        });
        expect(
            loader.parseProtocolSeed("onebot11", schemas.onebot11, sections.onebot11),
        ).toMatchObject(inlineAccount.onebot11);
        expect(loader.parseProtocolSeed("milky", schemas.milky, sections.milky)).toMatchObject(
            inlineAccount.milky,
        );
        const loaded = await loadCliConfigWithSource({ dataDir: cli.dataDir });
        expect(loaded.source).toBe("inline");
        expect(loaded.path).toBeUndefined();
        expect(loaded.config.accounts).toEqual([inlineAccount]);
        const result = await cli.run(cliArgs, { NAPUKETTO_CONFIG_JSON: inline });
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout).toContain("来源: inline");
        expect(await readFile(cli.configPath)).toEqual(Buffer.from(diskConfig));
        expect((await stat(cli.configPath)).mtimeMs).toBe(mtimeMs);
    },
);

const invalidProtocols = [
    {
        protocol: "onebot11",
        section: { httpServers: [{ port: "invalid" }] },
        path: ["httpServers", 0, "port"],
    },
    { protocol: "milky", section: { port: 65_536 }, path: ["port"] },
    {
        protocol: "satori",
        section: { wsServers: [{ port: 5501.5 }] },
        path: ["wsServers", 0, "port"],
    },
] as const;

cliTest.for(invalidProtocols)(
    "$protocol invalid config preserves ConfigError, the field path, and exit 78",
    async ({ protocol, section, path }, { cli }) => {
        const inline = JSON.stringify({
            dataDir: cli.dataDir,
            accounts: [{ qq, [protocol]: section }],
        });
        vi.stubEnv("NAPUKETTO_CFG_DIR", cli.root);
        vi.stubEnv("NAPUKETTO_CONFIG", cli.configPath);
        vi.stubEnv("NAPUKETTO_SANDBOX_ROOT", cli.root);
        vi.stubEnv("NAPUKETTO_CONFIG_JSON", inline);
        const loader = await loadLoaderConfig();
        const { bootstrapExitCode, ConfigError, convergeBootstrapFailure } = await import(
            "../packages/loader/src/host/runtime/errors.js"
        );
        const messagePath = `"path":${JSON.stringify(path)}`;
        const expectPath = (error: Error) => {
            expect(error.name).toBe("ConfigError");
            expect(error.message).toContain(protocol);
            expect(error.message.replace(/\s+/g, "")).toContain(messagePath);
            expect(error.cause).toMatchObject({ issues: [expect.objectContaining({ path })] });
        };

        const cliError: unknown = await cmdConfigValidate({ dataDir: cli.dataDir }).catch(
            (error: unknown) => error,
        );
        assert.ok(cliError instanceof kernel.ConfigError);
        expectPath(cliError);
        expect(bootstrapExitCode(cliError)).toBe(78);

        const { sections } = loader.loadProtocolSections(loaderKernel, qq);
        const loaderError: unknown = await Promise.resolve()
            .then(() => loader.parseProtocolSeed(protocol, schemas[protocol], sections[protocol]))
            .catch((error: unknown) => error);
        assert.ok(loaderError instanceof ConfigError);
        expectPath(loaderError);
        expect(bootstrapExitCode(loaderError)).toBe(78);
        await expect(
            Promise.resolve().then(() =>
                convergeBootstrapFailure(loaderError, "protocol assembly"),
            ),
        ).rejects.toBe(loaderError);

        const result = await cli.run(cliArgs, { NAPUKETTO_CONFIG_JSON: inline });
        const output = result.stdout + result.stderr;
        expect(result.code, output).toBe(78);
        expect(output).toContain(protocol);
        expect(output.replaceAll('\\"', '"').replace(/\s+/g, "")).toContain(messagePath);
    },
);
