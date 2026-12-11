import { spawn } from "node:child_process";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import process from "node:process";
import { stripVTControlCharacters } from "node:util";
import { parseToml } from "@napuketto/kernel";
import { expect } from "vitest";
import { cliEntry, cliTest, inheritedEnv, ttyArgs } from "./support.js";

const wizardTty = [
    ...ttyArgs,
    "--import",
    new URL("./wizard-tty-boundary.ts", import.meta.url).href,
];
const ENTER = "\r";
const DOWN = "\u001b[B";
const CTRL_C = "\u0003";

interface WizardTarget {
    root: string;
    dataDir: string;
    configPath: string;
}

type WizardStep = readonly [prompt: string, keys: string];

interface WizardResult {
    code: number | null;
    stdout: string;
    stderr: string;
}

function runWizard(
    cli: WizardTarget,
    steps: readonly WizardStep[],
    args = ["config", "edit"],
): Promise<WizardResult> {
    return new Promise((resolve, reject) => {
        const child = spawn(
            process.execPath,
            [...wizardTty, cliEntry, "-d", cli.dataDir, ...args],
            {
                cwd: cli.root,
                env: { ...inheritedEnv, CI: "false", NAPUKETTO_CONFIG: cli.configPath },
                windowsHide: true,
                timeout: 4_000,
            },
        );
        let stdout = "";
        let stderr = "";
        let fresh = "";
        let index = 0;
        child.on("error", reject);
        child.stdin.on("error", reject);
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
            stdout += chunk;
            fresh += chunk;
            const step = steps[index];
            if (step !== undefined && fresh.includes(step[0])) {
                index += 1;
                fresh = "";
                if (index === steps.length) {
                    child.stdin.end(step[1]);
                } else {
                    child.stdin.write(step[1]);
                }
            }
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
            stderr += chunk;
        });
        child.on("close", (code) => {
            const next = steps[index];
            if (next !== undefined) {
                reject(new Error(`向导未到达提示 ${next[0]}（${code}）\n${stdout}\n${stderr}`));
                return;
            }
            resolve({ code, stdout, stderr });
        });
    });
}

cliTest("config token 只输出一个随机 Base64URL 密钥和换行", async ({ cli }) => {
    const first = await cli.run(["config", "token"], { NAPUKETTO_CONFIG_JSON: "{" });
    const second = await cli.run(["config", "token"], { CI: "true" }, wizardTty);
    for (const result of [first, second]) {
        expect(result.code).toBe(0);
        expect(result.stderr).toBe("");
        expect(result.stdout).toMatch(/^[A-Za-z0-9_-]{32}\n$/);
        expect(Buffer.from(result.stdout.trim(), "base64url")).toHaveLength(24);
    }
    expect(first.stdout).not.toBe(second.stdout);
    expect(await readdir(cli.root)).toEqual([]);
});

cliTest("非 TTY、CI=true 和 --no-interactive 维持帮助与显式 edit 的退出契约", async ({ cli }) => {
    const help = await cli.run(["config", "--help"]);
    expect(help.code).toBe(0);
    for (const scenario of [
        { prefix: [], env: { CI: "false" }, nodeArgs: ttyArgs },
        { prefix: [], env: { CI: "true" }, nodeArgs: wizardTty },
        { prefix: ["--no-interactive"], env: { CI: "false" }, nodeArgs: wizardTty },
    ]) {
        const fallback = await cli.run(
            ["config", ...scenario.prefix],
            scenario.env,
            scenario.nodeArgs,
        );
        expect(fallback).toEqual(help);
        const explicit = await cli.run(
            ["config", "edit", ...scenario.prefix],
            scenario.env,
            scenario.nodeArgs,
        );
        expect(explicit.code).toBe(1);
        expect(explicit.stdout).toBe("");
        expect(explicit.stderr).toContain("config apply <file>");
    }
    expect(await readdir(cli.root)).toEqual([]);
});

cliTest("内联配置生效时立即退出，保留文件且不泄露内联内容", async ({ cli }) => {
    const original = '[[accounts]]\nqq = "20002"\n';
    await writeFile(cli.configPath, original);
    const env = { CI: "false", NAPUKETTO_CONFIG_JSON: "{inline-secret-fixture" };
    for (const args of [["config"], ["config", "edit"]]) {
        const result = await cli.run(args, env, wizardTty);
        expect(result.code).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("只读内联配置，无法写盘");
        expect(result.stderr).not.toContain("inline-secret-fixture");
    }
    const piped = await cli.run(["config", "edit"], env);
    expect(piped.code).toBe(1);
    expect(piped.stdout).toBe("");
    expect(piped.stderr).toContain("只读内联配置，无法写盘");
    expect(piped.stderr).toContain("config apply <file>");
    expect(await readFile(cli.configPath, "utf8")).toBe(original);
});

