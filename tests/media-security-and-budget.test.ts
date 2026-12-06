import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { link, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { OB11MessageSegment } from "@napuketto/adapter/onebot11";
import { ChatType, ElementType, type SendMessageElement } from "@napuketto/kernel";
import { expect, test } from "vitest";
import { z } from "zod";
import type { FakeNativeDriver } from "./harness/fake-native.js";
import { attachFailureDump } from "./harness/flight-recorder.js";
import { pngFixture, silkFixture } from "./harness/media-fixtures.js";
import { createIntegrationHarness } from "./harness/runtime-harness.js";

const groupId = 20000;
const sentMessage = z.object({
    status: z.literal("ok"),
    retcode: z.literal(0),
    data: z.object({ message_id: z.int32().positive() }),
});
const deniedPath = "本地媒体路径未授权或文件不可用";
const largePng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAwAAAAICAAAAADoj0EtAAAAc0lEQVR4nAFoAJf/ABDb9wdp7PuOUhH6pwAmf7gW10e1w9eRhukAWZu5ROl64cAWAnhEAGObu3qg5t/wIaZQcgDTehIQ/pokKUzEv0wAOTHiVWGy3dTkfYxJAFs9iOmaVFla9bGn3gByAhapo3wohuXPUceA5DMx6UPFuwAAAABJRU5ErkJggg==",
    "base64",
);

type Harness = Awaited<ReturnType<typeof createIntegrationHarness>>;
type Ob11Request = Awaited<ReturnType<Harness["startOneBot11"]>>["request"];

async function sendGroup(request: Ob11Request, ...message: OB11MessageSegment[]): Promise<unknown> {
    const response = await request("/send_group_msg", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ group_id: groupId, message }),
    });
    expect(response.status).toBe(200);
    return await response.json();
}

function image(file: string): OB11MessageSegment {
    return { type: "image", data: { file } };
}

function base64Uri(bytes: Buffer): string {
    return `base64://${bytes.toString("base64")}`;
}

function md5(bytes: Buffer): string {
    return createHash("md5").update(bytes).digest("hex");
}

function sendCalls(driver: FakeNativeDriver) {
    return driver.calls.filter(({ method }) => method === "msg.sendMsg");
}

async function assertCopied(
    driver: FakeNativeDriver,
    path: string,
    bytes: Buffer,
): Promise<string> {
    expect(relative(driver.qqDataDir, path).split(sep)[0]).toBe("media");
    const copy = driver.calls.find(
        ({ method, args }) => method === "util.copyFile" && args[1] === path,
    );
    const source = copy?.args[0];
    assert.ok(typeof source === "string", "native copyFile must have staged this path");
    expect(await readFile(path)).toEqual(bytes);
    return source;
}

function expectFailure(body: unknown, retcode: number, message: string | RegExp): void {
    expect(body).toMatchObject({
        status: "failed",
        retcode,
        data: null,
        message: typeof message === "string" ? message : expect.stringMatching(message),
    });
}

test("OB11 sends base64 PNG and SILK as complete native media elements", async () => {
    await using harness = await createIntegrationHarness();
    attachFailureDump(harness.recorder);
    const { driver } = harness;
    const { request } = await harness.startOneBot11();

    sentMessage.parse(
        await sendGroup(request, image(base64Uri(pngFixture)), {
            type: "record",
            data: { file: base64Uri(silkFixture) },
        }),
    );
    const [sent] = driver.messages.values();
    const picPath = sent?.elements[0]?.picElement?.sourcePath;
    const pttPath = sent?.elements[1]?.pttElement?.filePath;
    assert.ok(picPath && pttPath);
    expect(extname(picPath)).toBe(".png");
    const expected = [
        {
            elementType: ElementType.PIC,
            elementId: "",
            picElement: {
                md5HexStr: md5(pngFixture),
                fileSize: String(pngFixture.length),
                picWidth: 3,
                picHeight: 2,
                fileName: basename(picPath),
                sourcePath: picPath,
                original: true,
                picType: 1001,
                picSubType: 0,
                fileUuid: "",
                fileSubId: "",
                thumbFileSize: 0,
                summary: "",
            },
        },
        {
            elementType: ElementType.PTT,
            elementId: "",
            pttElement: {
                fileName: basename(pttPath),
                filePath: pttPath,
                md5HexStr: md5(silkFixture),
                fileSize: String(silkFixture.length),
                duration: 2,
                formatType: 1,
                voiceType: 1,
                voiceChangeType: 0,
                canConvert2Text: true,
                waveAmplitudes: [0, 18, 9, 23, 16, 17, 16, 15, 44, 17, 24, 20, 14, 15, 17],
                fileSubId: "",
                playState: 1,
                autoConvertText: 0,
                storeID: 0,
                otherBusinessInfo: { aiVoiceType: 0 },
            },
        },
    ] satisfies SendMessageElement[];
    const calls = sendCalls(driver);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args[1]).toMatchObject({ chatType: ChatType.GROUP, peerUid: String(groupId) });
    expect(calls[0]?.args[2]).toEqual(expected);
    await assertCopied(driver, picPath, pngFixture);
    await assertCopied(driver, pttPath, silkFixture);
});

