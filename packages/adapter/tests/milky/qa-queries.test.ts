import {
    ChatType,
    GroupApi,
    GroupCache,
    type GroupListener,
    GroupListUpdateType,
    type GroupMember,
    MsgApi,
    type NodeIKernelGroupService,
    type NodeIKernelMsgService,
    type NodeIQQNTWrapperSession,
    NTEventChannel,
    type RawMessage,
} from "@napuketto/kernel";
import { expect, it } from "vitest";
import { createMilkyActionRegistry } from "../../src/milky/action/index.js";
import { MilkyApi, type MilkyApiOptions } from "../../src/milky/api.js";
import { MessageSeqIndex } from "../../src/milky/helper/state/seq-index.js";
import { stub } from "../internal/stub.js";

const GROUP = "10001";
const MEMBERS: GroupMember[] = Array.from({ length: 4 }, (_, index) => ({
    uid: `u_${index}`,
    uin: String(20001 + index),
}));
const DETAIL = {
    groupCode: GROUP,
    groupName: "回归测试群",
    memberNum: 4,
    maxMemberNum: 200,
    groupCreateTime: 1700000000,
};

function rawMessage(seq: number): RawMessage {
    return {
        chatType: ChatType.GROUP,
        msgId: `message-${seq}`,
        msgSeq: String(seq),
        msgTime: "1760000000",
        msgType: 2,
        peerUid: GROUP,
        peerUin: GROUP,
        peerName: DETAIL.groupName,
        senderUid: "u_0",
        senderUin: "20001",
        sendNickName: "成员",
        elements: [],
    };
}

function fixture(options: { cached: boolean; missingDetail?: boolean; includeAnchor?: boolean }) {
    let detail = DETAIL;
    let members = MEMBERS;
    const channel = new NTEventChannel<GroupListener, "Group">("Group");
    const history = Array.from({ length: 9 }, (_, index) => rawMessage(25 - 2 * index));
    const session = stub<NodeIQQNTWrapperSession>({
        getGroupService: () =>
            stub<NodeIKernelGroupService>({
                getGroupList: async () => ({ result: 0, errMsg: "" }),
                getGroupDetailInfo: async () => {
                    if (options.missingDetail) {
                        return { result: 1, errMsg: "missing detail" };
                    }
                    channel.emit("Group/onGroupDetailInfoChange", detail);
                    return { result: 0, errMsg: "", groupInfo: detail };
                },
                getAllMemberList: async (_, forceFetch) => {
                    const returned = forceFetch ? members : members.slice(0, 2);
                    return {
                        errCode: 0,
                        errMsg: "",
                        result: {
                            ids: returned.map(({ uid }, index) => ({ uid, index })),
                            finish: forceFetch,
                            hasRobot: false,
                            infos: new Map(returned.map((member) => [member.uid, member])),
                        },
                    };
                },
            }),
        getMsgService: () =>
            stub<NodeIKernelMsgService>({
                sendMsg: async () => ({ result: 0, errMsg: "" }),
                recallMsg: async () => ({ result: 0, errMsg: "" }),
                getMsgs: async (peer, anchor, count) => {
                    if (peer.chatType !== ChatType.GROUP || peer.peerUid !== GROUP) {
                        return { result: 0, errMsg: "", msgList: [] };
                    }
                    const index = history.findIndex(({ msgId }) => msgId === anchor);
                    const start = anchor === "" ? 0 : index + (options.includeAnchor ? 0 : 1);
                    const cap = anchor === "" ? 1 : 3;
                    return {
                        result: 0,
                        errMsg: "",
                        msgList: history.slice(start, start + Math.min(count, cap)),
                    };
                },
                getMsgsByMsgId: async (_, ids) => ({
                    result: 0,
                    errMsg: "",
                    msgList: history.filter(({ msgId }) => ids.includes(msgId)),
                }),
            }),
    });
    const groupApi = new GroupApi(session, { channel });
    const groupCache = options.cached ? new GroupCache({ channel, groupApi }) : undefined;
    groupCache?.register();
    const api = new MilkyApi(
        stub<MilkyApiOptions>({
            msgApi: new MsgApi(session),
            groupApi,
            groupCache,
            self: { uin: "20001", nickname: "机器人" },
        }),
        new MessageSeqIndex(),
    );
    const registry = createMilkyActionRegistry({ api });
    return {
        groupCache,
        channel,
        setDetail: (groupName: string) => {
            detail = { ...DETAIL, groupName };
        },
        setMembers: (next: GroupMember[]) => {
            members = next;
        },
        run: async (name: string, payload: unknown) => {
            const action = registry.get(name);
            if (action === undefined) throw new Error(`缺少动作 ${name}`);
            return action.handle(payload);
        },
    };
}

