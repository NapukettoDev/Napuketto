import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const bin = fileURLToPath(new URL("../dist/index.mjs", import.meta.url));
const bootstrap = `
    import { createRequire, syncBuiltinESMExports } from 'node:module';
    import process from 'node:process';
    globalThis.fetch = async () => new Response(JSON.stringify({version: '9.9.9'}));
    if (process.env.NAPUKETTO_TEST_TTY === 'true') {
        Object.defineProperty(process.stdin, 'isTTY', {value: true});
        Object.defineProperty(process.stdout, 'isTTY', {value: true});
    }
    const require = createRequire(process.execPath);
    require('node:child_process').spawn = () => { process.exit(97); };
    syncBuiltinESMExports();
`;

let cwd: string;

beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "napuketto-create-cli-"));
});

afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
});

function runCli(args: string[], env: NodeJS.ProcessEnv = {}): SpawnSyncReturns<string> {
    return spawnSync(
        process.execPath,
        [
            "--import",
            `data:text/javascript,${encodeURIComponent(bootstrap)}`,
            bin,
            "--no-install",
            ...args,
        ],
        {
            cwd,
            encoding: "utf8",
            env: { ...process.env, CI: "false", npm_config_user_agent: "npm/11.0.0", ...env },
            timeout: 5_000,
        },
    );
}

describe("create-napuketto 发布入口", () => {
    it.each([
        ["非 TTY", [], {}],
        ["CI=true", [], { CI: "true", NAPUKETTO_TEST_TTY: "true" }],
        ["-y", ["-y"], { NAPUKETTO_TEST_TTY: "true" }],
        ["--no-interactive", ["--no-interactive"], { NAPUKETTO_TEST_TTY: "true" }],
    ])("%s 自动生成默认模板，跳过安装与编辑器", (_label, args, env) => {
        const result = runCli(args, env);
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(0);
        expect(result.stdout).toContain("QQ 号待填写");
        expect(result.stdout).toContain("自动下载并缓存");
        expect(result.stdout).not.toMatch(/部署文件夹名|配置方式|用系统编辑器|正在安装依赖/);
        const toml = readFileSync(join(cwd, "Napuketto", "napuketto.toml"), "utf8");
        expect(toml).toContain('qq = "123456"');
        expect(toml).toContain("# [accounts.kurobridge]");
    });

    it("非空目录需要 -f，-y 单独使用保留现有文件", () => {
        const dir = join(cwd, "bot");
        mkdirSync(dir);
        const existing = join(dir, "existing.txt");
        writeFileSync(existing, "保留内容");
        const blocked = runCli(["bot", "-y"]);
        expect(blocked.status).toBe(1);
        expect(blocked.stdout + blocked.stderr).toContain("使用 -f 确认清空");
        expect(readFileSync(existing, "utf8")).toBe("保留内容");
        expect(runCli(["bot", "-y", "-f", "--preset", "docker"]).status).toBe(0);
        expect(existsSync(existing)).toBe(false);
        expect(readFileSync(join(dir, "napuketto.toml"), "utf8")).toContain(
            "REPLACE_WITH_RANDOM_TOKEN",
        );
    });

    it("无交互 custom 为非回环监听生成 Token 并只打印末四位", () => {
        const result = runCli([
            "bot",
            "--preset",
            "custom",
            "--qq",
            "10001",
            "--protocol",
            "milky,kurobridge",
            "--host",
            "0.0.0.0",
        ]);
        expect(result.status).toBe(0);
        const toml = readFileSync(join(cwd, "bot", "napuketto.toml"), "utf8");
        const token = /^token = "([A-Za-z0-9_-]{32})"/m.exec(toml)?.[1] ?? "";
        expect(token).toHaveLength(32);
        expect(toml).toContain('host = "0.0.0.0"');
        expect(toml).toContain('[accounts.kurobridge]\nurl = "ws://127.0.0.1:25580"');
        expect(toml.match(/^token = /gm)).toHaveLength(1);
        expect(result.stdout).toContain(`Token ***${token.slice(-4)}`);
        expect(result.stdout + result.stderr).not.toContain(token);
        expect(result.stdout).toContain("QQ ***0001");
        expect(result.stdout).not.toContain("10001");
    });

    it("无交互 custom 默认绑定本机，资料不全时不生成文件", () => {
        expect(runCli(["incomplete", "--preset", "custom", "--qq", "10001"]).status).toBe(1);
        expect(existsSync(join(cwd, "incomplete"))).toBe(false);
        expect(runCli(["local", "--qq", "10001", "--protocol", "satori"]).status).toBe(0);
        const toml = readFileSync(join(cwd, "local", "napuketto.toml"), "utf8");
        expect(toml).toContain('host = "127.0.0.1"');
        expect(toml).not.toMatch(/^token = /m);
    });
});
