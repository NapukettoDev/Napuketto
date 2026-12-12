import { randomUUID } from "node:crypto";
import { readdir, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
    MsgApi,
    type MsgListener,
    type NodeIKernelMsgService,
    type NodeIQQNTWrapperSession,
    NTEventChannel,
    type RawMessage,
} from "@napuketto/kernel";
import { afterEach, expect, it, vi } from "vitest";
import { MEDIA_TEMP_ROOT, MediaCache } from "../../src/internal/infra/media-cache.js";
import { createOb11ActionRegistry } from "../../src/onebot11/action/index.js";
import { OneBotApi, type OneBotApiOptions } from "../../src/onebot11/api/onebot-api.js";
import { stub } from "../internal/stub.js";

vi.mock("node:fs/promises", async (importOriginal) => {
    const fs = await importOriginal<typeof import("node:fs/promises")>();
    return { ...fs, unlink: vi.fn(fs.unlink), rename: vi.fn(fs.rename), rmdir: vi.fn(fs.rmdir) };
});

const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6X2uZkAAAAASUVORK5CYII=";
const write = (path: string) => writeFile(path, png, "base64");
const success = { result: 0, errMsg: "" };

afterEach(() => {
    vi.unstubAllEnvs();
    vi.mocked(unlink).mockReset();
    vi.mocked(rename).mockReset();
    vi.mocked(rmdir).mockReset();
});

it("发送确认后临时删除与解租失败仍返回真实消息 ID，扫描恢复且只发送一次", async () => {
    const warnings: unknown[] = [];
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const channel = new NTEventChannel<MsgListener, "Msg">("Msg");
    const delivered: string[] = [];
    vi.stubEnv("NAPUKETTO_CFG_DIR", MEDIA_TEMP_ROOT);
    const service = stub<NodeIKernelMsgService>({
        getRichMediaFilePathForGuild: () => join(MEDIA_TEMP_ROOT, "upload.png"),
        generateMsgUniqueId: () => "8000000042",
        getMsgs: async () => ({ ...success, msgList: [] }),
        recallMsg: async () => success,
        sendMsg: async (_id, peer) => {
            delivered.push(peer.guildId ?? "");
            channel.emit("Msg/onMsgInfoListUpdate", [
                stub<RawMessage>({ ...peer, sendStatus: 2, msgId: "9000000043" }),
            ]);
            vi.mocked(unlink).mockImplementation(async (path) => {
                const name = basename(String(path));
                if (
                    name.startsWith("media.") ||
                    name.startsWith(".lease-") ||
                    name.startsWith(".collect-")
                )
                    throw new Error("busy");
                await fs.unlink(path);
            });
            return success;
        },
    });
    const msgApi = new MsgApi(
        stub<NodeIQQNTWrapperSession>({ getMsgService: () => service }),
        channel,
    );
    const api = new OneBotApi(
        stub<OneBotApiOptions>({
            msgApi,
            self: { uin: randomUUID(), nickname: "sender" },
            logger: { warn: (obj) => warnings.push(obj), info: vi.fn(), debug: vi.fn() },
        }),
    );
    const cache = api.mediaCache;
    const reference = await cache.create(MEDIA_TEMP_ROOT, ".png", write, "reference");
    const root = dirname(dirname(reference));
    try {
        const action = createOb11ActionRegistry({ api }).get("send_group_msg");
        const sent = await action?.websocketHandle(
            {
                group_id: 123,
                message: [reference, `base64://${png}`].map((file) => ({
                    type: "image",
                    data: { file },
                })),
            },
            "ack",
        );
        expect(delivered).toEqual(["8000000042"]);
        const id = api.messageUnique.getMessageId("9000000043");
        expect(id).toEqual(expect.any(Number));
        expect(sent).toMatchObject({
            status: "ok",
            retcode: 0,
            echo: "ack",
            data: { message_id: id },
        });
        expect(warnings).toEqual([{ category: "media_remove" }, { category: "media_release" }]);
        expect(await readdir(root)).toHaveLength(2);
        expect(await readdir(dirname(reference))).toContainEqual(
            expect.stringMatching(/^\.lease-/),
        );
        vi.mocked(unlink).mockReset();
        await cache.sweep();
        expect(await readdir(root)).toEqual([basename(dirname(reference))]);
        expect((await readdir(dirname(reference))).sort()).toEqual([".owner.json", "media.png"]);
        expect(delivered).toHaveLength(1);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

it("引用发布失败时不交付路径并回收临时条目", async () => {
    const cache = new MediaCache({ owner: { protocol: "onebot11", account: randomUUID() } });
    let root: string | undefined;
    try {
        const action = cache.run(async () => {
            const path = await cache.create(MEDIA_TEMP_ROOT, ".png", write, "reference");
            root = dirname(dirname(path));
            vi.mocked(rename).mockRejectedValueOnce(new Error("publish failed"));
            return path;
        });
        await expect(action).rejects.toThrow("publish failed");
        if (!root) throw new Error("未创建条目");
        expect(await readdir(root)).toEqual([]);
    } finally {
        if (root) await rm(root, { recursive: true, force: true });
    }
});

it.each(["claim", "directory"])("所有权元数据删除后重试剩余清理 %s", async (failure) => {
    const cache = new MediaCache({
        owner: { protocol: "onebot11", account: randomUUID() },
        logger: {
            warn: () => {
                throw new Error("logger unavailable");
            },
        },
    });
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const path = await cache.run(async () => {
        const file = await cache.create(MEDIA_TEMP_ROOT, ".png", write);
        if (failure === "directory") vi.mocked(rmdir).mockRejectedValueOnce(new Error("busy"));
        else
            vi.mocked(unlink).mockImplementation(async (name) => {
                if (basename(String(name)).startsWith(".collect-")) throw new Error("busy");
                await fs.unlink(name);
            });
        return file;
    });
    const root = dirname(dirname(path));
    try {
        expect(await readdir(dirname(path))).toHaveLength(failure === "directory" ? 0 : 1);
        vi.mocked(unlink).mockReset();
        await cache.sweep();
        expect(await readdir(root)).toEqual([]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

it("周期回收删除元数据后仍能重试移除空目录", async () => {
    let now = 1;
    const cache = new MediaCache({
        owner: { protocol: "onebot11", account: randomUUID() },
        now: () => now,
        ttlMs: 10,
    });
    const path = await cache.create(MEDIA_TEMP_ROOT, ".png", write, "reference");
    const root = dirname(dirname(path));
    try {
        now += 11;
        vi.mocked(rmdir).mockRejectedValueOnce(new Error("directory busy"));
        await expect(cache.sweep()).rejects.toThrow("directory busy");
        expect(await readdir(dirname(path))).toEqual([]);
        await cache.sweep();
        expect(await readdir(root)).toEqual([]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
