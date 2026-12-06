import assert from "node:assert/strict";
import { on, once } from "node:events";
import {
    ChatType,
    ElementType,
    isRecord,
    NTGroupMemberRole,
    type RawElement,
    type RawMessage,
} from "@napuketto/kernel";
import { expect, test } from "vitest";
import { z } from "zod";
import { attachFailureDump } from "./harness/flight-recorder.js";
import { createIntegrationHarness } from "./harness/runtime-harness.js";

const groupId = 20010;
const sender = {
    uid: "u_inbound_admin",
    uin: "10010",
    nick: "Group admin",
    role: NTGroupMemberRole.ADMIN,
};
const originalSender = { uid: "u_quoted_author", uin: "10011", nick: "Quoted author" };
const segmentSchema = z.object({ type: z.string(), data: z.unknown() });
const ob11Message = z.object({
    post_type: z.literal("message"),
    message_type: z.literal("group"),
    group_id: z.literal(groupId),
    message_id: z.number().int(),
    message: z.array(segmentSchema),
    raw_message: z.string(),
    sender: z.object({
        role: z.enum(["owner", "admin", "member"]),
        nickname: z.string(),
        user_id: z.number().nullable(),
    }),
});
const milkyMessage = z.object({
    event_type: z.literal("message_receive"),
    data: z.object({
        message_scene: z.literal("group"),
        peer_id: z.literal(groupId),
        message_seq: z.number().int(),
        sender_id: z.number().nullable(),
        segments: z.array(segmentSchema),
        group_member: z.object({ role: z.enum(["owner", "admin", "member"]) }),
    }),
});
const satoriMessage = z.object({
    op: z.literal(0),
    body: z.object({
        type: z.literal("message-created"),
        channel: z.object({ id: z.literal(String(groupId)) }),
        message: z.object({ id: z.string(), content: z.string() }),
        user: z.object({ id: z.string() }),
    }),
});
const ob11ReplyId = z.object({
    type: z.literal("reply"),
    data: z.object({ id: z.string().regex(/^[1-9]\d*$/) }),
});

function textElement(content: string): RawElement {
    return { elementType: ElementType.TEXT, textElement: { content } };
}

function textSegment(text: string) {
    return { type: "text", data: { text } };
}

function groupMessage(seq: number, elements: RawElement[]): RawMessage {
    return {
        msgId: String(1_234_567_890_000_000 + seq),
        msgSeq: String(seq),
        msgTime: String(Math.floor(Date.now() / 1000)),
        msgType: 2,
        chatType: ChatType.GROUP,
        peerUid: String(groupId),
        peerUin: String(groupId),
        peerName: "Inbound integration group",
        senderUid: sender.uid,
        senderUin: sender.uin,
        sendNickName: sender.nick,
        sendType: 0,
        elements,
    };
}

function inboundHarness() {
    return createIntegrationHarness({
        coldCache: true,
        seed(driver) {
            const groupCode = String(groupId);
            driver.groups.set(groupCode, {
                groupCode,
                groupName: "Inbound integration group",
                memberCount: 2,
                maxMember: 100,
            });
            driver.groupMembers.set(
                groupCode,
                new Map([
                    [sender.uid, sender],
                    [originalSender.uid, originalSender],
                ]),
            );
        },
    });
}

async function openSocket(resources: DisposableStack, url: string | undefined): Promise<WebSocket> {
    assert.ok(url);
    const socket = new WebSocket(url);
    resources.defer(() => socket.close());
    await once(socket, "open", { signal: AbortSignal.timeout(3_000) });
    return socket;
}

function parseWsFrame(frame: unknown): unknown {
    assert.ok(frame instanceof MessageEvent);
    return JSON.parse(z.string().parse(frame.data));
}

async function* wsFrames(socket: WebSocket): AsyncGenerator<unknown> {
    for await (const [frame] of on(socket, "message", {
        signal: AbortSignal.timeout(3_000),
        close: ["close"],
    })) {
        yield parseWsFrame(frame);
    }
}

async function* sseFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return;
            pending += decoder.decode(value, { stream: true });
            const frames = pending.split("\n\n");
            pending = frames.pop() ?? "";
            for (const frame of frames) {
                const lines = frame.split("\n");
                if (lines.includes("event: milky_event")) {
                    const data = lines
                        .filter((line) => line.startsWith("data: "))
                        .map((line) => line.slice(6));
                    yield JSON.parse(data.join("\n"));
                }
            }
        }
    } finally {
        reader.releaseLock();
    }
}

