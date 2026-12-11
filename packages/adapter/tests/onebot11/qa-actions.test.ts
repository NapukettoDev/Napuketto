import { execFileSync, spawnSync } from "node:child_process";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import {
    ChatType,
    ElementType,
    MsgApi,
    type NodeIKernelMsgService,
    type NodeIQQNTWrapperSession,
    NTEventChannel,
    type Peer,
    type RawElement,
    type RawMessage,
    TicketApi,
} from "@napuketto/kernel";
import { encodePcmToSilk } from "@napuketto/media";
import { EventBroadcaster } from "@napuketto/network";
import { expect, it } from "vitest";
import {
    cleanupTempDir,
    listenHttp,
    makePcm,
    makeTempDir,
    makeWav,
} from "../../../media/tests/test-support.js";
import { getFreePort } from "../../../network/tests/test-support.js";
import { degradeMessage } from "../../src/kurobridge/translate.js";
import { createOb11ActionRegistry } from "../../src/onebot11/action/index.js";
import {
    NapukettoOneBot11Adapter,
    type OneBot11AdapterOptions,
} from "../../src/onebot11/adapter.js";
import {
    OneBotApi,
    type OneBotApiOptions,
    type OneBotSystemOptions,
} from "../../src/onebot11/api/onebot-api.js";
import { stub } from "../internal/stub.js";

const peer = { chatType: ChatType.GROUP, peerUid: "10002" } satisfies Peer;
const success = { result: 0, errMsg: "" };
const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6X2uZkAAAAASUVORK5CYII=",
    "base64",
);
const hasFfmpeg = ["ffmpeg", "ffprobe"].every(
    (command) =>
        spawnSync(command, ["-version"], { stdio: "ignore", windowsHide: true }).status === 0,
);

function raw(seq: number, elements: RawElement[] = []): RawMessage {
    return {
        ...peer,
        msgId: String(8_000_000_000 + seq),
        msgSeq: String(seq),
        msgType: 2,
        peerUin: peer.peerUid,
        peerName: "Fixture group",
        sendNickName: "Sender",
        msgTime: "1760000100",
        senderUid: "u_sender",
        senderUin: "10003",
        elements,
    };
}

function fixture(
    messages: RawMessage[] = [],
    system?: OneBotSystemOptions,
    logger?: OneBotApiOptions["logger"],
) {
    const state = { submitted: 0, emoji: new Set<string>() };
    const service = stub<NodeIKernelMsgService>({
        sendMsg: async () => {
            state.submitted += 1;
            return success;
        },
        recallMsg: async () => success,
        getMsgs: async (target, cursor, count) => {
            const rows = messages.filter((m) => target.peerUid === m.peerUid);
            const start = cursor === "" ? 0 : rows.findIndex((m) => m.msgId === cursor);
            // 模拟原生页短读，后续页也可能带回游标本身。
            return {
                ...success,
                msgList:
                    start < 0
                        ? []
                        : rows.slice(start, start + Math.min(count, cursor === "" ? 1 : 3)),
            };
        },
        getMsgsByMsgId: async (target, ids) => ({
            ...success,
            msgList: messages.filter((m) => m.peerUid === target.peerUid && ids.includes(m.msgId)),
        }),
        setMsgEmojiLikes: async (target, seq, id, type, set) => {
            const key = [target.peerUid, seq, id, type].join("/");
            if (set) state.emoji.add(key);
            else state.emoji.delete(key);
            return success;
        },
    });
    const options = stub<OneBotApiOptions>({
        self: { nickname: "Fixture", uin: "10001", uid: "u_self" },
        msgApi: new MsgApi(stub<NodeIQQNTWrapperSession>({ getMsgService: () => service })),
        ticketApi: stub<TicketApi>({
            getCookies: async () => ({ uin: "o10001", skey: "fixture" }),
        }),
        groupApi: stub<OneBotApiOptions["groupApi"]>({
            uidToUin: async () => new Map([["u_resolved", "10004"]]),
        }),
        system,
        logger,
    });
    const api = new OneBotApi(options, () => "compat");
    const registry = createOb11ActionRegistry({ api });
    async function call(name: string, payload: unknown) {
        const action = registry.get(name);
        if (action === undefined) throw new Error(`缺少动作 ${name}`);
        return await action.handle(payload);
    }
    return { options, api, state, call };
}

