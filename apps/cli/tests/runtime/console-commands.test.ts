import { describe, expect, it } from "vitest";
import {
    completeConsoleCommand,
    keepConsoleHistory,
    parseConsoleCommand,
} from "../../src/runtime/console/commands.js";
import { diffSupervisorAccounts } from "../../src/runtime/process/supervisor-config.js";

describe("运行期控制台指令", () => {
    it("解析斜杠、别名、账号、日志级别，并拒绝多余参数", () => {
        expect(parseConsoleCommand("  /PS   10001  ")).toEqual({ name: "status", qq: "10001" });
        expect(parseConsoleCommand("/? qrcode")).toEqual({ name: "help", topic: "qr" });
        expect(parseConsoleCommand("exit")).toEqual({ name: "stop", qq: undefined });
        expect(parseConsoleCommand("only all")).toEqual({ name: "focus", qq: "all" });
        expect(parseConsoleCommand("log level DEBUG")).toEqual({
            name: "log",
            action: "level",
            level: "debug",
        });
        expect(parseConsoleCommand("stop all extra")).toHaveProperty("error");
        expect(parseConsoleCommand("start all")).toHaveProperty("error");
        expect(parseConsoleCommand("qr ../../temp")).toHaveProperty("error");
        expect(parseConsoleCommand("   ")).toBeUndefined();
    });

    it("根据当前位置补全指令、受管账号、待扫码账号和日志级别", () => {
        const context = { accounts: ["10001", "10002"], qrAccounts: ["10002"] };
        expect(completeConsoleCommand("/sta", context)).toEqual([["/status", "/start"], "/sta"]);
        expect(completeConsoleCommand("restart a", context)[0]).toEqual(["restart all"]);
        expect(completeConsoleCommand(" /qrcode  10", context)[0]).toEqual([" /qrcode  10002"]);
        expect(completeConsoleCommand("log level de", context)[0]).toEqual(["log level debug"]);
        expect(completeConsoleCommand("log pause ", context)[0]).toEqual([]);
    });

    it("仅将有效控制台指令留在历史中", () => {
        expect(keepConsoleHistory("status 10001")).toBe(true);
        expect(keepConsoleHistory("token sample-secret")).toBe(false);
        expect(keepConsoleHistory("help password=sample")).toBe(false);
        expect(keepConsoleHistory("qr https://example.invalid/ticket")).toBe(false);
    });
});

it("计算新增、移除和禁用账号，保留已有的启用账号", () => {
    const current = new Map([
        ["10001", { qq: "10001" }],
        ["10002", { qq: "10002" }],
        ["10003", { qq: "10003" }],
    ]);
    expect(
        diffSupervisorAccounts(current, [
            { qq: "10001" },
            { qq: "10002", enabled: false },
            { qq: "10004", enabled: true },
            { qq: "10005", enabled: false },
        ]),
    ).toEqual({ added: [{ qq: "10004", enabled: true }], removed: ["10002", "10003"] });
});
