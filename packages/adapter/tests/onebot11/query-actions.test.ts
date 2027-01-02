import type { EssenceMsgItem, GroupApi, RawMessage } from "@napuketto/kernel";
import { ChatType, WebApi } from "@napuketto/kernel";
import { expect, it, vi } from "vitest";
import { createOb11ActionRegistry } from "../../src/onebot11/action/index.js";
import { OneBotApi, type OneBotApiOptions } from "../../src/onebot11/api/onebot-api.js";
import { stub } from "../internal/stub.js";

function createApi(webApi?: WebApi): OneBotApi {
    return new OneBotApi(
        stub<OneBotApiOptions>({
            self: { uin: "10001", nickname: "Bot" },
            webApi,
        }),
    );
}

function groupMessage(groupId: number, msgId: string, seq: number): RawMessage {
    return {
        chatType: ChatType.GROUP,
        peerUid: String(groupId),
        peerUin: String(groupId),
        peerName: "Fixture group",
        msgId,
        msgSeq: String(seq),
        msgType: 2,
        msgTime: "1760000100",
        senderUid: "u_sender",
        senderUin: "10004",
        sendNickName: "Sender",
        elements: [],
    };
}

it("精华列表按群和消息序号复用已登记 ID，未登记的列表项仍返回 0", async () => {
    const item = (msg_seq?: number): EssenceMsgItem => ({
        ...(msg_seq === undefined ? {} : { msg_seq }),
        sender_uin: "10004",
        add_digest_uin: "10001",
        msg_content: [{ msg_type: 1, text: "精华" }],
    });
    const api = createApi(new WebApi({ getCookies: () => Promise.resolve({ skey: "fixture" }) }));
    const action = createOb11ActionRegistry({ api }).get("get_essence_msg_list");
    if (action === undefined) throw new Error("缺少 get_essence_msg_list 动作");

    const firstId = api.messageUnique.allocMessage(groupMessage(10002, "8000000001", 21));
    const secondId = api.messageUnique.allocMessage(groupMessage(10003, "8000000002", 21));
    const otherGroupId = api.messageUnique.allocMessage(groupMessage(10003, "8000000003", 22));
    vi.stubGlobal("fetch", (input: string) => {
        const group = new URL(input).searchParams.get("group_code");
        const msg_list = group === "10002" || group === "10003" ? [item(21), item(22), item()] : [];
        return Promise.resolve(Response.json({ retcode: 0, data: { msg_list, is_end: true } }));
    });
    try {
        expect(await action.handle({ group_id: 10002 })).toMatchObject({
            retcode: 0,
            data: [
                {
                    msg_seq: 21,
                    message_id: firstId,
                    content: [{ type: "text", data: { text: "精华" } }],
                },
                { msg_seq: 22, message_id: 0 },
                { msg_seq: 0, message_id: 0 },
            ],
        });
        expect(await action.handle({ group_id: 10003 })).toMatchObject({
            retcode: 0,
            data: [
                { msg_seq: 21, message_id: secondId },
                { msg_seq: 22, message_id: otherGroupId },
                { msg_seq: 0, message_id: 0 },
            ],
        });
    } finally {
        vi.unstubAllGlobals();
    }
});

it("陌生人查询同步返回整数 qq_level 和 level", async () => {
    const profileApi = {
        getStrangerInfo: vi.fn().mockResolvedValue({
            user_id: 10001,
            uid: "u_fixture",
            nickname: "Fixture",
            age: 0,
            qid: "",
            qq_level: 53,
            sex: "male" as const,
            long_nick: "",
            reg_time: 915120000,
            is_vip: false,
            is_years_vip: false,
            vip_level: 0,
            remark: "",
            status: 20,
            login_days: 0,
        }),
    };
    const api = new OneBotApi(
        stub<OneBotApiOptions>({
            self: { uin: "10001", nickname: "Bot" },
            profileApi: stub<OneBotApiOptions["profileApi"]>(profileApi),
        }),
    );
    const action = createOb11ActionRegistry({ api }).get("get_stranger_info");
    if (action === undefined) throw new Error("缺少 get_stranger_info 动作");
    expect(await action.handle({ user_id: 123456 })).toMatchObject({
        retcode: 0,
        data: {
            user_id: 123456,
            qq_level: 53,
            level: 53,
        },
    });
});

it.each([0, -1, 10001.5, Number.MAX_SAFE_INTEGER + 1])(
    "陌生人查询通过 HTTP 和 WS 拒绝非法 QQ 号 %s",
    async (user_id) => {
        const action = createOb11ActionRegistry({ api: createApi() }).get("get_stranger_info");
        if (action === undefined) throw new Error("缺少 get_stranger_info 动作");
        const failure = { status: "failed", data: null, message: "参数校验失败" };
        expect(await action.handle({ user_id })).toEqual({ ...failure, retcode: 400 });
        expect(await action.websocketHandle({ user_id }, "request")).toEqual({
            ...failure,
            retcode: 1400,
            echo: "request",
        });
    },
);