it("HTTP 挂载标准动作路径，解析查询参数并保留根路径 echo", async () => {
    const port = await getFreePort();
    const { options, state } = fixture([raw(11), raw(10)]);
    const adapter = new NapukettoOneBot11Adapter(
        stub<OneBot11AdapterOptions>({
            ...options,
            config: {
                httpServers: [{ enabled: true, host: "127.0.0.1", port, token: "fixture-token" }],
            },
            broadcaster: new EventBroadcaster(),
            msgChannel: new NTEventChannel("Msg"),
        }),
    );
    const url = `http://127.0.0.1:${port}`;
    const headers = { Authorization: "Bearer fixture-token", "Content-Type": "application/json" };
    try {
        await adapter.start();
        expect((await fetch(`${url}/get_status`)).status).toBe(401);
        const status = await fetch(`${url}/get_status`, { headers });
        expect(await status.json()).toMatchObject({ retcode: 0, data: { online: true } });
        for (const body of [undefined, "{}"]) {
            const response = await fetch(`${url}/get_status`, {
                method: "POST",
                headers,
                ...(body === undefined ? {} : { body }),
            });
            expect(response.status).toBe(200);
            expect(await response.json()).toMatchObject({ retcode: 0, data: { online: true } });
        }
        const get = await fetch(
            `${url}/get_group_msg_history/?group_id=10002&count=1&access_token=fixture-token`,
        );
        expect(await get.json()).toMatchObject({
            retcode: 0,
            data: { messages: [{ message_seq: 11 }] },
        });
        const root = await fetch(url, {
            method: "POST",
            headers,
            body: '{"action":"get_status","params":{},"echo":"keep"}',
        });
        expect(await root.json()).toMatchObject({ retcode: 0, echo: "keep" });
        const malformed = await fetch(`${url}/get_status`, { method: "POST", headers, body: "{" });
        expect(malformed.status).toBe(400);

        for (const action of ["send_msg", "send_group_msg", "send_private_msg"]) {
            for (const message of [[], "", " \n\t "]) {
                const response = await fetch(`${url}/${action}`, {
                    method: "POST",
                    headers,
                    body: JSON.stringify({ group_id: 10002, user_id: 10003, message }),
                    signal: AbortSignal.timeout(2000),
                });
                expect(await response.json()).toMatchObject({ retcode: 400 });
            }
        }
        expect(state.submitted).toBe(0);
    } finally {
        await adapter.stop();
    }
});

it("群历史续读短页，按 QQ 序号锚定并兼容本地消息 ID", async () => {
    const messages = [raw(12), raw(11), raw(10), raw(9), raw(8), raw(7)];
    const { api, call } = fixture(messages);
    const history = (payload: { message_seq?: string | number; count: number }) =>
        call("get_group_msg_history", { group_id: 10002, ...payload });
    expect(await history({ count: 4 })).toMatchObject({
        retcode: 0,
        data: { messages: [12, 11, 10, 9].map((message_seq) => ({ message_seq })) },
    });
    expect(await history({ count: 3, message_seq: "8" })).toMatchObject({
        retcode: 0,
        data: { messages: [8, 7].map((message_seq) => ({ message_seq })) },
    });
    const shortId = api.messageUnique.getMessageId(raw(11).msgId);
    if (shortId === undefined) throw new Error("历史消息没有登记");
    expect(await history({ count: 2, message_seq: shortId })).toMatchObject({
        retcode: 0,
        data: { messages: [11, 10].map((message_seq) => ({ message_seq })) },
    });
    expect(await history({ count: 1, message_seq: 0 })).toMatchObject({
        retcode: 0,
        data: { messages: [{ message_seq: 12 }] },
    });
    expect(
        await call("get_group_msg_history", { group_id: 10099, message_seq: shortId }),
    ).toMatchObject({ retcode: 102 });
});

