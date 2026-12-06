import type { NodeIKernelMsgService, NodeIQQNTWrapperSession, RawMessage } from "@napuketto/kernel";
import { ChatType, ElementType, MsgApi } from "@napuketto/kernel";
import { expect, it } from "vitest";
import { createOb11ActionRegistry } from "../../src/onebot11/action/index.js";
import type { OneBotApiOptions } from "../../src/onebot11/api/onebot-api.js";
import { OneBotApi } from "../../src/onebot11/api/onebot-api.js";
import { stub } from "../internal/stub.js";

const self = { nickname: "Sender", uin: "123", uid: "u_sender" };
const success = { result: 0, errMsg: "" };
const literal = " [CQ:at,qq=123] &amp; &, <tag> &#91;&#93;&#44; ";

function fixture() {
    const outbox: RawMessage[] = [];
    const service = stub<NodeIKernelMsgService>({
        generateMsgUniqueId: () => "8000000042",
        sendMsg: async (_id, peer, elements) => {
            outbox.push({
                ...peer,
                msgId: peer.guildId ?? "",
                msgSeq: "42",
                msgType: 2,
                msgTime: "1760000100",
                peerUin: peer.chatType === ChatType.GROUP ? peer.peerUid : self.uin,
                peerName: "Fixture",
                sendNickName: self.nickname,
                senderUid: self.uid,
                senderUin: self.uin,
                elements,
            });
            return success;
        },
        recallMsg: async () => success,
        getMsgs: async () => ({ ...success, msgList: [] }),
        getMsgsByMsgId: async (peer, ids) => ({
            ...success,
            msgList: outbox.filter(
                (message) =>
                    message.chatType === peer.chatType &&
                    message.peerUid === peer.peerUid &&
                    ids.includes(message.msgId),
            ),
        }),
    });
    const msgApi = new MsgApi(stub<NodeIQQNTWrapperSession>({ getMsgService: () => service }));
    const api = new OneBotApi(stub<OneBotApiOptions>({ msgApi, self }));
    const registry = createOb11ActionRegistry({ api });
    async function call(name: string, payload: unknown) {
        const action = registry.get(name);
        if (action === undefined) throw new Error(`缺少动作 ${name}`);
        return await action.handle(payload);
    }
    return { call, outbox };
}

it.each([
    { action: "send_group_msg", target: { group_id: 10002 } },
    { action: "send_private_msg", target: { user_id: 123 } },
    { action: "send_msg", target: { message_type: "group", group_id: 10002 } },
])("$action 开启 auto_escape 时发送并取回原样文本", async ({ action, target }) => {
    const { call, outbox } = fixture();
    const sent = await call(action, { ...target, message: literal, auto_escape: true });

    expect(sent).toMatchObject({ retcode: 0, data: { message_id: expect.any(Number) } });
    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.elements).toEqual([
        { elementType: ElementType.TEXT, textElement: { content: literal } },
    ]);
    expect(await call("get_msg", sent.data)).toMatchObject({
        retcode: 0,
        data: {
            message: [{ type: "text", data: { text: literal } }],
            raw_message:
                " &#91;CQ:at,qq=123&#93; &amp;amp; &amp;, <tag> &amp;#91;&amp;#93;&amp;#44; ",
        },
    });
});

it.each([
    { label: "省略 auto_escape", params: {} },
    { label: "显式关闭 auto_escape", params: { auto_escape: false } },
])("$label 时按 CQ 码解析提及并解码文本实体", async ({ params }) => {
    const { call, outbox } = fixture();
    const sent = await call("send_group_msg", {
        group_id: 10002,
        message: literal,
        ...params,
    });

    expect(sent).toMatchObject({ retcode: 0, data: { message_id: expect.any(Number) } });
    expect(outbox[0]?.elements).toMatchObject([
        { elementType: ElementType.TEXT, textElement: { content: " " } },
        { elementType: ElementType.TEXT, textElement: { atNtUid: self.uid } },
        { elementType: ElementType.TEXT, textElement: { content: " & &, <tag> [], " } },
    ]);
    expect(await call("get_msg", sent.data)).toMatchObject({
        retcode: 0,
        data: {
            message: [
                { type: "text", data: { text: " " } },
                { type: "at", data: { qq: "123" } },
                { type: "text", data: { text: " & &, <tag> [], " } },
            ],
        },
    });
});

it("消息段数组里的文本忽略 auto_escape", async () => {
    const { call, outbox } = fixture();
    const message = [{ type: "text", data: { text: literal } }];
    const sent = await call("send_group_msg", { group_id: 10002, message, auto_escape: true });

    expect(sent).toMatchObject({ retcode: 0, data: { message_id: expect.any(Number) } });
    expect(outbox[0]?.elements).toEqual([
        { elementType: ElementType.TEXT, textElement: { content: literal } },
    ]);
    expect(await call("get_msg", sent.data)).toMatchObject({ retcode: 0, data: { message } });
});
