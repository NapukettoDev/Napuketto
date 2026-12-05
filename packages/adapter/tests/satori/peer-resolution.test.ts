import {
    ChatType,
    FriendApi,
    GroupApi,
    GroupCache,
    type GroupListener,
    GroupListUpdateType,
    MsgApi,
    type MsgListener,
    type NodeIKernelBuddyService,
    type NodeIKernelGroupService,
    type NodeIKernelMsgService,
    type NodeIQQNTWrapperSession,
    NTEventChannel,
    type RawMessage,
} from "@napuketto/kernel";
import { EventBroadcaster } from "@napuketto/network";
import { expect, it, vi } from "vitest";
import { createSatoriActionRegistry } from "../../src/satori/action/index.js";
import { SatoriApi, type SatoriApiOptions } from "../../src/satori/api/satori-api.js";
import { satoriConfigSchema, toLogin } from "../../src/satori/helper/index.js";
import { assembleSatoriTransports } from "../../src/satori/transport.js";
import { stub } from "../internal/stub.js";

const GROUP = "10010";
const FRIEND = "10020";
const SELF = { uin: "10001", nickname: "机器人" };
let nextPort = 36260;
const HISTORY: RawMessage = {
    msgId: "history-id",
    msgTime: "1760000000",
    msgSeq: "7",
    msgType: 2,
    chatType: ChatType.GROUP,
    peerUid: GROUP,
    peerUin: GROUP,
    peerName: "测试群",
    senderUid: "u_sender",
    senderUin: FRIEND,
    sendNickName: "成员",
    elements: [],
};

function fixture(sendResult: "success" | "failed" | "hang" | "reject" = "success") {
    const port = nextPort++;
    let detailReady = false;
    const entered = Promise.withResolvers<void>();
    const msgChannel = new NTEventChannel<MsgListener, "Msg">("Msg");
    const groupChannel = new NTEventChannel<GroupListener, "Group">("Group");
    const session = stub<NodeIQQNTWrapperSession>({
        getBuddyService: () =>
            stub<NodeIKernelBuddyService>({
                getBuddyListFromCache: async () => [
                    {
                        categoryId: 0,
                        categorySortId: 0,
                        categroyName: "好友",
                        categroyMbCount: 1,
                        onlineCount: 0,
                        buddyList: [{ uid: "u_friend", uin: FRIEND }],
                    },
                ],
                getBuddyNick: () => new Map(),
                getBuddyRemark: () => new Map(),
            }),
        getGroupService: () =>
            stub<NodeIKernelGroupService>({
                getGroupList: async () => ({ result: 0, errMsg: "" }),
                getGroupDetailInfo: async (groupCode) => {
                    if (groupCode === GROUP && detailReady) {
                        const info = {
                            groupCode,
                            groupName: "测试群",
                            memberNum: 4,
                            maxMemberNum: 200,
                        };
                        groupChannel.emit("Group/onGroupDetailInfoChange", info);
                        return { result: 0, errMsg: "", groupInfo: info };
                    }
                    return { result: 1, errMsg: "not found" };
                },
                getAllMemberList: async () => ({
                    errCode: 0,
                    errMsg: "",
                    result: { ids: [], infos: new Map(), finish: true, hasRobot: false },
                }),
            }),
        getMsgService: () =>
            stub<NodeIKernelMsgService>({
                generateMsgUniqueId: (_, time) => time,
                getMsgsByMsgId: async () => ({ result: 0, errMsg: "" }),
                recallMsg: async () => ({ result: 0, errMsg: "" }),
                getMsgs: async (peer, cursor) => ({
                    result: 0,
                    errMsg: "",
                    msgList:
                        peer.chatType === ChatType.GROUP && peer.peerUid === GROUP && cursor === ""
                            ? [HISTORY]
                            : [],
                }),
                sendMsg: async (_, peer, elements) => {
                    entered.resolve();
                    if (sendResult === "reject") throw new Error("native send rejected");
                    if (
                        sendResult !== "hang" &&
                        peer.chatType === ChatType.GROUP &&
                        peer.peerUid === GROUP &&
                        elements[0]?.textElement?.content === "hello"
                    ) {
                        msgChannel.emit("Msg/onMsgInfoListUpdate", [
                            {
                                ...HISTORY,
                                guildId: peer.guildId ?? null,
                                msgId: "confirmed",
                                sendStatus: sendResult === "failed" ? 0 : 2,
                            },
                        ]);
                    }
                    return Promise.withResolvers<never>().promise;
                },
            }),
    });
    const groupApi = new GroupApi(session, { channel: groupChannel });
    const groupCache = new GroupCache({ channel: groupChannel, groupApi });
    groupCache.register();
    const api = new SatoriApi(
        stub<SatoriApiOptions>({
            groupApi,
            groupCache,
            friendApi: new FriendApi(session),
            msgApi: new MsgApi(session, msgChannel),
            self: SELF,
        }),
    );
    const registry = createSatoriActionRegistry({ api });
    const set = assembleSatoriTransports({
        config: satoriConfigSchema.parse({
            httpServers: [{ enabled: true, host: "127.0.0.1", port }],
        }),
        broadcaster: new EventBroadcaster(),
        registry,
        login: () => toLogin(SELF, 0, true),
    });
    return {
        set,
        api,
        post: (action: string, payload: unknown) => post(port, action, payload),
        sendEntered: entered.promise,
        enableDetail: () => {
            detailReady = true;
        },
        publishGroup: () => {
            groupChannel.emit("Group/onGroupListUpdate", GroupListUpdateType.ALL, [
                { groupCode: GROUP, groupName: "群列表名称", memberCount: 4, maxMember: 200 },
            ]);
        },
        close: async () => {
            await set.close();
            groupCache.dispose();
        },
    };
}