async function collect<T>(
    frames: AsyncIterable<unknown>,
    isMessage: (frame: unknown) => boolean,
    schema: z.ZodType<T>,
    count: number,
): Promise<T[]> {
    const messages: T[] = [];
    for await (const frame of frames) {
        if (!isMessage(frame)) continue;
        messages.push(schema.parse(frame));
        if (messages.length === count) return messages;
    }
    throw new Error(`Transport closed after ${messages.length} of ${count} group messages`);
}

const isOb11Message = (frame: unknown) => isRecord(frame) && frame["post_type"] === "message";
const isMilkyMessage = (frame: unknown) =>
    isRecord(frame) && frame["event_type"] === "message_receive";
const isSatoriMessage = (frame: unknown) =>
    isRecord(frame) &&
    frame["op"] === 0 &&
    isRecord(frame["body"]) &&
    frame["body"]["type"] === "message-created";

async function openLiveClients(
    harness: Awaited<ReturnType<typeof inboundHarness>>,
    resources: DisposableStack,
) {
    const ob11 = await harness.startOneBot11({ webSocket: true });
    const milky = await harness.startMilky({ eventModes: ["sse"] });
    const satori = await harness.startSatori({ webSocket: true });
    const ob11Socket = await openSocket(resources, ob11.wsUrl);
    const satoriSocket = await openSocket(resources, satori.wsUrl);
    const ready = once(satoriSocket, "message", { signal: AbortSignal.timeout(3_000) });
    satoriSocket.send(JSON.stringify({ op: 3, body: {} }));
    const [frame] = await ready;
    expect(parseWsFrame(frame)).toMatchObject({ op: 4, body: { logins: [expect.anything()] } });

    const abort = new AbortController();
    resources.defer(() => abort.abort());
    const response = await milky.request("/event", {
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(4_000)]),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const stream = response.body;
    assert.ok(stream);
    return {
        read: (count: number) =>
            Promise.all([
                collect(wsFrames(ob11Socket), isOb11Message, ob11Message, count),
                collect(sseFrames(stream), isMilkyMessage, milkyMessage, count),
                collect(wsFrames(satoriSocket), isSatoriMessage, satoriMessage, count),
            ]),
    };
}

const quotedText = "Original message";
const responseText = "Reply message";

function originalMessage(): RawMessage {
    return {
        ...groupMessage(41, [textElement(quotedText)]),
        senderUid: originalSender.uid,
        senderUin: originalSender.uin,
        sendNickName: originalSender.nick,
    };
}

test.each([
    { label: "string zero", value: "0" },
    { label: "numeric zero", value: 0 },
    { label: "empty string", value: "" },
])("restores the quoted message on all event transports for $label", async ({ value }) => {
    await using harness = await inboundHarness();
    attachFailureDump(harness.recorder);
    using resources = new DisposableStack();
    const clients = await openLiveClients(harness, resources);
    const original = originalMessage();
    const decoy = groupMessage(40, [textElement("Unrelated quote record")]);
    harness.driver.messages.set(original.msgId, original);

    const originalEvents = clients.read(1);
    harness.driver.emitRecvMsg([original]);
    const [[originalOb11], [originalMilky], [originalSatori]] = await originalEvents;
    assert.ok(originalOb11 && originalMilky && originalSatori);
    expect(originalOb11.message).toEqual([textSegment(quotedText)]);
    expect(originalMilky.data.segments).toEqual([textSegment(quotedText)]);
    expect(originalSatori.body.message).toEqual({ id: original.msgId, content: quotedText });

    const reply = { replayMsgSeq: original.msgSeq, sourceMsgIdInRecords: null };
    const incoming = { ...groupMessage(42, []), records: [decoy, original] };
    const replyEvents = clients.read(1);
    if (typeof value === "number") {
        harness.driver.emitRawRecvMsg([
            {
                ...incoming,
                elements: [
                    {
                        elementType: ElementType.REPLY,
                        replyElement: { ...reply, replayMsgId: value },
                    },
                    textElement(responseText),
                ],
            },
        ]);
    } else {
        incoming.elements = [
            { elementType: ElementType.REPLY, replyElement: { ...reply, replayMsgId: value } },
            textElement(responseText),
        ];
        harness.driver.emitRecvMsg([incoming]);
    }
    const [[ob11], [milky], [satori]] = await replyEvents;
    expect(ob11).toMatchObject({
        sender: { role: "admin" },
        message: [
            { type: "reply", data: { id: String(originalOb11.message_id) } },
            textSegment(responseText),
        ],
    });
    expect(milky?.data.segments).toEqual([
        {
            type: "reply",
            data: {
                message_seq: Number(original.msgSeq),
                sender_id: Number(original.senderUin),
                sender_name: null,
                time: Number(original.msgTime),
                segments: [],
            },
        },
        textSegment(responseText),
    ]);
    expect(satori?.body.message).toEqual({
        id: incoming.msgId,
        content: `<quote id="${original.msgId}"/>${responseText}`,
    });
});

