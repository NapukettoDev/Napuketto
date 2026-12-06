import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { ChatType, ElementType, isRecord, type RawMessage } from "@napuketto/kernel";
import { expect, test } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { attachFailureDump } from "./harness/flight-recorder.js";
import { createIntegrationHarness } from "./harness/runtime-harness.js";

const host = "127.0.0.1";
const ob11Token = "ob11-integration-token";
const milkyToken = "milky-integration-token";
const satoriToken = "satori-integration-token";
const reconnectDelay = 50;
const groupId = "20010";
const senderId = "10010";

type Harness = Awaited<ReturnType<typeof createIntegrationHarness>>;
type Request = Awaited<ReturnType<Harness["startOneBot11"]>>["request"];
type LoginResponseExpectation =
    | { status: "ok"; retcode: 0; data: { user_id: number } | { uin: number } }
    | { platform: "qq"; user: { id: string } };

async function checkHttpAuth(
    request: Request,
    path: string,
    token: string,
    expected: LoginResponseExpectation,
    queryStatus: 200 | 401,
) {
    const post = (url: string, credential?: string) =>
        request(url, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                ...(credential === undefined ? {} : { authorization: `Bearer ${credential}` }),
            },
            body: "{}",
            signal: AbortSignal.timeout(3_000),
        });
    const [missing, wrong, authorized, query] = await Promise.all([
        post(path),
        post(path, "wrong-token"),
        post(path, token),
        post(`${path}?access_token=${token}`),
    ]);
    expect(missing.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(await missing.json()).toEqual({ error: "unauthorized" });
    expect(await wrong.json()).toEqual({ error: "unauthorized" });
    expect(authorized.status).toBe(200);
    expect(await authorized.json()).toMatchObject(expected);
    expect(query.status).toBe(queryStatus);
    expect(await query.json()).toMatchObject(
        queryStatus === 200 ? expected : { error: "unauthorized" },
    );
}

function captureFrames(harness: Harness, socket: WebSocket) {
    const frames: string[] = [];
    socket.on("message", (frame) => {
        frames.push(frame.toString());
        harness.recorder.record("wire", "WebSocket frame received");
    });
    return { socket, frames };
}

async function openSocket(harness: Harness, resources: AsyncDisposableStack, url: string) {
    const socket = new WebSocket(url);
    resources.defer(() => socket.terminate());
    const client = captureFrames(harness, socket);
    await once(socket, "open", { signal: AbortSignal.timeout(3_000) });
    return client;
}

async function startReverseServer(harness: Harness, resources: AsyncDisposableStack) {
    const server = new WebSocketServer({ host, port: 0 });
    resources.defer(async () => {
        for (const socket of server.clients) socket.terminate();
        await new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()));
        });
    });
    const connections: Array<
        ReturnType<typeof captureFrames> & {
            authorization: string | undefined;
            selfId: string | string[] | undefined;
        }
    > = [];
    server.on("connection", (socket, request) => {
        connections.push({
            ...captureFrames(harness, socket),
            authorization: request.headers.authorization,
            selfId: request.headers["x-self-id"],
        });
        harness.recorder.record("wire", "OB11 reverse WebSocket connected");
    });
    await once(server, "listening", { signal: AbortSignal.timeout(3_000) });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return { connections, url: `ws://${host}:${address.port}` };
}

async function checkSatoriWsRejection(
    harness: Harness,
    resources: AsyncDisposableStack,
    url: string,
) {
    for (const body of [{}, { token: "wrong-token" }]) {
        const { socket, frames } = await openSocket(harness, resources, url);
        const closed = once(socket, "close", { signal: AbortSignal.timeout(3_000) });
        socket.send(JSON.stringify({ op: 3, body }));
        expect(await closed).toEqual([4004, Buffer.from("unauthorized")]);
        expect(frames).toEqual([]);
    }
}

async function checkEventAuth(ob11Url: string, milkyRequest: Request) {
    for (const query of ["", `?access_token=${milkyToken}`]) {
        const socket = new WebSocket(ob11Url + query);
        try {
            await expect(
                once(socket, "open", { signal: AbortSignal.timeout(3_000) }),
            ).rejects.toThrow("Unexpected server response: 401");
        } finally {
            socket.terminate();
        }
    }
    for (const query of ["", `?access_token=${ob11Token}`]) {
        const response = await milkyRequest(`/event${query}`, {
            signal: AbortSignal.timeout(3_000),
        });
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: "unauthorized" });
    }
}