async function post(port: number, action: string, payload: unknown) {
    const response = await fetch(`http://127.0.0.1:${port}/v1/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json", connection: "close" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(3000),
    });
    const data: unknown = await response.json();
    return { status: response.status, data };
}

const CHANNEL = { channel_id: GROUP };

it("未知群详情异常返回错误，后续成功查询能恢复群频道、历史与发送", async () => {
    const f = fixture();
    try {
        await Promise.all(f.set.adapters.map((adapter) => adapter.open()));
        expect(await f.post("channel.get", CHANNEL)).toMatchObject({ status: 500 });
        expect(await f.post("message.create", { ...CHANNEL, content: "hello" })).toMatchObject({
            status: 500,
        });
        f.enableDetail();
        expect(await f.post("channel.get", CHANNEL)).toMatchObject({
            status: 200,
            data: { id: GROUP, type: 0, name: "测试群" },
        });
        expect(await f.post("message.list", CHANNEL)).toMatchObject({
            status: 200,
            data: { data: [{ id: "history-id" }] },
        });
        expect(await f.post("message.create", { ...CHANNEL, content: "hello" })).toMatchObject({
            status: 200,
            data: [{ id: "confirmed", content: "hello", channel: { id: GROUP, type: 0 } }],
        });
    } finally {
        await f.close();
    }
});

it("群列表可以确认群聊，好友列表可以确认私聊并保留 UID", async () => {
    const f = fixture();
    try {
        f.publishGroup();
        await Promise.all(f.set.adapters.map((adapter) => adapter.open()));
        expect(await f.post("channel.get", CHANNEL)).toMatchObject({
            status: 200,
            data: { id: GROUP, type: 0, name: "群列表名称" },
        });
        expect(await f.post("channel.get", { channel_id: FRIEND })).toMatchObject({
            status: 200,
            data: { id: FRIEND, type: 1 },
        });
        expect(await f.api.resolvePeer(FRIEND)).toEqual({
            chatType: ChatType.C2C,
            peerUid: "u_friend",
        });
    } finally {
        await f.close();
    }
});

it.each([
    ["failed", "sendStatus=0"],
    ["reject", "native send rejected"],
] as const)("原生发送终态 %s 通过 HTTP 返回失败", async (outcome, error) => {
    const f = fixture(outcome);
    try {
        f.publishGroup();
        await Promise.all(f.set.adapters.map((adapter) => adapter.open()));
        expect(await f.post("message.create", { ...CHANNEL, content: "hello" })).toMatchObject({
            status: 500,
            data: { error: expect.stringContaining(error) },
        });
    } finally {
        await f.close();
    }
});

it("原生发送与确认都未返回时，HTTP 返回确认超时", async () => {
    const f = fixture("hang");
    try {
        f.publishGroup();
        await Promise.all(f.set.adapters.map((adapter) => adapter.open()));
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const response = f.post("message.create", { ...CHANNEL, content: "hello" });
        await f.sendEntered;
        await vi.advanceTimersByTimeAsync(15_000);
        expect(await response).toMatchObject({
            status: 500,
            data: { error: expect.stringContaining("等待确认超时") },
        });
    } finally {
        vi.useRealTimers();
        await f.close();
    }
});