test("OB11 resolves a sequence-only reply through native history and can retrieve its target", async () => {
    await using harness = await inboundHarness();
    attachFailureDump(harness.recorder);
    using resources = new DisposableStack();
    const { request, wsUrl } = await harness.startOneBot11({ webSocket: true });
    const socket = await openSocket(resources, wsUrl);
    const original = originalMessage();
    const decoy = groupMessage(40, [textElement("Other native history")]);
    harness.driver.messages.set(original.msgId, original);
    harness.driver.messages.set(decoy.msgId, decoy);

    const events = collect(wsFrames(socket), isOb11Message, ob11Message, 1);
    harness.driver.emitRecvMsg([
        groupMessage(42, [
            {
                elementType: ElementType.REPLY,
                replyElement: { replayMsgId: "0", replayMsgSeq: original.msgSeq },
            },
            textElement(responseText),
        ]),
    ]);
    const [event] = await events;
    assert.ok(event);
    const {
        data: { id },
    } = ob11ReplyId.parse(event.message[0]);
    expect(event.message[1]).toEqual(textSegment(responseText));
    expect(Number(id)).not.toBe(event.message_id);
    const response = await request(`/get_msg?message_id=${id}`, {
        signal: AbortSignal.timeout(3_000),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
        status: "ok",
        retcode: 0,
        data: {
            message_id: Number(id),
            message_seq: Number(original.msgSeq),
            sender: { user_id: Number(original.senderUin) },
            message: [textSegment(quotedText)],
        },
    });
});

test("missing senderUin, embedded nulls and an unknown element leave all event transports running", async () => {
    await using harness = await inboundHarness();
    attachFailureDump(harness.recorder);
    using resources = new DisposableStack();
    const clients = await openLiveClients(harness, resources);
    const partialText = "Text alongside an unknown element";
    const followupText = "Normal message after the malformed payload";
    const { senderUin: _omitted, ...malformed } = groupMessage(51, [
        { elementType: ElementType.ARK, arkElement: null },
        { elementType: 65_535, grayTipElement: null, fileElement: null },
        {
            elementType: ElementType.TEXT,
            textElement: { content: partialText, atType: null, atNtUid: null },
        },
    ]);
    const followup = groupMessage(52, [textElement(followupText)]);

    const events = clients.read(2);
    expect(() => {
        harness.driver.emitRawRecvMsg([{ ...malformed, records: null, sendMemberName: null }]);
        harness.driver.emitRecvMsg([followup]);
    }).not.toThrow();
    const [ob11, milky, satori] = await events;
    expect(ob11).toEqual(
        expect.arrayContaining([
            expect.objectContaining({ message: [textSegment(partialText)] }),
            expect.objectContaining({
                raw_message: followupText,
                message: [textSegment(followupText)],
                sender: { role: "admin", nickname: sender.nick, user_id: Number(sender.uin) },
            }),
        ]),
    );
    expect(milky.map(({ data }) => data)).toEqual(
        expect.arrayContaining([
            expect.objectContaining({ message_seq: 51, segments: [textSegment(partialText)] }),
            expect.objectContaining({
                message_seq: 52,
                sender_id: Number(sender.uin),
                segments: [textSegment(followupText)],
                group_member: { role: "admin" },
            }),
        ]),
    );
    expect(satori.map(({ body }) => body)).toEqual(
        expect.arrayContaining([
            expect.objectContaining({ message: { id: malformed.msgId, content: partialText } }),
            expect.objectContaining({
                message: { id: followup.msgId, content: followupText },
                user: { id: sender.uin },
            }),
        ]),
    );
    expect(harness.recorder.format()).not.toMatch(/TypeError|\[channel\] \S+\/error/);
});
