import { stripVTControlCharacters } from "node:util";
import { milkyConfigSchema } from "@napuketto/adapter";
import { parseToml, stringifyToml } from "@napuketto/kernel";
import { describe, expect, test } from "vitest";
import { validateKurobridgeUrl } from "../../src/commands/config/wizard-protocols.js";
import { parseCliConfig } from "../../src/config/schema.js";
import {
    occupiedListenerPorts,
    protocolListeners,
    requiresListenerToken,
    suggestListenerPort,
} from "../../src/config/wizard/listeners.js";
import {
    configOutputRecord,
    maskUrlSecrets,
    renderChangeSummary,
    summarizeConfigChanges,
} from "../../src/config/wizard/preview.js";

describe("向导监听配置", () => {
    test("合并各账号启用的入站监听并使用协议缺省端口", () => {
        const config = parseCliConfig({
            accounts: [
                {
                    qq: "20002",
                    onebot11: {
                        httpServers: [{ enabled: true }, { enabled: false, port: 4000 }],
                        wsServers: [{ enabled: true, port: 0 }],
                        wsReverseUrls: [{ enabled: true, url: "ws://127.0.0.1:6000" }],
                    },
                    milky: { enabled: true },
                    kurobridge: { url: "ws://127.0.0.1:25580" },
                },
                {
                    qq: "20003",
                    satori: {
                        httpServers: [{ enabled: true }],
                        wsServers: [{ enabled: true, port: 3002 }],
                    },
                },
                { qq: "20004", enabled: false, milky: { enabled: true, port: 4001 } },
                { qq: "20005", milky: { port: 4002 } },
            ],
        });
        const occupied = occupiedListenerPorts(config.accounts);
        expect(occupied).toEqual(new Set([3000, 3001, 3002, 5500]));
        expect(suggestListenerPort(3000, occupied)).toBe(3003);
        expect(suggestListenerPort(5501, occupied)).toBe(5501);
        expect(suggestListenerPort(65534, new Set([65534]))).toBe(65535);
        expect(suggestListenerPort(65534, new Set([65534, 65535]))).toBeUndefined();
        expect(suggestListenerPort(0, occupied)).toBe(0);
    });

    test("编辑时只排除目标监听，重复的其他账号端口仍然算占用", () => {
        const ref = { protocol: "onebot11", field: "httpServers", index: 0 } as const;
        const account = {
            qq: "20002",
            onebot11: {
                httpServers: [{ enabled: true }, { enabled: true, port: 3999 }],
                wsServers: [{ enabled: true }],
            },
        };
        const editing = { qq: account.qq, ref };
        expect(occupiedListenerPorts([account], editing)).toEqual(new Set([3999, 3001]));
        expect(
            occupiedListenerPorts(
                [account, { qq: "20003", milky: { enabled: true, port: 3000 } }],
                editing,
            ),
        ).toEqual(new Set([3999, 3001, 3000]));
    });

    test("实例 Token 优先，显式空串覆盖协议级 Token", () => {
        const listeners = protocolListeners("satori", {
            token: "protocol-fixture-token",
            httpServers: [
                { enabled: true, host: "0.0.0.0" },
                { enabled: true, host: "0.0.0.0", token: "" },
            ],
            wsServers: [{ enabled: true, host: "::", token: "instance-fixture-token" }],
        });
        expect(listeners.map(({ host, token }) => requiresListenerToken(host, token))).toEqual([
            false,
            true,
            false,
        ]);
    });

    test.each([
        { host: "127.10.20.30", missing: false },
        { host: "::1", missing: false },
        { host: "0:0:0:0:0:0:0:1", missing: false },
        { host: "::ffff:127.11.0.1", missing: false },
        { host: "::ffff:10.0.0.1", missing: true },
        { host: "0.0.0.0", missing: true },
        { host: "::", missing: true },
        { host: "localhost", missing: true },
        { host: "127.0.0.1.example", missing: true },
    ])("$host 的鉴权提示与协议校验一致", ({ host, missing }) => {
        for (const token of [
            undefined,
            "",
            "   ",
            " CHANGE-ME ",
            "changeme",
            "REPLACE_WITH_RANDOM_TOKEN",
        ]) {
            expect(requiresListenerToken(host, token)).toBe(missing);
            expect(milkyConfigSchema.safeParse({ enabled: true, host, token }).success).toBe(
                !missing,
            );
        }
        expect(requiresListenerToken(host, "fixture-token")).toBe(false);
    });
});

