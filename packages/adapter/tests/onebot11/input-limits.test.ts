import type { GroupApi, GroupNotifyApi, MsgApi, TicketApi } from "@napuketto/kernel";
import { expect, it, vi } from "vitest";
import { createOb11ActionRegistry } from "../../src/onebot11/action/index.js";
import { OneBotApi, type OneBotApiOptions } from "../../src/onebot11/api/onebot-api.js";
import { stub } from "../internal/stub.js";

function setup() {
    const getCookies = vi.fn<TicketApi["getCookies"]>().mockResolvedValue({ skey: "fixture" });
    const sendMessage = vi.fn<MsgApi["sendMessage"]>().mockResolvedValue({ msgId: "sent" });
    const fetchMessages = vi.fn<MsgApi["fetchMessages"]>().mockResolvedValue([]);
    const getSingleScreenNotifies = vi
        .fn<GroupNotifyApi["getSingleScreenNotifies"]>()
        .mockResolvedValue([]);
    const api = new OneBotApi(
        stub<OneBotApiOptions>({
            self: { uin: "10001", nickname: "Bot" },
            ticketApi: stub<TicketApi>({ getCookies }),
            msgApi: stub<MsgApi>({ sendMessage, fetchMessages }),
            groupApi: stub<GroupApi>({ uinToUid: async () => new Map([["10002", "u_fixture"]]) }),
            groupNotifyApi: stub<GroupNotifyApi>({ getSingleScreenNotifies }),
        }),
    );
    const registry = createOb11ActionRegistry({ api });
    function action(name: string) {
        const entry = registry.get(name);
        if (entry === undefined) throw new Error(`缺少动作 ${name}`);
        return entry;
    }
    return { action, getCookies, sendMessage, fetchMessages, getSingleScreenNotifies };
}

it.each(["get_cookies", "get_credentials"])("%s 校验票据域名并约束账号", async (name) => {
    const { action, getCookies } = setup();
    const entry = action(name);
    for (const domain of [
        "",
        "qq.com",
        ".qq.com",
        "other.example",
        "a.qq.com.example",
        "a..qq.com",
        "-a.qq.com",
        "a-.qq.com",
        "a_.qq.com",
        `${"a".repeat(64)}.qq.com`,
        "a/host.qq.com",
        "a?host.qq.com",
        "a#host.qq.com",
        "a@host.qq.com",
        "a:host.qq.com",
        "a\t.qq.com",
    ]) {
        expect(await entry.handle({ domain })).toMatchObject({ status: "failed", retcode: 400 });
    }
    expect(await entry.handle({ domain: "qun.qq.com", user_id: 10002 })).toMatchObject({
        status: "failed",
        retcode: 105,
    });
    expect(getCookies).not.toHaveBeenCalled();
    expect(await entry.handle({ domain: "service.v2.qq.com", user_id: 10001 })).toMatchObject({
        status: "ok",
    });
    expect(await entry.handle({})).toMatchObject({ status: "ok" });
    expect(getCookies.mock.calls).toEqual([
        ["service.v2.qq.com", "10001"],
        [name === "get_cookies" ? "v2.qq.com" : "qun.qq.com", "10001"],
    ]);
});

it("字符串 CQ 以解析后的所有段计数，未知段也计入", async () => {
    const { action, sendMessage } = setup();
    const message = "[CQ:face,id=1]".repeat(200);
    const entry = action("send_group_msg");
    expect(await entry.handle({ group_id: 10002, message: `${message}[CQ:future]` })).toMatchObject(
        {
            status: "failed",
            retcode: 105,
            message: "消息段数超过 200",
        },
    );
    expect(await entry.handle({ group_id: 10002, message: `text${message}` })).toMatchObject({
        status: "failed",
        retcode: 105,
    });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(await entry.handle({ group_id: 10002, message })).toMatchObject({ status: "ok" });
    expect(sendMessage.mock.calls[0]?.[1]).toHaveLength(200);
});

it.each([
    { name: "get_group_msg_history", params: { group_id: 10002 } },
    { name: "get_friend_msg_history", params: { user_id: 10002 } },
])("$name 最大页大小为 100", async ({ name, params }) => {
    const { action, fetchMessages } = setup();
    expect(await action(name).handle({ ...params, count: 101 })).toMatchObject({
        status: "failed",
        retcode: 400,
    });
    expect(fetchMessages).not.toHaveBeenCalled();
    expect(await action(name).handle({ ...params, count: 100 })).toMatchObject({
        status: "ok",
        data: { messages: [] },
    });
    expect(fetchMessages.mock.calls[0]?.[1]).toEqual({ count: 100 });
});

it("get_group_add_request 最大页大小为 100", async () => {
    const { action, getSingleScreenNotifies } = setup();
    const entry = action("get_group_add_request");
    expect(await entry.handle({ count: 101 })).toMatchObject({
        status: "failed",
        retcode: 400,
    });
    expect(getSingleScreenNotifies).not.toHaveBeenCalled();
    expect(await entry.handle({ count: 100 })).toMatchObject({
        status: "ok",
        data: [],
    });
    expect(getSingleScreenNotifies).toHaveBeenCalledExactlyOnceWith(false, 100);
});