cliTest("首次向导与 init 模板均可进入，取消不会创建或改写配置", async ({ cli }) => {
    const steps = [
        ["配置管理", ENTER],
        ["请输入 QQ 号", CTRL_C],
    ] as const;
    const missing = await runWizard(cli, steps, ["config"]);
    expect(missing.code).toBe(0);
    expect(missing.stdout).toContain("已取消，配置未保存");
    expect(await readdir(cli.root)).toEqual([]);

    const init = await cli.run(["config", "init"], { NAPUKETTO_LOG_LEVEL: "warn" });
    expect(init.code).toBe(0);
    const template = await readFile(cli.configPath, "utf8");
    const cancelled = await runWizard(cli, steps);
    expect(cancelled.code).toBe(0);
    expect(await readFile(cli.configPath, "utf8")).toBe(template);
});

cliTest("新增账号拒绝已存在的 QQ 号和模板占位号", async ({ cli }) => {
    await writeFile(cli.configPath, '[[accounts]]\nqq = "20002"\n');
    for (const [qq, error] of [
        ["20002", "该 QQ 号已存在"],
        ["123456", "不能使用模板占位值"],
    ] as const) {
        const result = await runWizard(cli, [
            ["配置管理", ENTER],
            ["请输入 QQ 号", `${qq}${ENTER}`],
            [error, CTRL_C],
        ]);
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout).not.toContain("启用哪些协议");
    }
});

cliTest("新增账号避开端口冲突并以脱敏预览保存", async ({ cli }) => {
    await writeFile(
        cli.configPath,
        [
            "[[accounts]]",
            'qq = "20002"',
            "[accounts.milky]",
            "enabled = true",
            "port = 3000",
            'token = "existing-token-fixture"',
            'secret = "existing-secret-fixture"',
            "",
        ].join("\n"),
    );
    const result = await runWizard(cli, [
        ["配置管理", ENTER],
        ["请输入 QQ 号", `20003${ENTER}`],
        ["启用哪些协议", ENTER],
        ["HTTP #1 监听端口", ENTER],
        ["HTTP #1 监听地址", `0.0.0.0${ENTER}`],
        ["生成随机 Token", ENTER],
        ["WS #1 监听端口", ENTER],
        ["WS #1 监听地址", ENTER],
        ["生成随机 Token", `${DOWN}${ENTER}`],
        ["输入 Token", `manual-fixture-token${ENTER}`],
        ["配置管理", `${DOWN.repeat(4)}${ENTER}`],
        ["保存配置？", `${DOWN}${ENTER}`],
        ["保存配置？", ENTER],
    ]);
    expect(result.code, result.stderr).toBe(0);
    const plain = stripVTControlCharacters(result.stdout);
    expect(plain).toContain("端口 3000 已被占用，建议使用 3002");
    expect(plain).toContain("非回环监听必须设置有效 Token");
    expect(plain).toContain("+ 20003 · onebot11 (0.0.0.0:3002, :3001, token=***)");
    expect(plain).toContain('secret = "***"');
    expect(plain).not.toContain("fixture");
    const saved = parseToml(await readFile(cli.configPath, "utf8"));
    expect(saved).toMatchObject({
        accounts: [
            {
                qq: "20002",
                milky: { token: "existing-token-fixture", secret: "existing-secret-fixture" },
            },
            {
                qq: "20003",
                onebot11: {
                    httpServers: [
                        {
                            host: "0.0.0.0",
                            port: 3002,
                            token: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/),
                        },
                    ],
                    wsServers: [{ host: "127.0.0.1", port: 3001, token: "manual-fixture-token" }],
                },
            },
        ],
    });
    if (process.platform !== "win32") {
        expect((await stat(cli.configPath)).mode & 0o777).toBe(0o600);
    }
    expect(await cli.run(["config", "validate"])).toMatchObject({ code: 0 });
});