it("no_cache 拉取全量成员并替换部分缓存，群详情刷新后也可由缓存读取", async () => {
    const { run, channel, groupCache, setDetail, setMembers } = fixture({ cached: true });
    try {
        channel.emit("Group/onGroupDetailInfoChange", { ...DETAIL, groupName: "旧群名" });
        const partial = [...MEMBERS.slice(0, 2), { uid: "u_old", uin: "20010" }];
        setMembers(partial);
        channel.emit("Group/onMemberListChange", {
            sceneId: GROUP,
            infos: new Map(partial.map((member) => [member.uid, member])),
            ids: [],
            hasPrev: false,
            hasNext: true,
            hasRobot: false,
        });
        const group = { group_id: Number(GROUP) };
        expect(await run("get_group_member_list", group)).toMatchObject({
            data: { members: partial.map(({ uin }) => ({ user_id: Number(uin) })) },
        });
        setMembers(MEMBERS);
        const refreshed = await run("get_group_member_list", { ...group, no_cache: true });
        expect(refreshed).toMatchObject({
            status: "ok",
            data: { members: MEMBERS.map(({ uin }) => ({ user_id: Number(uin) })) },
        });
        expect(await run("get_group_member_list", group)).toEqual(refreshed);

        expect(await run("get_group_info", group)).toMatchObject({
            data: { group: { group_name: "旧群名" } },
        });
        setDetail("新群名");
        const detail = await run("get_group_info", { ...group, no_cache: true });
        expect(detail).toMatchObject({ data: { group: { group_name: "新群名" } } });
        expect(await run("get_group_info", group)).toEqual(detail);
    } finally {
        groupCache?.dispose();
    }
});

const QUERY = { message_scene: "group", peer_id: Number(GROUP), limit: 5 };

it.each([true, false])(
    "原生短页下补满历史并返回无重复游标（原生含游标：%s）",
    async (includeAnchor) => {
        const { run } = fixture({ cached: false, includeAnchor });
        const page = await run("get_history_messages", QUERY);
        expect(page).toMatchObject({
            status: "ok",
            data: {
                messages: [17, 19, 21, 23, 25].map((message_seq) => ({
                    message_seq,
                    group: {
                        group_name: DETAIL.groupName,
                        member_count: 4,
                        max_member_count: 200,
                        created_time: 1700000000,
                    },
                })),
                next_message_seq: 15,
            },
        });
        expect(
            await run("get_history_messages", { ...QUERY, start_message_seq: 15, limit: 4 }),
        ).toMatchObject({
            data: {
                messages: [9, 11, 13, 15].map((message_seq) => ({ message_seq })),
                next_message_seq: null,
            },
        });
    },
);

it("群详情不可用时，用群列表填充历史消息的群名和人数", async () => {
    const { run, channel, groupCache } = fixture({
        cached: true,
        missingDetail: true,
        includeAnchor: true,
    });
    try {
        channel.emit("Group/onGroupListUpdate", GroupListUpdateType.ALL, [
            { groupCode: GROUP, groupName: "群列表中的名称", memberCount: 4, maxMember: 200 },
        ]);
        expect(await run("get_history_messages", { ...QUERY, limit: 1 })).toMatchObject({
            data: {
                messages: [
                    {
                        group: {
                            group_name: "群列表中的名称",
                            member_count: 4,
                            max_member_count: 200,
                        },
                    },
                ],
                next_message_seq: 23,
            },
        });
    } finally {
        groupCache?.dispose();
    }
});

