import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const selfHost = fileURLToPath(new URL("../../../dist/host/self-host.cjs", import.meta.url));
const kernel = fileURLToPath(new URL("../../../../kernel/dist/index.mjs", import.meta.url));
const adapter = fileURLToPath(new URL("../../../../adapter/dist/index.mjs", import.meta.url));
const network = fileURLToPath(new URL("../../../../network/dist/index.mjs", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/wrapper.cjs", import.meta.url));

async function runHost(
    t,
    {
        configEnv = {},
        fail = "",
        oldKernel = false,
        diagnostics = false,
        probe = false,
        qrOnly = false,
        uin,
        switchAccount = false,
        reuseRoot,
        fixtureQrUin,
    } = {},
) {
    const root = reuseRoot ?? (await mkdtemp(join(tmpdir(), "napuketto-host-")));
    const cfg = join(root, "account");
    const traceFile = join(root, "trace");
    const wrapper = join(root, "wrapper.node");
    const addon = process.env.HOST_TEST_ADDON;
    if (!reuseRoot) {
        await mkdir(cfg);
        t.after(() => rm(root, { recursive: true, force: true }));
    }
    await writeFile(traceFile, "");
    const quaPlatform = process.platform === "win32" ? "WIN" : "LNX";
    await writeFile(
        join(root, "major.node"),
        `QQAppId/123456789\0V1_${quaPlatform}_NQ_9.9.37_12345_GW_B\0`,
    );
    if (addon) await copyFile(addon, wrapper);
    if (oldKernel) await writeFile(join(root, "old.mjs"), "export class NapukettoCore {}");
    const inherited = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !/^NAPUKETTO_/i.test(key)),
    );
    const child = spawn(process.execPath, ["--require", fixture, selfHost], {
        cwd: root,
        env: {
            ...inherited,
            ...configEnv,
            HOST_TEST_TRACE: traceFile,
            HOST_TEST_FAIL: fail,
            HOST_TEST_QR_UIN: fixtureQrUin ?? "10000",
            HOST_TEST_REAL_DLOPEN: addon ? "1" : "",
            NAPUKETTO_IPC: "1",
            NAPUKETTO_PROBE: probe ? "1" : "0",
            NAPUKETTO_DIAG: diagnostics ? "1" : "0",
            NAPUKETTO_CFG_DIR: cfg,
            NAPUKETTO_DATA_ROOT: root,
            NAPUKETTO_SANDBOX_ROOT: root,
            NAPUKETTO_WRAPPER_PATH: wrapper,
            NAPUKETTO_ADAPTER_ENTRY: adapter,
            NAPUKETTO_NETWORK_ENTRY: network,
            NAPUKETTO_KERNEL_ENTRY: oldKernel ? join(root, "old.mjs") : kernel,
            NAPUKETTO_QQ_VERSION: "9.9.37-12345",
            ...(qrOnly ? { NAPUKETTO_QR_ONLY: "1" } : {}),
            ...(uin ? { NAPUKETTO_QUICK_UIN: uin } : {}),
        },
        stdio: ["pipe", "pipe", "pipe"],
    });
    const frames = [];
    const errors = [];
    child.stderr.on("data", (chunk) => errors.push(String(chunk)));
    const stdout = createInterface({ input: child.stdout });
    const send = (frame) => child.stdin.write(`${JSON.stringify({ v: 1, ...frame })}\n`);
    const action = {
        type: "action",
        id: 1,
        payload: { action: "diag.sessionCall", params: { method: "__methods" } },
    };
    const groupList = { type: "action", id: 2, payload: { action: "group.getGroupList" } };
    const stop = { type: "control", payload: { command: "stop" } };
    const results = new Set();
    stdout.on("line", (line) => {
        try {
            const frame = JSON.parse(line);
            frames.push(frame);
            if (switchAccount && frame.type === "status" && frame.payload.phase === "logging") {
                send({ type: "control", payload: { command: "login", uin: "20000", qr: true } });
            }
            if (frame.type === "status" && frame.payload.phase === "ready") {
                send(action);
                send(groupList);
            }
            if (frame.type === "result") {
                results.add(frame.id);
                if (results.has(1) && results.has(2)) send(stop);
            }
        } catch (err) {
            errors.push(String(err));
            child.kill();
        }
    });
    const timeout = setTimeout(() => child.kill(), 12_000);
    let exit;
    try {
        exit = await once(child, "close");
    } finally {
        clearTimeout(timeout);
        stdout.close();
    }
    const trace = (await readFile(traceFile, "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(exit[1], null, JSON.stringify({ errors, frames, trace }));
    const bootLog = await readFile(join(cfg, "napuketto-boot.log"), "utf8");
    return { code: exit[0], frames, trace, root, cfg, bootLog };
}

function phases(frames) {
    return frames.filter((frame) => frame.type === "status").map((frame) => frame.payload.phase);
}

for (const diagnostics of [false, true]) {
    test(`loads, logs in, and shuts down with diagnostics ${diagnostics}`, async (t) => {
        const { code, frames, trace, cfg, bootLog } = await runHost(t, { diagnostics });
        assert.equal(code, 0, bootLog);
        assert.deepEqual(phases(frames), [
            "booting",
            "dlopening",
            "logging",
            "sessioning",
            "ready",
        ]);
        assert.deepEqual(trace.slice(0, 10), [
            "dlopen",
            "add:O3",
            "startup.create",
            "session.get",
            "engine.init",
            "login.initConfig",
            "login.list",
            "login.quick",
            "session.init",
            "startup.start",
        ]);
        assert.deepEqual(
            trace.slice(trace.indexOf("startup.start") + 1),
            [
                "add:Group",
                "add:Buddy",
                "add:RecentContact",
                "add:Login",
                "add:Msg",
                "online",
                "group.member:10001:u_fixture_sender",
                "remove:Login",
                "remove:RecentContact",
                "remove:Buddy",
                "remove:Group",
                "remove:Msg",
            ],
            bootLog,
        );
        const result = frames.find((frame) => frame.type === "result" && frame.id === 1);
        assert.equal(result.payload.ok, diagnostics, JSON.stringify(result));
        if (diagnostics) assert.ok(result.payload.value.methods.includes("getGroupService"));
        else assert.equal(result.payload.error.code, "NOT_FOUND");
        const groupResult = frames.find((frame) => frame.type === "result" && frame.id === 2);
        assert.deepEqual(groupResult.payload.value, [
            { groupCode: "10001", groupName: "fixture group", memberCount: 1, maxMember: 100 },
        ]);
        const readyIndex = frames.findIndex(
            (frame) => frame.type === "status" && frame.payload.phase === "ready",
        );
        const groupIndex = frames.findIndex(
            (frame) => frame.type === "event" && frame.payload.name === "onGroupListUpdate",
        );
        const messageIndex = frames.findIndex(
            (frame) => frame.type === "event" && frame.payload.name === "onRecvMsg",
        );
        assert.ok(readyIndex < groupIndex && groupIndex < messageIndex, JSON.stringify(frames));
        assert.equal(frames[messageIndex].payload.args[0][0].msgId, "8000000001");
        const ob11Index = frames.findIndex(
            (frame) => frame.type === "event" && frame.payload.service === "ob11",
        );
        assert.ok(messageIndex < ob11Index, JSON.stringify(frames));
        assert.equal(frames[ob11Index].payload.args[0].raw_message, "first push");
        assert.equal(frames[ob11Index].payload.args[0].sender.role, "admin");
        await assert.rejects(stat(join(cfg, "instance.lock")), { code: "ENOENT" });
    });
}

test("forced QR skips history and quick login", async (t) => {
    const { code, frames, trace } = await runHost(t, { qrOnly: true, uin: "10000" });
    assert.equal(code, 0);
    assert.deepEqual(
        trace.filter((step) => step.startsWith("login.")),
        ["login.initConfig", "login.connect", "login.qr"],
    );
    assert.equal(frames.filter((frame) => frame.type === "qr").length, 1);
    assert.equal(
        frames.filter((frame) => frame.type === "login" && frame.payload.state === "logged_in")
            .length,
        1,
    );
});

test("empty history falls back to QR in the same login attempt", async (t) => {
    const { code, trace } = await runHost(t, { fail: "no-history" });
    assert.equal(code, 0);
    assert.deepEqual(
        trace.filter((step) => step.startsWith("login.")),
        ["login.initConfig", "login.list", "login.connect", "login.qr"],
    );
});

test("QR cannot publish an identity that differs from the selected account", async (t) => {
    const { code, frames, trace } = await runHost(t, { qrOnly: true, uin: "20000" });
    assert.equal(code, 1);
    assert.equal(frames.at(-1).payload.error.code, "LOGIN_REJECTED");
    assert.ok(!trace.includes("session.init"));
    assert.ok(
        !frames.some((frame) => frame.type === "login" && frame.payload.state === "logged_in"),
    );
});

test("IPC switches login accounts by waiting for the old host to release the data directory", async (t) => {
    const { code, frames, trace, root, cfg } = await runHost(t, {
        fail: "pending-login",
        switchAccount: true,
    });
    assert.equal(code, 79);
    const restartLogin = frames.at(-1).payload.error.restartLogin;
    assert.deepEqual(restartLogin, { uin: "20000", qr: true });
    assert.equal(frames.at(-1).payload.error.code, "LOGIN_RESTART_REQUIRED");
    assert.deepEqual(
        trace.filter((step) => step.startsWith("login.")),
        ["login.initConfig", "login.list", "login.quick"],
    );
    await assert.rejects(stat(join(cfg, "instance.lock")), { code: "ENOENT" });
    const next = await runHost(t, {
        reuseRoot: root,
        uin: restartLogin.uin,
        qrOnly: restartLogin.qr,
        fixtureQrUin: "20000",
    });
    assert.equal(next.code, 0, next.bootLog);
    assert.deepEqual(
        next.trace.filter((step) => step.startsWith("login.")),
        ["login.initConfig", "login.connect", "login.qr"],
    );
    const ready = next.frames.find(
        (frame) => frame.type === "status" && frame.payload.phase === "ready",
    );
    assert.equal(ready?.payload.selfInfo?.uin, "20000");
});

test("confirmed transient network errors exhaust only the quick login budget", async (t) => {
    const { code, frames, trace } = await runHost(t, { fail: "network" });
    assert.equal(code, 75);
    assert.equal(frames.at(-1).payload.error.code, "LOGIN_NETWORK");
    assert.equal(trace.filter((step) => step === "login.quick").length, 3);
    assert.ok(!trace.includes("login.qr"));
});

for (const fail of ["start", "init"]) {
    test(`failed session ${fail} prevents ready and protocol assembly`, async (t) => {
        const { code, frames, trace } = await runHost(t, { fail });
        assert.equal(code, 1);
        assert.equal(frames.at(-1).payload.error.code, "SESSION_START_FAILED");
        assert.ok(!phases(frames).includes("ready"));
        assert.ok(!trace.includes("add:Msg"));
        assert.ok(!trace.includes("online"));
    });
}

test("missing O3 fails before engine initialization or login", async (t) => {
    const { code, frames, trace } = await runHost(t, { fail: "o3" });
    assert.equal(code, 1);
    assert.deepEqual(phases(frames), ["booting", "dlopening", "failed"]);
    assert.equal(frames.at(-1).payload.error.code, "INVALID_STATE");
    assert.deepEqual(trace, ["dlopen"]);
});

test("old kernel reports the missing host contract", async (t) => {
    const { code, frames, trace } = await runHost(t, { oldKernel: true });
    assert.equal(code, 1);
    assert.deepEqual(phases(frames), ["booting", "dlopening", "failed"]);
    assert.match(frames.at(-1).payload.error.message, /prepareSelfHost/);
    assert.deepEqual(trace, []);
});

test("partially registered runtime releases its earlier listener before failure", async (t) => {
    const { code, frames, trace } = await runHost(t, { fail: "register" });
    assert.equal(code, 1);
    assert.deepEqual(phases(frames), ["booting", "dlopening", "logging", "sessioning", "failed"]);
    assert.deepEqual(trace.slice(-3), ["add:Group", "add:Buddy", "remove:Group"]);
    assert.ok(!frames.some((frame) => frame.type === "event"));
});

test("opt-in kernel probe records the group method surface after session initialization", async (t) => {
    const { code, cfg, bootLog } = await runHost(t, { probe: true });
    assert.equal(code, 0, bootLog);
    const evidence = JSON.parse(await readFile(join(cfg, "napuketto-probe.json"), "utf8"));
    assert.ok(evidence.services.getGroupService.methods.includes("kickMemberV2"));
});

for (const [name, configEnv] of [
    ["malformed inline", { NAPUKETTO_CONFIG_JSON: '{"token":"fixture-secret",' }],
    ["missing explicit file", { NAPUKETTO_CONFIG: "missing.toml" }],
    ["unmatched login", { NAPUKETTO_CONFIG_JSON: JSON.stringify({ accounts: [{ qq: "55555" }] }) }],
    [
        "invalid section",
        { NAPUKETTO_CONFIG_JSON: JSON.stringify({ accounts: [{ qq: "10000", onebot11: [] }] }) },
    ],
]) {
    test(`host rejects ${name} with exit 78 before ready`, async (t) => {
        const { code, frames, bootLog } = await runHost(t, { configEnv });
        assert.equal(code, 78, bootLog);
        assert.ok(!phases(frames).includes("ready"));
        assert.ok(!bootLog.includes("fixture-secret"));
    });
}