cliTest("保存时拦截协议校验错误并返回主菜单，最后一个账号不可删除", async ({ cli }) => {
    const original =
        '[[accounts]]\nqq = "20002"\n[accounts.milky]\nenabled = true\nhost = "0.0.0.0"\n';
    await writeFile(cli.configPath, original);
    const result = await runWizard(cli, [
        ["配置管理", `${DOWN.repeat(3)}${ENTER}`],
        ["配置管理", `${DOWN.repeat(4)}${ENTER}`],
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("milky 段校验失败");
    expect(result.stdout).toContain("至少保留一个账号");
    expect(result.stdout).not.toContain("变更摘要");
    expect(result.stdout).not.toContain("保存配置？");
    expect(await readFile(cli.configPath, "utf8")).toBe(original);
});

cliTest("编辑启停、监听、Token、媒体和日志，删除账号后保留其他配置", async ({ cli }) => {
    await writeFile(
        cli.configPath,
        [
            "[log]",
            "banner = false",
            "[log.levels]",
            'kernel = "debug"',
            "[[accounts]]",
            'qq = "20002"',
            "[accounts.milky]",
            "enabled = true",
            'token = "old-fixture-token"',
            "[accounts.milky.media]",
            'localMediaRoots = ["/export"]',
            "[[accounts]]",
            'qq = "20003"',
            "",
        ].join("\n"),
    );
    const edit = [
        ["配置管理", `${DOWN}${ENTER}`],
        ["选择要编辑的账号", ENTER],
    ] as const;
    const milky = [...edit, ["编辑账号 20002", `${DOWN.repeat(2)}${ENTER}`]] as const;
    const result = await runWizard(cli, [
        ...edit,
        ["编辑账号 20002", ENTER],
        ...milky,
        ["Milky HTTP ·", ENTER],
        ["修改监听地址和端口", ENTER],
        ["Milky HTTP 监听端口", `4000${ENTER}`],
        ["Milky HTTP 监听地址", `0.0.0.0${ENTER}`],
        ...milky,
        ["Milky HTTP ·", ENTER],
        ["轮换此监听的随机 Token", `${DOWN}${ENTER}`],
        ...milky,
        ["调整 media.outboundPolicy", `${DOWN}${ENTER}`],
        ["媒体出站策略", `${DOWN}${ENTER}`],
        ["配置管理", `${DOWN.repeat(3)}${ENTER}`],
        ["账号遇到可恢复故障后自动重启", `n${ENTER}`],
        ["重启延迟", `3000${ENTER}`],
        ["启用 Windows 旧版收图兼容补丁", `n${ENTER}`],
        ["日志级别", `${DOWN}${ENTER}`],
        ["日志格式", `${DOWN.repeat(3)}${ENTER}`],
        ["配置管理", `${DOWN.repeat(2)}${ENTER}`],
        ["选择要删除的账号", `${DOWN}${ENTER}`],
        ["删除账号 20003？", `y${ENTER}`],
        ["配置管理", `${DOWN.repeat(3)}${ENTER}`],
        ["保存配置？", ENTER],
    ]);
    expect(result.code, result.stderr).toBe(0);
    const plain = stripVTControlCharacters(result.stdout);
    expect(plain).toContain("- 20003 · 无协议");
    expect(plain).toContain("已停用");
    expect(plain).not.toContain("old-fixture-token");
    const saved = parseToml(await readFile(cli.configPath, "utf8"));
    expect(saved).toMatchObject({
        autoRestart: false,
        restartDelayMs: 3000,
        nativeMediaPatch: false,
        log: { level: "warn", format: "json", banner: false, levels: { kernel: "debug" } },
        accounts: [
            {
                qq: "20002",
                enabled: false,
                milky: {
                    token: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/),
                    host: "0.0.0.0",
                    port: 4000,
                    media: { localMediaRoots: ["/export"], outboundPolicy: "compat" },
                },
            },
        ],
    });
});

cliTest("增删协议时保留未编辑的协议段，并配置 Satori 和 KuroBridge", async ({ cli }) => {
    await writeFile(
        cli.configPath,
        [
            "[[accounts]]",
            'qq = "20002"',
            "[accounts.onebot11]",
            'messagePostFormat = "string"',
            "[accounts.milky]",
            "enabled = true",
            "port = 4600",
            "",
        ].join("\n"),
    );
    const result = await runWizard(cli, [
        ["配置管理", `${DOWN}${ENTER}`],
        ["选择要编辑的账号", ENTER],
        ["编辑账号 20002", `${DOWN}${ENTER}`],
        ["启用哪些协议", ` ${DOWN} ${DOWN} ${ENTER}`],
        ["Satori HTTP #1 监听端口", ENTER],
        ["Satori HTTP #1 监听地址", ENTER],
        ["生成随机 Token", `${DOWN.repeat(2)}${ENTER}`],
        ["Satori WS #1 监听端口", ENTER],
        ["Satori WS #1 监听地址", ENTER],
        ["生成随机 Token", `${DOWN.repeat(2)}${ENTER}`],
        ["KuroBridge 服务端地址", `wss://kuro.example.invalid:25580${ENTER}`],
        ["生成随机 Token", `${DOWN.repeat(2)}${ENTER}`],
        ["配置管理", `${DOWN.repeat(3)}${ENTER}`],
        ["保存配置？", ENTER],
    ]);
    expect(result.code, result.stderr).toBe(0);
    const saved = parseToml(await readFile(cli.configPath, "utf8"));
    expect(saved).toMatchObject({
        accounts: [
            {
                qq: "20002",
                milky: { enabled: true, port: 4600 },
                satori: { httpServers: [{ port: 5500 }], wsServers: [{ port: 5501 }] },
                kurobridge: { url: "wss://kuro.example.invalid:25580" },
            },
        ],
    });
    expect(saved["accounts"]).toEqual([
        expect.not.objectContaining({ onebot11: expect.anything() }),
    ]);
});
