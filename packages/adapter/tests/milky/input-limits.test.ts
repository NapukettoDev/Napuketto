import { truncate, writeFile } from "node:fs/promises";
import type { MsgApi, RawMessage, TicketApi } from "@napuketto/kernel";
import { ChatType } from "@napuketto/kernel";
import { expect, it, vi } from "vitest";
import { cleanupTempDir, makeTempDir } from "../../../media/tests/test-support.js";
import { createMilkyActionRegistry } from "../../src/milky/action/index.js";
import { MilkyApi, type MilkyApiOptions } from "../../src/milky/api.js";
import { MessageSeqIndex } from "../../src/milky/helper/state/seq-index.js";
import { stub } from "../internal/stub.js";

function setup(mediaDir?: string) {
    const getCookies = vi.fn<TicketApi["getCookies"]>().mockResolvedValue({ skey: "fixture" });
    const sendMessage = vi.fn<MsgApi["sendMessage"]>().mockResolvedValue({ msgId: "sent" });
    const sendForwardMessage = vi
        .fn<MsgApi["sendForwardMessage"]>()
        .mockResolvedValue({ msgId: "forwarded" });
    const fetchMessages = vi.fn<MsgApi["fetchMessages"]>().mockResolvedValue([]);
    const api = new MilkyApi(
        stub<MilkyApiOptions>({
            self: { uin: "10001", nickname: "Bot" },
            mediaDir,
            ticketApi: stub<TicketApi>({ getCookies }),
            msgApi: stub<MsgApi>({
                sendMessage,
                sendForwardMessage,
                fetchMessages,
                fetchMsgsByMsgId: async (_peer, [msgId]) => [
                    stub<RawMessage>({
                        msgId,
                        msgSeq: "1",
                        msgTime: "100",
                        senderUin: "10001",
                        chatType: ChatType.GROUP,
                        peerUid: "10002",
                    }),
                ],
                recallMessage: async () => undefined,
            }),
        }),
        new MessageSeqIndex(),
    );
    const registry = createMilkyActionRegistry({ api });
    function action(name: string) {
        const entry = registry.get(name);
        if (entry === undefined) throw new Error(`缺少动作 ${name}`);
        return entry;
    }
    return { api, action, getCookies, sendMessage, sendForwardMessage, fetchMessages };
}

it("仅为合法 QQ 子域名查询自身票据", async () => {
    const { action, getCookies } = setup();
    const entry = action("get_cookies");
    for (const domain of [
        "qq.com",
        "www.example.test",
        "a/host.qq.com",
        "a?host.qq.com",
        "a#host.qq.com",
        "a@host.qq.com",
        "a:host.qq.com",
        "a b.qq.com",
        "x..qq.com",
        "-x.qq.com",
    ]) {
        expect(await entry.handle({ domain })).toMatchObject({ status: "failed", retcode: -400 });
    }
    expect(await entry.handle({ domain: "Qun.qq.com", user_id: 10002 })).toMatchObject({
        status: "failed",
        retcode: -400,
        message: "只能查询当前账号的凭据",
    });
    expect(getCookies).not.toHaveBeenCalled();
    expect(await entry.handle({ domain: "Qun.qq.com" })).toMatchObject({
        status: "ok",
        data: { cookies: "skey=fixture" },
    });
    expect(getCookies).toHaveBeenCalledExactlyOnceWith("Qun.qq.com", "10001");
});

it("历史查询最大页大小为 100", async () => {
    const { action, fetchMessages } = setup();
    const entry = action("get_history_messages");
    const params = { message_scene: "friend", peer_id: 10002 };
    expect(await entry.handle({ ...params, limit: 101 })).toMatchObject({
        status: "failed",
        retcode: -400,
    });
    expect(fetchMessages).not.toHaveBeenCalled();
    expect(await entry.handle({ ...params, limit: 100 })).toMatchObject({
        status: "ok",
        data: { messages: [], next_message_seq: null },
    });
    expect(fetchMessages.mock.calls[0]?.[1]).toEqual({ count: 100 });
});

const text = { type: "text", data: { text: "测试" } };

it("合并转发先检查节点数以及每个节点的段数", async () => {
    const { action, sendMessage, sendForwardMessage } = setup();
    const entry = action("send_group_message");
    const send = (messages: readonly { segments: (typeof text)[] }[]) =>
        entry.handle({
            group_id: 10002,
            message: [{ type: "forward", data: { messages } }],
        });
    expect(await send(Array.from({ length: 201 }, () => ({ segments: [text] })))).toMatchObject({
        status: "failed",
        retcode: -400,
        message: "forward 节点数超过 200",
    });
    expect(
        await send([{ segments: [text] }, { segments: Array.from({ length: 201 }, () => text) }]),
    ).toMatchObject({
        status: "failed",
        retcode: -400,
        message: "forward 节点的段数超过 200",
    });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(sendForwardMessage).not.toHaveBeenCalled();
    expect(await send([{ segments: Array.from({ length: 200 }, () => text) }])).toMatchObject({
        status: "ok",
        data: { message_seq: 1, time: 100 },
    });
    expect(sendMessage.mock.calls[0]?.[1]).toHaveLength(200);
});

it("普通消息与合并转发均限制累计媒体项数", async () => {
    const { action, sendMessage } = setup();
    const image = { type: "image", data: { uri: "fixture.png" } };
    const images = Array.from({ length: 17 }, () => image);
    const entry = action("send_group_message");
    for (const message of [
        images,
        [
            {
                type: "forward",
                data: { messages: [{ segments: images.slice(0, 16) }, { segments: [image] }] },
            },
        ],
    ]) {
        expect(await entry.handle({ group_id: 10002, message })).toMatchObject({
            status: "failed",
            retcode: -400,
            message: "消息媒体项数超过 16",
        });
    }
    expect(sendMessage).not.toHaveBeenCalled();
});

it("合并转发累计计入重复引用，字节超限前没有发送临时消息", async () => {
    const dir = makeTempDir("napuketto-milky-budget-");
    try {
        const { api, action, sendMessage } = setup(dir);
        const uri = await api.mediaCache.create(
            dir,
            ".mp4",
            async (path) => {
                await writeFile(path, "");
                await truncate(path, 60 * 1024 * 1024 + 1);
            },
            "reference",
        );
        const node = { segments: [{ type: "video", data: { uri } }] };
        const result = await action("send_group_message").handle({
            group_id: 10002,
            message: [{ type: "forward", data: { messages: [node, node] } }],
        });
        expect(result).toMatchObject({ status: "failed", retcode: -400, message: /字节预算/ });
        expect(sendMessage).not.toHaveBeenCalled();
    } finally {
        cleanupTempDir(dir);
    }
});
