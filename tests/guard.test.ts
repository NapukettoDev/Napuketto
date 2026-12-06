import assert from "node:assert/strict";
import { glob, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { attachFailureDump } from "./harness/flight-recorder.js";
import { createIntegrationHarness } from "./harness/runtime-harness.js";

const testRoot = fileURLToPath(new URL("./", import.meta.url));
const internalMock =
    /\bvi\s*\.\s*(?:mock|doMock)\s*\(\s*(?:import\s*\(\s*)?["'`](?:@napuketto\/|(?:\.\.\/)+(?:apps|packages)\/)/;
const bareSkip = /\b(?:test|it|describe)\s*\.\s*skip\b/;

test("integration tests use real workspace packages and do not silently skip tests", async () => {
    const violations: string[] = [];
    for await (const file of glob("**/*.ts", { cwd: testRoot })) {
        const source = await readFile(join(testRoot, file), "utf8");
        for (const [rule, pattern] of [
            ["workspace mock", internalMock],
            ["unconditional skip", bareSkip],
        ] as const) {
            const violation = pattern.exec(source);
            if (violation) {
                const line = source.slice(0, violation.index).split("\n").length;
                violations.push(`${file}:${line}: ${rule}`);
            }
        }
    }
    expect(violations).toEqual([]);
});

test("OB11 returns the login identity over HTTP and releases native listeners", async () => {
    await using harness = await createIntegrationHarness();
    attachFailureDump(harness.recorder);
    const { request } = await harness.startOneBot11();
    expect(harness.driver.activeListenerCount()).toBeGreaterThan(0);

    const response = await request("/get_login_info");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
        status: "ok",
        retcode: 0,
        data: { user_id: 10000, nickname: "Fake Native" },
    });

    await harness.dispose();
    expect(harness.driver.activeListenerCount()).toBe(0);
});

test("OB11 copies an image and confirms the send through the native event", async () => {
    await using harness = await createIntegrationHarness({ sendResult: 5 });
    attachFailureDump(harness.recorder);
    const { request } = await harness.startOneBot11({
        media: { localMediaRoots: [harness.tmpDir] },
    });
    const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1ioAAAAASUVORK5CYII=",
        "base64",
    );
    const fixture = join(harness.tmpDir, "image.png");
    await writeFile(fixture, png);
    const response = await request("/send_group_msg", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            group_id: 20000,
            message: [{ type: "image", data: { file: pathToFileURL(fixture).href } }],
        }),
    });
    const body: unknown = await response.json();
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ status: "ok", retcode: 0 });

    const [message] = harness.driver.messages.values();
    expect(message).toMatchObject({ peerUid: "20000", sendStatus: 2 });
    expect(message?.guildId).toBeTruthy();
    expect(message?.msgId).not.toBe(message?.guildId);
    const copy = message?.elements[0]?.picElement?.sourcePath;
    assert.ok(copy);
    expect(relative(harness.driver.qqDataDir, copy).split(/[\\/]/)[0]).toBe("media");
    expect(await readFile(copy)).toEqual(png);
});