it.each([
    { name: "get_group_info", params: { group_id: 0 } },
    { name: "get_group_info", params: { group_id: -1 } },
    { name: "get_group_info", params: { group_id: 10001.5 } },
    { name: "get_group_member_info", params: { group_id: 0, user_id: 10001 } },
    { name: "get_group_member_info", params: { group_id: -1, user_id: 10001 } },
    { name: "get_group_member_info", params: { group_id: 10002, user_id: 0 } },
    { name: "get_group_member_info", params: { group_id: 10002, user_id: -1 } },
    { name: "get_group_member_list", params: { group_id: 0 } },
    { name: "get_group_member_list", params: { group_id: -1 } },
    { name: "get_group_at_all_remain", params: { group_id: 0 } },
    { name: "set_group_kick", params: { group_id: -1, user_id: 10001 } },
    { name: "delete_friend", params: { user_id: 0 } },
    { name: "send_group_msg", params: { group_id: -1, message: "hi" } },
])("OB11 动作 $name 通过 HTTP 和 WS 拒绝非正整数 ID（$params）", async ({ name, params }) => {
    const action = createOb11ActionRegistry({ api: createApi() }).get(name);
    if (action === undefined) throw new Error(`缺少 ${name} 动作`);
    const failure = { status: "failed", data: null, message: "参数校验失败" };
    expect(await action.handle(params)).toEqual({ ...failure, retcode: 400 });
    expect(await action.websocketHandle(params, "request")).toEqual({
        ...failure,
        retcode: 1400,
        echo: "request",
    });
});

it("get_group_member_info 与 set_group_card 兼容纯十进制字符串 ID（HTTP 与 WS）", async () => {
    const setMemberCardName = vi.fn();
    const api = new OneBotApi(
        stub<OneBotApiOptions>({
            self: { uin: "10001", nickname: "Bot" },
            groupApi: stub<GroupApi>({
                getGroupMemberInfo: vi.fn().mockResolvedValue([
                    {
                        uid: "u_234567",
                        uin: "234567",
                        nick: "Alice",
                        cardName: "OldCard",
                        role: 2,
                    },
                ]),
                getGroupMemberList: vi.fn().mockResolvedValue([]),
                uinToUid: vi.fn().mockResolvedValue(new Map([["234567", "u_234567"]])),
                setMemberCardName,
            }),
        }),
    );
    const registry = createOb11ActionRegistry({ api });
    const memberInfoAction = registry.get("get_group_member_info");
    const setCardAction = registry.get("set_group_card");
    if (memberInfoAction === undefined || setCardAction === undefined) {
        throw new Error("缺少群成员查询或名片修改动作");
    }

    const memberRes = await memberInfoAction.websocketHandle(
        { group_id: "123456", user_id: 234567 },
        "member-check",
    );
    expect(memberRes).toMatchObject({
        status: "ok",
        retcode: 0,
        echo: "member-check",
        data: { group_id: 123456, user_id: 234567, card: "OldCard" },
    });

    const cardRes = await setCardAction.websocketHandle(
        { group_id: "123456", user_id: "234567", card: "test" },
        "card-check",
    );
    expect(cardRes).toEqual({
        status: "ok",
        retcode: 0,
        data: null,
        message: "",
        echo: "card-check",
    });
    expect(setMemberCardName).toHaveBeenCalledWith("123456", "u_234567", "test");

    const httpCardRes = await setCardAction.handle({
        group_id: "123456",
        user_id: "234567",
        card: "http-test",
    });
    expect(httpCardRes).toMatchObject({ status: "ok", retcode: 0 });
});

it.each([
    "",
    " ",
    "0",
    "0123",
    " 123",
    "123 ",
    "-1",
    "+123",
    "1.5",
    "1e5",
    "9007199254740992",
    true,
    false,
    null,
])("positiveIdSchema 通过 HTTP 和 WS 拒绝非法字符串或非数值 ID（%j）", async (invalidId) => {
    const registry = createOb11ActionRegistry({ api: createApi() });
    const memberInfoAction = registry.get("get_group_member_info");
    const setCardAction = registry.get("set_group_card");
    if (memberInfoAction === undefined || setCardAction === undefined) {
        throw new Error("缺少群成员查询或名片修改动作");
    }
    const failure = { status: "failed", data: null, message: "参数校验失败" };
    expect(await memberInfoAction.handle({ group_id: invalidId, user_id: 234567 })).toEqual({
        ...failure,
        retcode: 400,
    });
    expect(
        await memberInfoAction.websocketHandle({ group_id: invalidId, user_id: 234567 }, "req"),
    ).toEqual({
        ...failure,
        retcode: 1400,
        echo: "req",
    });
    expect(
        await setCardAction.websocketHandle(
            { group_id: 123456, user_id: invalidId, card: "test" },
            "req",
        ),
    ).toEqual({
        ...failure,
        retcode: 1400,
        echo: "req",
    });
});
