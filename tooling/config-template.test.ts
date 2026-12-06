import { existsSync, readdirSync, readFileSync } from "node:fs";
import {
    kurobridgeConfigSchema,
    milkyConfigSchema,
    ob11ConfigSchema,
    satoriConfigSchema,
} from "@napuketto/adapter";
import { isRecord, type LogConfig, type LogFileConfig, parseToml } from "@napuketto/kernel";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
    type CliAccountConfig,
    type CliConfig,
    parseCliConfig,
} from "../apps/cli/src/config/schema.js";
import {
    type ProtocolName,
    qqInvalidReason,
    RESERVED_PLACEHOLDER_QINS,
    renderConfig,
} from "../apps/cli/src/config/template.js";

type ZodFields<T> = { [Key in keyof T]-?: z.core.$ZodType };
type ZodDefinition = z.core.$ZodTypes["_zod"]["def"];

const INTENTIONALLY_OMITTED_KEYS: ReadonlySet<string> = new Set([
    "log.colorize", // 仅由环境变量传播控制台颜色，TOML 不读取该字段。
]);
const RECORD_PATHS = new Set(["log.levels"]);
const repoRoot = new URL("../", import.meta.url);

const protocolSchemas = {
    onebot11: ob11ConfigSchema,
    satori: satoriConfigSchema,
    kurobridge: kurobridgeConfigSchema,
    milky: milkyConfigSchema,
} satisfies Record<ProtocolName, z.ZodType>;

// 主配置与日志由手写解析器校验。这里声明允许的键，字段类型扩展时由 TypeScript 检查登记。
const logFileSchema = z.object({
    path: z.unknown(),
    level: z.unknown().optional(),
} satisfies ZodFields<LogFileConfig>);

const logSchema = z.object({
    format: z.unknown().optional(),
    level: z.unknown().optional(),
    banner: z.unknown().optional(),
    timestamp: z.unknown().optional(),
    unboundReceive: z.unknown().optional(),
    levels: z.record(z.string(), z.unknown()).optional(),
    file: logFileSchema.optional(),
    colorize: z.never().optional(),
} satisfies ZodFields<LogConfig>);

const accountSchema = z.object({
    qq: z.string(),
    enabled: z.unknown().optional(),
    onebot11: protocolSchemas.onebot11.optional(),
    satori: protocolSchemas.satori.optional(),
    kurobridge: protocolSchemas.kurobridge.optional(),
    milky: protocolSchemas.milky.optional(),
} satisfies ZodFields<CliAccountConfig>);

const configSchema = z.object({
    dataDir: z.unknown().optional(),
    autoRestart: z.unknown().optional(),
    restartDelayMs: z.unknown().optional(),
    nativeMediaPatch: z.unknown().optional(),
    log: logSchema.optional(),
    accounts: z.array(accountSchema),
} satisfies ZodFields<CliConfig>);

function collectZodKeyPaths(schema: z.core.$ZodType, path = ""): string[] {
    const def = schema._zod.def as ZodDefinition;
    switch (def.type) {
        case "optional":
        case "default":
        case "prefault":
        case "nullable":
        case "catch":
        case "readonly":
        case "nonoptional":
            return collectZodKeyPaths(def.innerType, path);
        case "pipe":
            // transform/superRefine 检查输入形状；preprocess 的输入是转换节点。
            return collectZodKeyPaths(
                def.in._zod.def.type === "transform" ? def.out : def.in,
                path,
            );
        case "object":
            return [
                ...(path === "" ? [] : [path]),
                ...Object.entries(def.shape).flatMap(([key, field]) =>
                    collectZodKeyPaths(field, path === "" ? key : `${path}.${key}`),
                ),
            ];
        case "array":
            return [path, ...collectZodKeyPaths(def.element, `${path}[]`)];
        default:
            return [path];
    }
}

function collectObjectKeyPaths(value: unknown, path = ""): string[] {
    if (Array.isArray(value)) {
        const itemPath = `${path}[]`;
        return [
            path,
            itemPath,
            ...value.flatMap((item: unknown) => collectObjectKeyPaths(item, itemPath)),
        ];
    }
    const paths = path === "" ? [] : [path];
    if (!isRecord(value) || RECORD_PATHS.has(path)) {
        return paths;
    }
    for (const [key, field] of Object.entries(value)) {
        paths.push(...collectObjectKeyPaths(field, path === "" ? key : `${path}.${key}`));
    }
    return paths;
}

/** 递归严格化对象，保留原 schema 的包装、默认值和 superRefine。 */
function strictSchema<T extends z.core.$ZodType>(schema: T): T {
    if (schema instanceof z.ZodObject) {
        const shape = Object.fromEntries(
            Object.entries(schema.shape).map(([key, field]) => [key, strictSchema(field)]),
        );
        return z.clone(schema, schema.strict().safeExtend(shape)._zod.def);
    }
    const def = schema._zod.def as ZodDefinition;
    return z.clone(schema, strictDefinition(def));
}