it.each([true, false])(
    "get_history_messages(friend) 跳过 grayTip 占位消息且不产生重复 next_message_seq 边界（原生含游标：%s）",
    async (includeAnchor) => {
        const friendUid = "u_friend_30001";
        const friendUin = "30001";
        const c2cNormal = (seq: number, text: string): RawMessage => ({
            chatType: ChatType.C2C,
            msgId: `c2c-${seq}`,
            msgSeq: String(seq),
            msgTime: "1760000000",
            msgType: 2,
            peerUid: friendUid,
            peerUin: friendUin,
            peerName: "好友A",
            senderUid: friendUid,
            senderUin: friendUin,
            sendNickName: "好友A",
            elements: [{ elementType: 1, textElement: { content: text } }],
        });
        const c2cGrayTip = (id: string, seq: number): RawMessage => ({
            chatType: ChatType.C2C,
            msgId: id,
            msgSeq: String(seq),
            msgTime: "1760000000",
            msgType: 5,
            peerUid: friendUid,
            peerUin: friendUin,
            peerName: "好友A",
            senderUid: "",
            senderUin: "0",
            sendNickName: "",
            elements: [{ elementType: 8, grayTipElement: { subElementType: 1 } }],
        });
        const c2cHistory: RawMessage[] = [
            c2cNormal(10, "msg 10"),
            c2cGrayTip("c2c-10-gray", 10),
            c2cGrayTip("c2c-9-gray-a", 9),
            c2cGrayTip("c2c-9-gray-b", 9),
            c2cNormal(8, "msg 8"),
            c2cNormal(7, "msg 7"),
        ];
        const session = stub<NodeIQQNTWrapperSession>({
            getGroupService: () =>
                stub<NodeIKernelGroupService>({
                    getGroupList: async () => ({ result: 0, errMsg: "" }),
                    getGroupDetailInfo: async () => ({ result: 1, errMsg: "unused" }),
                    getAllMemberList: async () => ({
                        errCode: 0,
                        errMsg: "",
                        result: { ids: [], finish: true, hasRobot: false, infos: new Map() },
                    }),
                    getUidByUins: async () => ({
                        errCode: 0,
                        errMsg: "",
                        uids: new Map([[friendUin, friendUid]]),
                    }),
                }),
            getMsgService: () =>
                stub<NodeIKernelMsgService>({
                    sendMsg: async () => ({ result: 0, errMsg: "" }),
                    recallMsg: async () => ({ result: 0, errMsg: "" }),
                    getMsgs: async (peer, anchor, count) => {
                        if (peer.chatType !== ChatType.C2C || peer.peerUid !== friendUid) {
                            return { result: 0, errMsg: "", msgList: [] };
                        }
                        const index = c2cHistory.findIndex(({ msgId }) => msgId === anchor);
                        const start = anchor === "" ? 0 : index + (includeAnchor ? 0 : 1);
                        // 故意每次最多返回 2 条，强制中间页出现纯 grayTip 页
                        return {
                            result: 0,
                            errMsg: "",
                            msgList: c2cHistory.slice(start, start + Math.min(count, 2)),
                        };
                    },
                    getMsgsByMsgId: async (_, ids) => ({
                        result: 0,
                        errMsg: "",
                        msgList: c2cHistory.filter(({ msgId }) => ids.includes(msgId)),
                    }),
                }),
        });
        const api = new MilkyApi(
            stub<MilkyApiOptions>({
                msgApi: new MsgApi(session),
                groupApi: new GroupApi(session),
                self: { uin: "20001", nickname: "机器人" },
            }),
            new MessageSeqIndex(),
        );
        const action = createMilkyActionRegistry({ api }).get("get_history_messages");
        if (action === undefined) throw new Error("缺少动作 get_history_messages");

        const first = await action.handle({
            message_scene: "friend",
            peer_id: Number(friendUin),
            limit: 1,
        });
        expect(first).toMatchObject({
            status: "ok",
            data: {
                messages: [{ message_seq: 10, sender_id: Number(friendUin) }],
                next_message_seq: 8,
            },
        });

        const second = await action.handle({
            message_scene: "friend",
            peer_id: Number(friendUin),
            start_message_seq: 8,
            limit: 5,
        });
        expect(second).toMatchObject({
            status: "ok",
            data: {
                messages: [
                    { message_seq: 7, sender_id: Number(friendUin) },
                    { message_seq: 8, sender_id: Number(friendUin) },
                ],
                next_message_seq: null,
            },
        });
    },
);