describe("向导配置预览", () => {
    const previous = parseCliConfig({
        nativeMediaPatch: true,
        accounts: [
            {
                qq: "20002",
                onebot11: {
                    token: "previous-fixture-token",
                    httpServers: [{ secret: "nested-fixture-secret", token: "" }],
                    wsServers: [{ accessToken: "nested-fixture-access-token" }],
                },
            },
            { qq: "20003" },
        ],
    });

    test("递归脱敏并保留空串，原始配置可继续写盘", () => {
        const rendered = stringifyToml(configOutputRecord(previous));
        expect(rendered).not.toContain("fixture");
        expect(parseToml(rendered)).toMatchObject({
            accounts: [
                {
                    onebot11: {
                        token: "***",
                        httpServers: [{ secret: "***", token: "" }],
                        wsServers: [{ accessToken: "***" }],
                    },
                },
                { qq: "20003" },
            ],
        });
        expect(configOutputRecord(previous, true)).toEqual(previous);
        expect(previous.accounts[0]?.onebot11?.["token"]).toBe("previous-fixture-token");
    });

    test("Token 轮换在预览相同的情况下仍出现在变更摘要", () => {
        const updated = structuredClone(previous);
        const onebot11 = updated.accounts[0]?.onebot11;
        if (onebot11 === undefined) throw new Error("测试账号缺少 OneBot 11 段");
        onebot11["token"] = "replacement-fixture-token";
        expect(configOutputRecord(updated)).toEqual(configOutputRecord(previous));
        expect(summarizeConfigChanges(previous, updated)).toEqual(["更新账号 20002（onebot11）"]);
        expect(summarizeConfigChanges(previous, structuredClone(previous))).toEqual([]);
    });

    test("摘要覆盖全局字段和账号增删、启停及协议变动", () => {
        const next = parseCliConfig({
            autoRestart: false,
            restartDelayMs: 2500,
            nativeMediaPatch: false,
            log: { level: "warn", format: "json" },
            accounts: [{ qq: "20002", enabled: false, milky: { enabled: true } }, { qq: "20004" }],
        });
        expect(summarizeConfigChanges(previous, next)).toEqual([
            "更新 autoRestart",
            "更新 restartDelayMs",
            "更新 nativeMediaPatch",
            "更新 log",
            "更新账号 20002（停用、onebot11、milky）",
            "新增账号 20004",
            "删除账号 20003",
        ]);
    });

    test("变更摘要按账号增删改渲染语义行并脱敏", () => {
        const next = parseCliConfig({
            dataDir: previous.dataDir,
            autoRestart: previous.autoRestart,
            restartDelayMs: previous.restartDelayMs,
            nativeMediaPatch: previous.nativeMediaPatch,
            accounts: [
                {
                    qq: "20002",
                    enabled: false,
                    milky: {
                        enabled: true,
                        host: "0.0.0.0",
                        port: 3002,
                        token: "next-fixture-token",
                    },
                },
                {
                    qq: "20004",
                    onebot11: {
                        httpServers: [{ enabled: true }],
                        wsServers: [{ enabled: true }],
                    },
                },
            ],
        });
        const lines = renderChangeSummary(previous, next).map((line) =>
            stripVTControlCharacters(line),
        );
        expect(lines).toEqual([
            "~ 20002 · 已停用 · onebot11（已移除） · milky (0.0.0.0:3002, token=***)",
            "+ 20004 · onebot11 (:3000, :3001)",
            "- 20003 · 无协议",
        ]);
        expect(lines.join("\n")).not.toContain("fixture");
        expect(renderChangeSummary(previous, structuredClone(previous))).toEqual([]);
    });

    test("全局与日志仅列改动键的新值，默认日志段不展开", () => {
        const next = parseCliConfig({
            dataDir: previous.dataDir,
            autoRestart: false,
            restartDelayMs: 2500,
            nativeMediaPatch: false,
            log: { level: "warn", format: "json" },
            accounts: structuredClone(previous.accounts),
        });
        expect(
            renderChangeSummary(previous, next).map((line) => stripVTControlCharacters(line)),
        ).toEqual([
            "~ autoRestart = false",
            "~ restartDelayMs = 2500",
            "~ nativeMediaPatch = false",
            "~ log.level = warn",
            "~ log.format = json",
        ]);
        const defaultLog = parseCliConfig({
            dataDir: previous.dataDir,
            autoRestart: previous.autoRestart,
            restartDelayMs: previous.restartDelayMs,
            nativeMediaPatch: previous.nativeMediaPatch,
            log: {},
            accounts: structuredClone(previous.accounts),
        });
        expect(
            renderChangeSummary(previous, defaultLog).map((line) => stripVTControlCharacters(line)),
        ).toEqual(["~ log = 默认配置"]);
    });

    test("TOML 草稿克隆不会把未改动的协议段误报为变更", () => {
        const original = parseCliConfig(
            parseToml(
                [
                    "[log]",
                    "banner = false",
                    "[[accounts]]",
                    'qq = "20002"',
                    "[accounts.milky]",
                    "enabled = true",
                    "port = 3000",
                    "",
                ].join("\n"),
            ),
        );
        const draft = structuredClone(original);
        draft.autoRestart = false;
        const next = parseCliConfig(draft);
        expect(summarizeConfigChanges(original, next)).toEqual(["更新 autoRestart"]);
        expect(
            renderChangeSummary(original, next).map((line) => stripVTControlCharacters(line)),
        ).toEqual(["~ autoRestart = false"]);
    });

    test("脱敏 authorization、apiKey 键名以及 URL 中的 userinfo 与敏感查询参数", () => {
        const sensitive = parseCliConfig({
            accounts: [
                {
                    qq: "20002",
                    onebot11: {
                        authorization: "Bearer fixture-auth-secret",
                        apiKey: "fixture-api-key-camel",
                        api_key: "fixture-api-key-snake",
                        "api-key": "fixture-api-key-kebab",
                        wsReverseUrls: [
                            {
                                enabled: true,
                                url: "wss://user:pass@ws.example.invalid/bot?token=fixture-ws-tok&keep=1",
                            },
                        ],
                        httpPostUrls: [
                            {
                                enabled: true,
                                url: "https://hook:pwd@hook.example.invalid/ev?access_token=fixture-at&secret=fixture-sec&key=fixture-k",
                            },
                        ],
                    },
                    kurobridge: {
                        url: "wss://kuro:pw@kuro.example.invalid:25580/ws?token=fixture-kuro-tok",
                        token: "fixture-kuro-field",
                    },
                },
            ],
        });
        const rendered = stringifyToml(configOutputRecord(sensitive));
        expect(rendered).not.toContain("fixture");
        expect(rendered).not.toContain("user:pass");
        expect(rendered).not.toContain("hook:pwd");
        expect(rendered).not.toContain("kuro:pw");
        expect(parseToml(rendered)).toMatchObject({
            accounts: [
                {
                    onebot11: {
                        authorization: "***",
                        apiKey: "***",
                        api_key: "***",
                        "api-key": "***",
                        wsReverseUrls: [
                            { url: "wss://***@ws.example.invalid/bot?token=***&keep=1" },
                        ],
                        httpPostUrls: [
                            {
                                url: "https://***@hook.example.invalid/ev?access_token=***&secret=***&key=***",
                            },
                        ],
                    },
                    kurobridge: {
                        url: "wss://***@kuro.example.invalid:25580/ws?token=***",
                        token: "***",
                    },
                },
            ],
        });
        const summary = renderChangeSummary(previous, sensitive)
            .map((line) => stripVTControlCharacters(line))
            .join("\n");
        expect(summary).not.toContain("fixture");
        expect(summary).not.toContain("kuro:pw");
        expect(summary).toContain("wss://***@kuro.example.invalid:25580/ws?token=***");
        expect(maskUrlSecrets("ws://127.0.0.1:25580")).toBe("ws://127.0.0.1:25580");
    });

    test("KuroBridge 地址校验拒绝 userinfo 与片段，允许正常 ws/wss 地址", () => {
        expect(validateKurobridgeUrl("ws://127.0.0.1:25580")).toBeUndefined();
        expect(validateKurobridgeUrl("wss://kuro.example.invalid:25580/ws")).toBeUndefined();
        expect(validateKurobridgeUrl("wss://user:pass@kuro.example.invalid:25580")).toBeDefined();
        expect(validateKurobridgeUrl("wss://user@kuro.example.invalid:25580")).toBeDefined();
        expect(validateKurobridgeUrl("wss://:pass@kuro.example.invalid:25580")).toBeDefined();
        expect(validateKurobridgeUrl("wss://kuro.example.invalid:25580/#frag")).toBeDefined();
        expect(validateKurobridgeUrl("http://127.0.0.1:25580")).toBeDefined();
    });
});