it("get_msg 使用数字 UIN、反查和占位 UID 的数字后缀，无法还原时保留显示文本", async () => {
    const message = raw(9, [
        {
            elementType: ElementType.TEXT,
            textElement: { atType: 2, atUid: "10002", atNtUid: "u_cold", content: "@第二位" },
        },
        {
            elementType: ElementType.TEXT,
            textElement: { atType: 2, atUid: "0", atNtUid: "u_fixture_10001", content: "@第一位" },
        },
        {
            elementType: ElementType.TEXT,
            textElement: { atType: 2, atNtUid: "u_resolved", content: "@第四位" },
        },
        {
            elementType: ElementType.TEXT,
            textElement: { atType: 2, atNtUid: "u_unknown", content: "@未知" },
        },
    ]);
    const { api, call } = fixture([message]);
    const response = await call("get_msg", {
        message_id: api.messageUnique.alloc(message.msgId, peer),
    });
    expect(response).toMatchObject({
        retcode: 0,
        data: {
            message: [
                { type: "at", data: { qq: "10002" } },
                { type: "at", data: { qq: "10001" } },
                { type: "at", data: { qq: "10004" } },
                { type: "text", data: { text: "@未知" } },
            ],
        },
    });
    expect(JSON.stringify(response)).not.toContain("u_");
});

it("Cookies 与 Credentials 返回规范信封，emoji_id 与 set/like 操作真实表态状态", async () => {
    const message = raw(9);
    const { api, call, state } = fixture([message]);
    expect(await call("get_cookies", { domain: "qun.qq.com" })).toMatchObject({
        retcode: 0,
        data: { cookies: "uin=o10001; skey=fixture" },
    });
    expect(await call("get_credentials", { domain: "qun.qq.com" })).toMatchObject({
        retcode: 0,
        data: {
            cookies: "uin=o10001; skey=fixture",
            csrf_token: Number(TicketApi.getBkn("fixture")),
        },
    });
    const message_id = api.messageUnique.alloc(message.msgId, peer);
    for (const [params, expected] of [
        [{ emoji_id: "76", set: true }, ["10002/9/76/1"]],
        [{ emoji_id: 76, like: false }, []],
        [{ emoji_id: "76" }, ["10002/9/76/1"]],
        [{ emoji_id: "76", set: false, like: true }, []],
    ] as const) {
        expect(await call("set_msg_emoji_like", { message_id, ...params })).toMatchObject({
            retcode: 0,
        });
        expect([...state.emoji]).toEqual(expected);
    }
});

it("get_msg 的媒体 file 可按绝对路径、文件名、文件 ID 和 MD5 反查", async () => {
    const dir = makeTempDir("ob11-qa-file-");
    const outside = makeTempDir("ob11-qa-outside-");
    try {
        const path = join(dir, "picture.png");
        const privatePath = join(outside, "unrelated.png");
        const md5 = "5c0958f3211a79754cea7ec2ba1fb85d";
        await Promise.all([writeFile(path, png), writeFile(privatePath, "outside")]);
        const message = raw(9, [
            {
                elementId: "picture",
                elementType: ElementType.PIC,
                picElement: {
                    sourcePath: path,
                    fileUuid: "uuid-picture",
                    md5,
                    fileName: "picture.png",
                },
            },
            {
                elementId: "outside",
                elementType: ElementType.PIC,
                picElement: { sourcePath: privatePath },
            },
        ]);
        const { api, call } = fixture([message], {
            mediaBaseDir: dir,
            cacheDir: join(dir, "cache"),
        });
        const message_id = api.messageUnique.alloc(message.msgId, peer);
        const retrieved = await call("get_msg", { message_id });
        const envelope = retrieved.status === "ok" ? retrieved.data : undefined;
        expect(envelope).toMatchObject({
            message: [{ data: { file: path } }, { data: { file: privatePath } }],
        });
        for (const payload of [
            { file: path },
            { file: basename(path) },
            { file: md5.toUpperCase() },
            { file: "uuid-picture" },
            { file: String(message_id) },
            { message_id },
        ]) {
            const result = await call("get_image", payload);
            expect(result).toMatchObject({
                retcode: 0,
                data: { file_name: "picture.png", file: expect.any(String) },
            });
            const file = result.data;
            if (
                file === null ||
                typeof file !== "object" ||
                !("file" in file) ||
                typeof file.file !== "string"
            )
                throw new Error("缺少文件快照");
            expect(file.file).not.toBe(path);
            expect(await readFile(file.file)).toEqual(png);
        }
        expect(await call("get_image", { file: privatePath })).toMatchObject({
            retcode: 102,
            message: expect.stringContaining("图片不可用"),
        });
        expect(await call("get_image", { file: join(outside, "never-seen.png") })).toMatchObject({
            retcode: 102,
        });
    } finally {
        cleanupTempDir(dir);
        cleanupTempDir(outside);
    }
});

