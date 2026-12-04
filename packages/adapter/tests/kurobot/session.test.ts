import { afterEach, expect, it, vi } from "vitest";
import { KurobotSession } from "../../src/kurobot/session.js";
import { renderTemplate } from "../../src/kurobot/translate.js";

afterEach(() => vi.useRealTimers());

it("命令及查询只消费期限内的回执", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const session = new KurobotSession({});
    session.trackCommand("expired-command", "1");
    session.trackQuery("expired-query", "bindings");
    vi.advanceTimersByTime(1);
    session.trackCommand("live-command", "2");
    session.trackQuery("live-query", "bindings");
    vi.advanceTimersByTime(59_999);

    expect(session.takeCommand("expired-command")).toBeUndefined();
    expect(session.takeCommand("live-command")).toBe("2");
    expect(session.takeCommand("live-command")).toBeUndefined();
    session.applyQueryResult("expired-query", { ok: true, data: ["1"] });
    expect(session.isBound("1")).toBe(false);
    session.applyQueryResult("live-query", { ok: true, data: ["2"] });
    expect(session.isBound("2")).toBe(true);
});

it("命令和查询分别淘汰最早的待回执请求", () => {
    const session = new KurobotSession({});
    for (let i = 0; i <= 256; i += 1) {
        session.trackCommand(`command-${i}`, String(i));
        session.trackQuery(`query-${i}`, "bindings");
    }

    expect(session.takeCommand("command-0")).toBeUndefined();
    expect(session.takeCommand("command-1")).toBe("1");
    expect(session.takeCommand("command-256")).toBe("256");
    session.applyQueryResult("query-0", { ok: true, data: ["0"] });
    expect(session.isBound("0")).toBe(false);
    session.applyQueryResult("query-1", { ok: true, data: ["1"] });
    expect(session.isBound("1")).toBe(true);
});

it("模板替换值中的占位符与美元符号保持原文", () => {
    expect(
        renderTemplate("{player}: {content} {message} {unknown}", {
            player: "$&{content}",
            content: "{message}",
        }),
    ).toBe("$&{content}: {message}  {unknown}");
});