function strictDefinition(def: ZodDefinition): ZodDefinition {
    switch (def.type) {
        case "optional":
        case "default":
        case "prefault":
        case "nullable":
        case "catch":
        case "readonly":
        case "nonoptional":
            return { ...def, innerType: strictSchema(def.innerType) };
        case "pipe":
            return {
                ...def,
                in: strictSchema(def.in),
                out: strictSchema(def.out),
            };
        case "array":
            return { ...def, element: strictSchema(def.element) };
        default:
            return def;
    }
}

const strictConfigSchema = strictSchema(configSchema);

function parseTemplate(text: string): CliConfig {
    const raw = parseToml(text);
    const { accounts } = strictConfigSchema.parse(raw);
    return parseCliConfig({
        ...raw,
        // 模板占位 QQ 专门用于触发启动校验。用合法测试值验证其余字段。
        accounts: accounts.map((account, index) => ({
            ...account,
            qq: RESERVED_PLACEHOLDER_QINS.some((qq) => qq === account.qq)
                ? String(10001 + index)
                : account.qq,
        })),
    });
}

describe("模板语法与配置校验", () => {
    const directory = new URL("apps/cli/templates/", repoRoot);

    it.each(readdirSync(directory))("%s 是独立合法的 TOML 片段", (file) => {
        expect(file).toMatch(/\.toml$/);
        expect(() => parseToml(readFileSync(new URL(file, directory), "utf8"))).not.toThrow();
    });

    it.each([
        ["默认", renderConfig({ preset: "full", uncommentOptional: false })],
        ["展开可选项", renderConfig({ preset: "full", uncommentOptional: true })],
        ["Docker", renderConfig({ preset: "docker" })],
    ])("%s 预设通过主配置和递归严格协议校验", (_name, text) => {
        expect(() => parseTemplate(text)).not.toThrow();
    });

    it("拒绝嵌套未知字段与非回环监听的占位 token", () => {
        const docker = renderConfig({ preset: "docker" });
        const unknownField = docker.replace("port = 3000", "port = 3000\nunexpectedField = true");
        expect(() => parseTemplate(unknownField)).toThrow(/unexpectedField/);

        const enabled = docker.replace("enabled = false", "enabled = true");
        expect(() => parseTemplate(enabled)).toThrow(/非回环监听要求有效 token/);
        expect(() =>
            parseTemplate(enabled.replace("REPLACE_WITH_RANDOM_TOKEN", "fixture-docker-token")),
        ).not.toThrow();
    });

    it.each(Object.keys(protocolSchemas) as ProtocolName[])("按需选择 %s", (protocol) => {
        const text = renderConfig({
            preset: "custom",
            accounts: [{ qq: "10001", protocols: [protocol] }],
        });
        const [account] = parseTemplate(text).accounts;
        expect(Object.keys(account ?? {}).sort()).toEqual(["enabled", "qq", protocol].sort());
    });

    it("仅替换 KuroBridge 的 URL，并将入站 Token 留在监听协议", () => {
        const kurobridgeUrl = 'wss://kurobridge.example/ws?value="$&"';
        const text = renderConfig({
            preset: "custom",
            accounts: [
                {
                    qq: "10001",
                    protocols: ["onebot11", "milky", "kurobridge"],
                    kurobridgeUrl,
                    listenerToken: "fixture-listener-token",
                },
                { qq: "10002", protocols: ["kurobridge"], token: "fixture-server-token" },
            ],
        });
        const [first, second] = parseTemplate(text).accounts;
        expect(first?.onebot11).toMatchObject({ token: "fixture-listener-token" });
        expect(first?.milky).toMatchObject({ token: "fixture-listener-token" });
        expect(first?.kurobridge).toMatchObject({ url: kurobridgeUrl, token: "" });
        expect(second?.kurobridge).toMatchObject({
            url: "ws://127.0.0.1:25580",
            token: "fixture-server-token",
        });
        expect(text).toContain('# url = "ws://127.0.0.1:8081/ws"');
    });

    it("按账号组合协议、enabled、host 和 token，并保留 TOML 字符串原值", () => {
        const token = '随机器生成的测试值 $& "quote" \\path\n\t';
        const text = renderConfig({
            preset: "custom",
            includeLog: false,
            uncommentOptional: true,
            accounts: [
                { qq: "10001", protocols: ["onebot11", "satori"], host: "0.0.0.0", token },
                { qq: "10002", enabled: false, protocols: ["milky", "kurobridge"] },
            ],
        });
        const config = parseTemplate(text);
        expect(config.log).toBeUndefined();
        expect(config.accounts).toMatchObject([
            {
                qq: "10001",
                enabled: true,
                onebot11: { token, httpServers: [{ host: "0.0.0.0", token }] },
                satori: { token, wsServers: [{ host: "0.0.0.0", token }] },
            },
            { qq: "10002", enabled: false, milky: { host: "127.0.0.1" }, kurobridge: {} },
        ]);
    });
});

