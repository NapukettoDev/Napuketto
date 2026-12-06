import assert from "node:assert/strict";
import { on, once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
    ChatType,
    ElementType,
    isRecord,
    type RawElement,
    type RawMessage,
} from "@napuketto/kernel";
import { expect, test } from "vitest";
import { z } from "zod";
import { attachFailureDump } from "./harness/flight-recorder.js";
import { pngFixture, silkFixture } from "./harness/media-fixtures.js";
import { createIntegrationHarness } from "./harness/runtime-harness.js";

const groupId = 20000;
const groupMediaEvent = z.object({
    post_type: z.literal("message"),
    message_type: z.literal("group"),
    group_id: z.literal(groupId),
    message: z.tuple([
        z.object({
            type: z.enum(["image", "record"]),
            data: z.object({ file: z.string().min(1) }),
        }),
    ]),
});
const mediaExport = z.object({
    status: z.literal("ok"),
    retcode: z.literal(0),
    data: z.object({ file: z.string().min(1), file_size: z.string(), file_name: z.string() }),
});

function inboundGroupMessage(element: RawElement): RawMessage {
    return {
        msgId: "123456789000001",
        msgSeq: "41",
        msgTime: String(Math.floor(Date.now() / 1000)),
        msgType: 2,
        chatType: ChatType.GROUP,
        peerUid: String(groupId),
        peerUin: String(groupId),
        senderUid: "u_inbound_sender",
        senderUin: "10001",
        peerName: "Media integration group",
        sendNickName: "Inbound sender",
        sendType: 0,
        elements: [element],
    };
}

async function readMediaSegment(
    socket: WebSocket,
): Promise<z.infer<typeof groupMediaEvent>["message"][0]> {
    for await (const [frame] of on(socket, "message", {
        signal: AbortSignal.timeout(3_000),
        close: ["close"],
    })) {
        assert.ok(frame instanceof MessageEvent);
        const payload: unknown = JSON.parse(z.string().parse(frame.data));
        if (isRecord(payload) && payload["post_type"] === "message") {
            return groupMediaEvent.parse(payload).message[0];
        }
    }
    throw new Error("OB11 WebSocket closed before sending a group message");
}

async function receiveMedia(wsUrl: string | undefined, emit: () => void | Promise<void>) {
    assert.ok(wsUrl);
    const socket = new WebSocket(wsUrl);
    try {
        await once(socket, "open", { signal: AbortSignal.timeout(3_000) });
        const [segment] = await Promise.all([readMediaSegment(socket), emit()]);
        return segment;
    } finally {
        socket.close();
    }
}

async function assertSnapshot(response: Response, tmpDir: string, original: string, bytes: Buffer) {
    expect(response.status).toBe(200);
    const { data } = mediaExport.parse(await response.json());
    expect(data.file_size).toBe(String(bytes.length));
    expect(data.file_name).toBe(basename(original));
    expect(extname(data.file)).toBe(extname(original));

    const root = await realpath(join(tmpDir, "onebot11"));
    const snapshot = await realpath(data.file);
    const location = relative(root, snapshot);
    expect(isAbsolute(location)).toBe(false);
    expect(location.split(sep)[0]).toMatch(/^\.napuketto-media-/);
    expect((await stat(snapshot)).size).toBe(bytes.length);
    await writeFile(original, "");
    expect(await readFile(snapshot)).toEqual(bytes);
}

test("OB11 preserves a late-arriving inbound PNG and exports it by its indexed file identifier", async () => {
    await using harness = await createIntegrationHarness();
    attachFailureDump(harness.recorder);
    const { request, wsUrl } = await harness.startOneBot11({ webSocket: true });
    const sourcePath = join(harness.driver.qqDataDir, "delayed.png");
    const message = inboundGroupMessage({
        elementType: ElementType.PIC,
        elementId: "1",
        picElement: {
            sourcePath,
            fileName: basename(sourcePath),
            fileSize: String(pngFixture.length),
            picWidth: 3,
            picHeight: 2,
        },
    });

    const filePresentOnDispatch: boolean[] = [];
    const off = harness.runtime.msgChannel.on("Msg/onRecvMsg", () => {
        filePresentOnDispatch.push(existsSync(sourcePath));
    });
    try {
        const segment = await receiveMedia(wsUrl, async () => {
            expect(existsSync(sourcePath)).toBe(false);
            harness.driver.emitRecvMsg([message]);
            await delay(50);
            await writeFile(sourcePath, pngFixture);
        });
        expect(filePresentOnDispatch).toEqual([true]);
        expect(segment).toEqual({ type: "image", data: { file: sourcePath } });

        const query = new URLSearchParams({ file: segment.data.file });
        await assertSnapshot(
            await request(`/get_image?${query}`),
            harness.tmpDir,
            sourcePath,
            pngFixture,
        );
    } finally {
        off();
    }
});

test("OB11 indexes an inbound SILK record and exports an intact snapshot in its original format", async () => {
    await using harness = await createIntegrationHarness();
    attachFailureDump(harness.recorder);
    const { request, wsUrl } = await harness.startOneBot11({ webSocket: true });
    const filePath = join(harness.driver.qqDataDir, "received.silk");
    await writeFile(filePath, silkFixture);
    const message = inboundGroupMessage({
        elementType: ElementType.PTT,
        elementId: "1",
        pttElement: {
            filePath,
            fileName: basename(filePath),
            fileSize: String(silkFixture.length),
            duration: 2,
        },
    });

    const segment = await receiveMedia(wsUrl, () => harness.driver.emitRecvMsg([message]));
    expect(segment).toEqual({ type: "record", data: { file: filePath } });
    const query = new URLSearchParams({ file: segment.data.file, out_format: "silk" });
    await assertSnapshot(
        await request(`/get_record?${query}`),
        harness.tmpDir,
        filePath,
        silkFixture,
    );
});