it("收图 URL 按需下载，并发 get_image 合并为一个已发布的缓存引用", async () => {
    const dir = makeTempDir("ob11-image-download-");
    const requests: string[] = [];
    const server = await listenHttp((req, res) => {
        requests.push(req.url ?? "");
        res.setHeader("Content-Type", "image/png");
        res.end(png);
    });
    try {
        const path = "/image?rkey=fixture%2F%2B";
        const url = `${server.url}${path}`;
        const msg = raw(21, [
            { elementType: ElementType.PIC, picElement: { originImageUrl: url } },
        ]);
        const { api, call } = fixture([msg], { cacheDir: dir });
        const message_id = api.messageUnique.alloc(msg.msgId, peer);
        expect(await call("get_msg", { message_id })).toMatchObject({
            retcode: 0,
            data: { message: [{ type: "image", data: { file: url, url } }] },
        });
        expect(requests).toEqual([]);
        const [a, b] = await Promise.all([
            call("get_image", { file: url }),
            call("get_image", { message_id }),
        ]);
        expect(requests).toEqual([path]);
        expect(a).toEqual(b);
        expect(a).toMatchObject({ retcode: 0, data: { file: expect.any(String), url } });
        const data = a.data;
        if (
            data === null ||
            typeof data !== "object" ||
            !("file" in data) ||
            typeof data.file !== "string"
        ) {
            throw new Error("缺少已发布图片");
        }
        expect(extname(data.file)).toBe(".png");
        expect(await readFile(data.file)).toEqual(png);
    } finally {
        await server.close();
        cleanupTempDir(dir);
    }
});

it("缺完整链接保留消息；过期链接和非图片响应返回图片不可用且清理文件", async () => {
    const dir = makeTempDir("ob11-image-expired-");
    const seen: string[] = [];
    const warnings: unknown[][] = [];
    const server = await listenHttp((req, res) => {
        const destination = req.url ?? "";
        seen.push(destination);
        res.statusCode = destination.startsWith("/expired") ? 403 : 200;
        res.end("no authorized image");
    });
    try {
        const msg = raw(22, [
            {
                elementType: ElementType.PIC,
                picElement: { originImageUrl: "/download?appid=1407&fileid=fixture" },
            },
            { elementType: ElementType.TEXT, textElement: { content: "after" } },
        ]);
        const expired = raw(23, [
            {
                elementType: ElementType.PIC,
                picElement: { picUrl: `${server.url}/expired?rkey=synthetic-expired-secret` },
            },
        ]);
        const nonImage = raw(24, [
            { elementType: ElementType.PIC, picElement: { picUrl: `${server.url}/html` } },
        ]);
        const { api, call } = fixture(
            [msg, expired, nonImage],
            { cacheDir: dir },
            {
                warn: (...args) => {
                    warnings.push(args);
                },
                info: () => undefined,
                debug: () => undefined,
            },
        );
        const id = api.messageUnique.alloc(msg.msgId, peer);
        expect(await call("get_msg", { message_id: id })).toMatchObject({
            retcode: 0,
            data: {
                message: [
                    { type: "text", data: { text: "[图片不可用]" } },
                    { type: "text", data: { text: "after" } },
                ],
            },
        });
        expect(degradeMessage(msg)).toBe("[图片]after");
        expect(await call("get_image", { message_id: id })).toMatchObject({
            retcode: 102,
            message: expect.stringContaining("图片不可用"),
        });
        expect(seen).toEqual([]);
        for (const target of [expired, nonImage]) {
            const message_id = api.messageUnique.alloc(target.msgId, peer);
            const result = await call("get_image", { message_id });
            expect(result).toMatchObject({
                retcode: 102,
                message: expect.stringContaining("图片下载失败"),
            });
            expect(JSON.stringify(result)).not.toContain("synthetic-expired-secret");
        }
        expect(seen).toEqual(["/expired?rkey=synthetic-expired-secret", "/html"]);
        expect(warnings).toEqual([["ob11: 入站图片下载失败"], ["ob11: 入站图片下载失败"]]);
        expect(
            (await readdir(dir, { recursive: true })).filter((entry) => entry.includes("entry-")),
        ).toEqual([]);
    } finally {
        await server.close();
        cleanupTempDir(dir);
    }
});