describe("共享 QQ 号校验", () => {
    it.each(["10001", "12345678901"])("接受合法 QQ 号 %s", (qq) => {
        expect(qqInvalidReason(qq)).toBeUndefined();
    });

    it.each(["", "1234", "123456789012", "10001\n", "-10001", "１０００１"])(
        "拒绝非法格式 %j",
        (qq) => {
            expect(qqInvalidReason(qq)).toBe("format");
        },
    );

    it.each(RESERVED_PLACEHOLDER_QINS)("拒绝模板占位值 %s", (qq) => {
        expect(qqInvalidReason(qq)).toBe("placeholder");
    });
});

it("展开后的模板与配置 schema 双向覆盖键路径", () => {
    const schemaPaths = new Set(collectZodKeyPaths(configSchema));
    const templatePaths = new Set(
        collectObjectKeyPaths(parseToml(renderConfig({ uncommentOptional: true }))),
    );
    const missingInTemplate = [...schemaPaths]
        .filter((path) => !templatePaths.has(path) && !INTENTIONALLY_OMITTED_KEYS.has(path))
        .sort();
    const extraInTemplate = [...templatePaths].filter((path) => !schemaPaths.has(path)).sort();
    expect({ missingInTemplate, extraInTemplate }).toEqual({
        missingInTemplate: [],
        extraInTemplate: [],
    });
});

describe("预设与跨目标同步", () => {
    it("默认使用占位 QQ，只启用 OneBot 11，并规范化注释与换行", () => {
        const full = renderConfig();
        expect(full).not.toMatch(/^#\? /m);
        expect(full).not.toContain("\r");
        expect(full).toMatch(/[^\n]\n$/);
        expect(configSchema.parse(parseToml(full)).accounts.map((account) => account.qq)).toEqual([
            RESERVED_PLACEHOLDER_QINS[0],
        ]);
        expect(Object.keys(parseTemplate(full).accounts[0] ?? {}).sort()).toEqual([
            "enabled",
            "onebot11",
            "qq",
        ]);
        expect(() => parseCliConfig(parseToml(full))).toThrow(/模板占位值/);
    });

    it("Docker 文件与预设字节一致，监听绑定到容器接口并等待真实 token", () => {
        const docker = renderConfig({ preset: "docker" });
        expect(
            readFileSync(new URL("docker/napuketto.toml.example", repoRoot)),
            "请运行 pnpm config:sync",
        ).toEqual(Buffer.from(docker, "utf8"));
        expect(docker).toContain('host = "0.0.0.0"');
        expect(docker).toContain("随机 token");
        expect(parseTemplate(docker).accounts[0]?.onebot11).toMatchObject({
            httpServers: [{ enabled: false, host: "0.0.0.0" }],
            wsServers: [{ enabled: false, host: "0.0.0.0" }],
        });
    });
});

describe("依赖与打包边界", () => {
    it("脚手架只有交互依赖，且没有外置模板", () => {
        const manifest: unknown = JSON.parse(
            readFileSync(new URL("apps/create/package.json", repoRoot), "utf8"),
        );
        expect(
            isRecord(manifest) && isRecord(manifest["dependencies"])
                ? Object.keys(manifest["dependencies"])
                : [],
        ).toEqual(["@clack/prompts"]);
        expect(existsSync(new URL("apps/create/templates", repoRoot))).toBe(false);
    });

    const cliDist = new URL("apps/cli/dist/config-template.mjs", repoRoot);
    const createDist = new URL("apps/create/dist/index.mjs", repoRoot);

    it.runIf(existsSync(cliDist))("CLI 模板子路径独立加载且没有导入语句", async () => {
        expect(readFileSync(cliDist, "utf8")).not.toMatch(
            /^\s*import\b(?!\.)|^\s*export\b[^\n]*\bfrom\s*["']|\bimport\s*\(/m,
        );
        const { renderConfig: renderPublishedConfig } = await import(
            "@napuketto/cli/config-template"
        );
        expect(renderPublishedConfig({ uncommentOptional: true })).toBe(
            renderConfig({ uncommentOptional: true }),
        );
    });

    it.runIf(existsSync(createDist))("脚手架内联 CLI 模板子路径", () => {
        expect(readFileSync(createDist, "utf8")).not.toMatch(
            /(?:\bfrom\s+|\bimport\s*(?:\(\s*)?)["']@napuketto\/cli(?:\/[^"']*)?["']/,
        );
    });
});