async function captureSse(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    harness: Harness,
    frames: string[],
) {
    const decoder = new TextDecoder();
    let pending = "";
    for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        pending += decoder.decode(value, { stream: true });
        const complete = pending.split("\n\n");
        pending = complete.pop() ?? "";
        for (const frame of complete) {
            frames.push(frame);
            harness.recorder.record("wire", "SSE frame received");
        }
    }
}

async function openMilkyStream(
    harness: Harness,
    resources: AsyncDisposableStack,
    request: Request,
) {
    const response = await request(`/event?access_token=${milkyToken}`, {
        signal: AbortSignal.timeout(5_000),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    assert.ok(response.body);
    const reader = response.body.getReader();
    const frames: string[] = [];
    const done = Promise.allSettled([captureSse(reader, harness, frames)]);
    resources.defer(async () => {
        try {
            await reader.cancel();
            const [result] = await done;
            if (result?.status === "rejected") throw result.reason;
        } finally {
            reader.releaseLock();
        }
    });
    return frames;
}

function groupMessage(seq: number, content: string): RawMessage {
    return {
        msgId: String(1_234_567_890_000_000 + seq),
        msgSeq: String(seq),
        msgTime: String(Math.floor(Date.now() / 1000)),
        msgType: 2,
        chatType: ChatType.GROUP,
        peerUid: groupId,
        peerUin: groupId,
        peerName: "Transport test group",
        senderUid: "u_transport_sender",
        senderUin: senderId,
        sendNickName: "Group sender",
        sendType: 0,
        elements: [{ elementType: ElementType.TEXT, textElement: { content } }],
    };
}

function parseJson(frame: string): unknown {
    return JSON.parse(frame);
}

function ob11Events(frames: string[]): unknown[] {
    return frames
        .map(parseJson)
        .filter(
            (event) =>
                !(
                    isRecord(event) &&
                    event["post_type"] === "meta_event" &&
                    event["meta_event_type"] === "lifecycle"
                ),
        );
}

function milkyEvents(frames: string[]): unknown[] {
    return frames.map((frame) => {
        const [event, ...data] = frame.split("\n");
        expect(event).toBe("event: milky_event");
        expect(data.length).toBeGreaterThan(0);
        return parseJson(
            data
                .map((line) => {
                    assert.ok(line.startsWith("data: "));
                    return line.slice(6);
                })
                .join("\n"),
        );
    });
}

function expectedEvents(message: RawMessage, text: string) {
    const segment = { type: "text", data: { text } };
    return {
        ob11: {
            post_type: "message",
            message_type: "group",
            group_id: Number(groupId),
            user_id: Number(senderId),
            message_id: expect.any(Number),
            raw_message: text,
            message: [segment],
        },
        milky: {
            event_type: "message_receive",
            data: {
                message_scene: "group",
                peer_id: Number(groupId),
                sender_id: Number(senderId),
                message_seq: Number(message.msgSeq),
                segments: [segment],
            },
        },
        satori: {
            op: 0,
            body: {
                type: "message-created",
                channel: { id: groupId },
                user: { id: senderId },
                message: { id: message.msgId, content: text },
            },
        },
    };
}

test("one kernel serves authenticated protocol transports and resumes OB11 after a reverse WS disconnect", async () => {
    await using resources = new AsyncDisposableStack();
    await using harness = await createIntegrationHarness();
    attachFailureDump(harness.recorder);
    const reverse = await startReverseServer(harness, resources);
    const [ob11, milky, satori] = await Promise.all([
        harness.startOneBot11({
            token: ob11Token,
            webSocket: true,
            wsReverseUrls: [
                {
                    enabled: true,
                    url: reverse.url,
                    reconnectDelayMs: reconnectDelay,
                    heartbeatInterval: 0,
                    rejectUnauthorized: true,
                },
            ],
        }),
        harness.startMilky({ token: milkyToken, eventModes: ["sse"] }),
        harness.startSatori({ token: satoriToken, webSocket: true }),
    ]);
    assert.ok(ob11.wsUrl && ob11.wsPort && satori.wsUrl && satori.wsPort);
    expect(new Set([ob11.port, ob11.wsPort, milky.port, satori.port, satori.wsPort]).size).toBe(5);
    const selfId = harness.driver.login.uin;
    await Promise.all([
        checkHttpAuth(
            ob11.request,
            "/get_login_info",
            ob11Token,
            { status: "ok", retcode: 0, data: { user_id: Number(selfId) } },
            200,
        ),
        checkHttpAuth(
            milky.request,
            "/api/get_login_info",
            milkyToken,
            { status: "ok", retcode: 0, data: { uin: Number(selfId) } },
            200,
        ),
        checkHttpAuth(
            satori.request,
            "/v1/login.get",
            satoriToken,
            { platform: "qq", user: { id: selfId } },
            401,
        ),
        checkSatoriWsRejection(harness, resources, satori.wsUrl),
        checkEventAuth(ob11.wsUrl, milky.request),
    ]);

    const [forward, satoriClient, unidentified, sse] = await Promise.all([
        openSocket(harness, resources, `${ob11.wsUrl}?access_token=${ob11Token}`),
        openSocket(harness, resources, satori.wsUrl),
        openSocket(harness, resources, satori.wsUrl),
        openMilkyStream(harness, resources, milky.request),
    ]);
    satoriClient.socket.send(JSON.stringify({ op: 3, body: { token: satoriToken } }));
    await harness.waitFor(() => satoriClient.frames.length > 0, 3_000);
    const ready = satoriClient.frames.shift();
    assert.ok(ready);
    expect(parseJson(ready)).toMatchObject({ op: 4, body: { logins: [{ user: { id: selfId } }] } });
    expect(reverse.connections).toHaveLength(1);
    const [initial] = reverse.connections;
    assert.ok(initial);
    expect(initial).toMatchObject({ authorization: `Bearer ${ob11Token}`, selfId });

    const firstText = "before the reverse socket closes";
    const first = groupMessage(41, firstText);
    harness.driver.emitRecvMsg([first]);
    await harness.waitFor(
        () =>
            ob11Events(forward.frames).length > 0 &&
            ob11Events(initial.frames).length > 0 &&
            sse.length > 0 &&
            satoriClient.frames.length > 0,
        3_000,
    );
    const disconnected = once(initial.socket, "close", { signal: AbortSignal.timeout(3_000) });
    initial.socket.close(1000, "test disconnect");
    await disconnected;
    await harness.waitFor(() => reverse.connections.length >= 2, 3_000);
    const reconnected = reverse.connections[1];
    assert.ok(reconnected);
    expect(reconnected).toMatchObject({ authorization: `Bearer ${ob11Token}`, selfId });

    // A round trip confirms the replacement connection can receive frames in both directions.
    reconnected.socket.send(JSON.stringify({ action: "get_login_info", echo: "after-reconnect" }));
    await harness.waitFor(() => reconnected.frames.length > 0, 3_000);
    const reply = reconnected.frames.shift();
    assert.ok(reply);
    expect(parseJson(reply)).toMatchObject({
        echo: "after-reconnect",
        status: "ok",
        data: { user_id: Number(selfId) },
    });

    const secondText = "after the reverse socket reconnects";
    const second = groupMessage(42, secondText);
    harness.driver.emitRecvMsg([second]);
    await harness.waitFor(
        () =>
            ob11Events(forward.frames).length >= 2 &&
            ob11Events(reconnected.frames).length > 0 &&
            sse.length >= 2 &&
            satoriClient.frames.length >= 2,
        3_000,
    );
    const before = expectedEvents(first, firstText);
    const after = expectedEvents(second, secondText);
    expect(ob11Events(forward.frames)).toMatchObject([before.ob11, after.ob11]);
    expect(ob11Events(initial.frames)).toMatchObject([before.ob11]);
    expect(ob11Events(reconnected.frames)).toMatchObject([after.ob11]);
    expect(milkyEvents(sse)).toMatchObject([before.milky, after.milky]);
    expect(satoriClient.frames.map(parseJson)).toMatchObject([before.satori, after.satori]);
    expect(unidentified.frames).toEqual([]);

    const stopped = once(reconnected.socket, "close", { signal: AbortSignal.timeout(3_000) });
    await Promise.all([harness.dispose(), stopped]);
    await delay(reconnectDelay * 5);
    expect(reverse.connections).toHaveLength(2);
});
