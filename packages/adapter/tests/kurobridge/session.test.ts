import { afterEach, expect, it, vi } from "vitest";
import { kurobridgeConfigSchema } from "../../src/kurobridge/config.js";
import { KurobridgeServerFrameHandler } from "../../src/kurobridge/inbound/server-frames.js";
import { KurobridgeSession } from "../../src/kurobridge/session.js";
import { renderTemplate } from "../../src/kurobridge/translate.js";
import type { KurobridgeMsgApi } from "../../src/kurobridge/types.js";

afterEach(() => vi.useRealTimers());

function createCapturingMsgApi(): {
    api: KurobridgeMsgApi;
    sent: Array<{ channel: string; text: string }>;
} {
    const sent: Array<{ channel: string; text: string }> = [];
    const api: KurobridgeMsgApi = {
        sendMessage: async (target, elements) => {
            const first = elements[0];
            sent.push({
                channel: target.peerUid,
                text: first?.type === "text" ? first.text : "",
            });
            return { msgId: `msg-${sent.length}` };
        },
    };
    return { api, sent };
}

it("命令及查询只消费期限内的回执", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const session = new KurobridgeSession({});
    session.trackCommand("expired-command", "1");
    session.trackQuery("expired-query", "bindings");
    vi.advanceTimersByTime(1);
    session.trackCommand("live-command", "2");
    session.trackQuery("live-query", "bindings");
    vi.advanceTimersByTime(59_999);

    expect(session.takeCommand("expired-command")).toBeUndefined();
    expect(session.takeCommand("live-command")).toBe("2");
    expect(session.takeCommand("live-command")).toBeUndefined();
    session.applyQueryResult("expired-query", { ok: true, kind: "bindings", data: ["1"] });
    expect(session.isBound("1")).toBe(false);
    session.applyQueryResult("live-query", { ok: true, kind: "bindings", data: ["2"] });
    expect(session.isBound("2")).toBe(true);
});

it("命令和查询分别淘汰最早的待回执请求", () => {
    const session = new KurobridgeSession({});
    for (let i = 0; i <= 256; i += 1) {
        session.trackCommand(`command-${i}`, String(i));
        session.trackQuery(`query-${i}`, "bindings");
    }

    expect(session.takeCommand("command-0")).toBeUndefined();
    expect(session.takeCommand("command-1")).toBe("1");
    expect(session.takeCommand("command-256")).toBe("256");
    session.applyQueryResult("query-0", { ok: true, kind: "bindings", data: ["0"] });
    expect(session.isBound("0")).toBe(false);
    session.applyQueryResult("query-1", { ok: true, kind: "bindings", data: ["1"] });
    expect(session.isBound("1")).toBe(true);
});

it("command_result 流式分段按 chunkIndex 合并并在 isFinal=true 时发群", () => {
    const session = new KurobridgeSession({});
    const { api, sent } = createCapturingMsgApi();
    const config = kurobridgeConfigSchema.parse({ url: "ws://127.0.0.1:25580" });
    const handler = new KurobridgeServerFrameHandler({
        msgApi: api,
        requireConfig: () => config,
        session,
    });

    session.trackCommand("cmd-chunked", "808");
    handler.handle({
        type: "command_result",
        id: "cmd-chunked",
        body: { ok: true, output: ["line-2"], chunkIndex: 1, totalChunks: 3, isFinal: false },
    });
    handler.handle({
        type: "command_result",
        id: "cmd-chunked",
        body: { ok: true, output: ["line-1"], chunkIndex: 0, totalChunks: 3, isFinal: false },
    });
    expect(sent).toHaveLength(0);

    handler.handle({
        type: "command_result",
        id: "cmd-chunked",
        body: { ok: true, output: ["line-3"], chunkIndex: 2, totalChunks: 3, isFinal: true },
    });
    expect(sent).toEqual([{ channel: "808", text: "line-1\nline-2\nline-3" }]);

    // 末片已出表，重复分片不再触发发送
    handler.handle({
        type: "command_result",
        id: "cmd-chunked",
        body: { ok: true, output: ["dup"], chunkIndex: 3, isFinal: true },
    });
    expect(sent).toHaveLength(1);
});

it("status.players 与 query players 同步缓存玩家列表", () => {
    const session = new KurobridgeSession({});
    session.applyStatus({
        tps: 20,
        onlinePlayers: 2,
        uptimeSeconds: 100,
        players: ["Steve", "Alex"],
    });
    expect(session.lastPlayers).toEqual(["Steve", "Alex"]);

    session.trackQuery("q-players", "players");
    session.applyQueryResult("q-players", { ok: true, kind: "players", data: ["Notch"] });
    expect(session.lastPlayers).toEqual(["Notch"]);
});

it("0.5.0 扩展频道事件与多服占位符按模板渲染回群", () => {
    const session = new KurobridgeSession({});
    session.applyBindings(["808", "909"]);
    const { api, sent } = createCapturingMsgApi();
    const config = kurobridgeConfigSchema.parse({
        url: "ws://127.0.0.1:25580",
        chatTemplate: "[{serverName}][{player}] {content}",
        serverStartTemplate: "服务器 {serverName} 已启动",
    });
    const handler = new KurobridgeServerFrameHandler({
        msgApi: api,
        requireConfig: () => config,
        session,
    });

    handler.handle({
        type: "chat",
        body: { channel: "808", playerName: "Steve", content: "hi", serverName: "survival" },
    });
    handler.handle({
        type: "advancement",
        body: {
            channel: "808",
            playerName: "Steve",
            advancementKey: "minecraft:story/mine_diamond",
            title: "Diamonds!",
        },
    });
    handler.handle({
        type: "kick",
        body: { channel: "808", playerName: "Alex", reason: "" },
    });
    handler.handle({
        type: "ban",
        body: { channel: "808", playerName: "Bad", reason: "作弊" },
    });
    handler.handle({
        type: "broadcast",
        body: { channel: "808", content: "维护公告", source: "system", level: "warn" },
    });
    handler.handle({
        type: "server_switch",
        body: { channel: "808", playerName: "Steve", fromServer: "lobby", toServer: "survival" },
    });
    handler.handle({
        type: "server_start",
        body: { serverId: "mc-1", serverName: "survival" },
    });
    // serverStopTemplate 默认为空串，不发群
    handler.handle({
        type: "server_stop",
        body: { serverId: "mc-1", serverName: "survival" },
    });

    expect(sent).toEqual([
        { channel: "808", text: "[survival][Steve] hi" },
        { channel: "808", text: "Steve 达成了进度 [Diamonds!]" },
        { channel: "808", text: "Alex 被踢出了服务器：无原因" },
        { channel: "808", text: "Bad 被封禁了：作弊" },
        { channel: "808", text: "[广播] 维护公告" },
        { channel: "808", text: "Steve 从 lobby 切换到了 survival" },
        { channel: "808", text: "服务器 survival 已启动" },
        { channel: "909", text: "服务器 survival 已启动" },
    ]);
});

it("模板替换值中的占位符与美元符号保持原文", () => {
    expect(
        renderTemplate("{player}: {content} {message} {unknown}", {
            player: "$&{content}",
            content: "{message}",
        }),
    ).toBe("$&{content}: {message}  {unknown}");
});