it("停止媒体缓存时取消在途 get_image 并清理未完成的条目", async () => {
    const dir = makeTempDir("ob11-image-abort-");
    const started = Promise.withResolvers<void>();
    const server = await listenHttp((_req, res) => {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.write(png.subarray(0, 24));
        started.resolve();
    });
    try {
        const msg = raw(25, [
            { elementType: ElementType.PIC, picElement: { picUrl: `${server.url}/slow` } },
        ]);
        const { api, call } = fixture([msg], { cacheDir: dir });
        const message_id = api.messageUnique.alloc(msg.msgId, peer);
        const pending = call("get_image", { message_id });
        await Promise.race([
            started.promise,
            pending.then((result) => {
                throw new Error(`图片请求未抵达测试服务: ${result.retcode} ${result.message}`);
            }),
        ]);
        api.mediaCache.stop();
        await expect(pending).resolves.toMatchObject({ retcode: 106, message: "图片查询已取消" });
        expect(
            (await readdir(dir, { recursive: true })).filter((entry) => entry.includes("entry-")),
        ).toEqual([]);
    } finally {
        await server.close();
        cleanupTempDir(dir);
    }
});

it.each(["wav", "mp3"] as const)("get_record 按 file 找到 SILK 并真实转码为 %s", async (format) => {
    if (format === "mp3" && !hasFfmpeg) return;
    const dir = makeTempDir("ob11-qa-voice-");
    try {
        const wav = join(dir, "voice.wav");
        await writeFile(wav, makeWav({ rate: 24000, channels: 1 }, makePcm(0.2, 24000)));
        const silk = await encodePcmToSilk(wav);
        const message = raw(9, [
            {
                elementType: ElementType.PTT,
                pttElement: { filePath: silk, fileName: basename(silk), fileId: 761 },
            },
        ]);
        const { api, call } = fixture([message], {
            mediaBaseDir: dir,
            cacheDir: join(dir, "cache"),
        });
        const message_id = api.messageUnique.alloc(message.msgId, peer);
        expect(await call("get_msg", { message_id })).toMatchObject({
            retcode: 0,
            data: {
                message: [{ type: "record", data: { file: silk } }],
            },
        });
        const result = await call("get_record", {
            file: format === "wav" ? silk : "761",
            out_format: format,
        });
        expect(result).toMatchObject({ retcode: 0, data: { file_name: `media.${format}` } });
        const output = result.data;
        if (
            output === null ||
            typeof output !== "object" ||
            !("file" in output) ||
            typeof output.file !== "string"
        )
            throw new Error("缺少转码文件");
        expect(extname(output.file)).toBe(`.${format}`);
        expect(output).toHaveProperty("file_size", String((await stat(output.file)).size));
        if (format === "wav") {
            const contents = await readFile(output.file);
            expect(contents.subarray(0, 12).toString("ascii")).toMatch(/^RIFF....WAVE$/s);
        } else {
            expect(
                execFileSync(
                    "ffprobe",
                    [
                        "-v",
                        "error",
                        "-show_entries",
                        "stream=codec_name",
                        "-of",
                        "csv=p=0",
                        output.file,
                    ],
                    { encoding: "utf8" },
                ).trim(),
            ).toBe("mp3");
        }
        expect(await call("get_record", { message_id, out_format: "bad" })).toMatchObject({
            retcode: 400,
        });
    } finally {
        cleanupTempDir(dir);
    }
});

it("OB11 download_file 以无后缀图片的响应类型命名缓存文件", async () => {
    const dir = makeTempDir("ob11-qa-download-");
    const origin = await listenHttp((_req, res) => {
        res.writeHead(200, { "Content-Type": "image/png" }).end(png);
    });
    try {
        const { call } = fixture([], { cacheDir: dir });
        const result = await call("download_file", { url: `${origin.url}/avatar?size=100` });
        expect(result).toMatchObject({
            retcode: 0,
            data: { file: expect.stringMatching(/\.png$/) },
        });
        const output = result.data;
        if (
            output === null ||
            typeof output !== "object" ||
            !("file" in output) ||
            typeof output.file !== "string"
        )
            throw new Error("缺少下载文件");
        expect(await readFile(output.file)).toEqual(png);
    } finally {
        await origin.close();
        cleanupTempDir(dir);
    }
});