test("OB11 accepts an authorized file URI and its same-owner hard link", async () => {
    await using harness = await createIntegrationHarness();
    attachFailureDump(harness.recorder);
    const root = join(harness.tmpDir, "allowed media");
    const original = join(root, "original.png");
    const alias = join(root, "hard link.png");
    await mkdir(root);
    await writeFile(original, pngFixture);
    await link(original, alias);
    expect((await stat(alias)).nlink).toBe(2);
    const { request } = await harness.startOneBot11({ media: { localMediaRoots: [root] } });

    sentMessage.parse(
        await sendGroup(
            request,
            image(pathToFileURL(original).href),
            image(pathToFileURL(alias).href),
        ),
    );
    expect(sendCalls(harness.driver)).toHaveLength(1);
    const [sent] = harness.driver.messages.values();
    expect(sent?.elements).toHaveLength(2);
    for (const [index, file] of [original, alias].entries()) {
        const pic = sent?.elements[index]?.picElement;
        assert.ok(pic?.sourcePath);
        expect(pic).toMatchObject({ fileName: basename(file), md5HexStr: md5(pngFixture) });
        const staged = await assertCopied(harness.driver, pic.sourcePath, pngFixture);
        expect(staged).not.toBe(file);
    }
});

test("OB11 rejects an out-of-root file and an in-root directory before native send", async () => {
    await using harness = await createIntegrationHarness();
    attachFailureDump(harness.recorder);
    const root = join(harness.tmpDir, "allowed");
    const directory = join(root, "directory.png");
    const outside = join(harness.tmpDir, "allowed-outside.png");
    await mkdir(directory, { recursive: true });
    await writeFile(outside, pngFixture);
    const { request } = await harness.startOneBot11({ media: { localMediaRoots: [root] } });

    expectFailure(await sendGroup(request, image(pathToFileURL(outside).href)), 105, deniedPath);
    expectFailure(
        await sendGroup(request, image(pathToFileURL(directory).href)),
        105,
        "本地媒体不是普通文件",
    );
    expect(sendCalls(harness.driver)).toEqual([]);
});

test("OB11 rejects a file symlink that escapes the media root", async ({ skip }) => {
    await using harness = await createIntegrationHarness();
    attachFailureDump(harness.recorder);
    const root = join(harness.tmpDir, "allowed");
    const outside = join(harness.tmpDir, "outside.png");
    const symlinkPath = join(root, "escape.png");
    await mkdir(root);
    await writeFile(outside, pngFixture);
    try {
        await symlink(outside, symlinkPath, "file");
    } catch (error) {
        if (
            process.platform === "win32" &&
            error instanceof Error &&
            "code" in error &&
            error.code === "EPERM"
        ) {
            skip("Windows requires permission to create file symlinks (EPERM)");
        }
        throw error;
    }
    const { request } = await harness.startOneBot11({ media: { localMediaRoots: [root] } });

    expectFailure(
        await sendGroup(request, image(pathToFileURL(symlinkPath).href)),
        105,
        deniedPath,
    );
    expect(sendCalls(harness.driver)).toEqual([]);
});

async function expectNoTemporaryEntries(cacheRoot: string): Promise<void> {
    const entries = await readdir(cacheRoot);
    // Other processes can share this account's cache. Scope the check to this test worker.
    expect(entries.filter((entry) => entry.startsWith(`entry-${process.pid}-`))).toEqual([]);
}

test("OB11 enforces public downloads and rolls back compat downloads that exceed message budgets", async () => {
    await using harness = await createIntegrationHarness();
    attachFailureDump(harness.recorder);
    const hits: string[] = [];
    await using server = createServer((req, res) => {
        const path = req.url ?? "";
        hits.push(path);
        const bytes = path === "/large.png" ? largePng : pngFixture;
        res.setHeader("content-type", "image/png");
        res.write(bytes.subarray(0, 32));
        res.end(bytes.subarray(32));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}`;
    const small = image(`${url}/small.png`);
    const large = image(`${url}/large.png`);

    const publicOb11 = await harness.startOneBot11();
    expectFailure(await sendGroup(publicOb11.request, small), 100, /公网下载策略拒绝目标地址/);
    expect(hits).toEqual([]);
    expect(sendCalls(harness.driver)).toEqual([]);

    const maxBytes = 2 * pngFixture.length - 1;
    const compat = await harness.startOneBot11({
        media: { outboundPolicy: "compat", messageBudget: { maxItems: 2, maxBytes } },
    });
    sentMessage.parse(await sendGroup(compat.request, small));
    expect(hits.splice(0)).toEqual(["/small.png"]);
    const [sent] = harness.driver.messages.values();
    const copy = sent?.elements[0]?.picElement?.sourcePath;
    assert.ok(copy);
    const staged = await assertCopied(harness.driver, copy, pngFixture);
    expect(basename(dirname(staged))).toMatch(new RegExp(`^entry-${process.pid}-`));
    const cacheRoot = dirname(dirname(staged));
    await expectNoTemporaryEntries(cacheRoot);

    expectFailure(await sendGroup(compat.request, small, small, small), 105, "消息媒体项数超过 2");
    expect(hits.splice(0)).toEqual([]);
    await expectNoTemporaryEntries(cacheRoot);

    expectFailure(
        await sendGroup(compat.request, large),
        105,
        `文件超过大小上限（>${maxBytes} 字节）`,
    );
    expect(hits.splice(0)).toEqual(["/large.png"]);
    await expectNoTemporaryEntries(cacheRoot);

    expectFailure(
        await sendGroup(compat.request, small, small),
        105,
        `文件超过大小上限（>${maxBytes - pngFixture.length} 字节）`,
    );
    expect(hits).toEqual(["/small.png", "/small.png"]);
    await expectNoTemporaryEntries(cacheRoot);
    expect(sendCalls(harness.driver)).toHaveLength(1);
});
