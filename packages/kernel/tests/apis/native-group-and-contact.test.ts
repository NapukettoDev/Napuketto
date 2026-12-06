import { afterEach, expect, it, vi } from "vitest";
import { GroupApi } from "../../src/apis/group/group.js";
import { MsgApi } from "../../src/apis/msg/msg-api.js";
import { RecentContactApi } from "../../src/apis/social/recent-contact.js";
import { hasFunctionProp } from "../../src/infra/type-guards.js";
import {
    ChatType,
    type GroupMember,
    type NodeIKernelGroupService,
    type NodeIKernelMsgService,
    type NodeIKernelRecentContactService,
    type NodeIQQNTWrapperSession,
} from "../../src/types/index.js";
import type { GroupMemberPageResult } from "../../src/types/services/group-service.js";

const success = { result: 0, errMsg: "success" };

function notUsed(): never {
    throw new Error("意外调用原生方法");
}

function nativeStub<T>(part: Partial<T>): T {
    return part as T;
}

function groupSession(part: Partial<NodeIKernelGroupService>): NodeIQQNTWrapperSession {
    const service = nativeStub<NodeIKernelGroupService>({
        getGroupList: notUsed,
        getGroupDetailInfo: notUsed,
        getAllMemberList: notUsed,
        ...part,
    });
    return nativeStub<NodeIQQNTWrapperSession>({
        getGroupService: () => service,
        getMsgService: () => nativeStub<NodeIKernelMsgService>({ getMsgsByMsgId: notUsed }),
    });
}

function memberPage(start: number, size: number, finish: boolean): GroupMemberPageResult {
    const ids = Array.from({ length: size }, (_, offset) => ({
        uid: `u_${start + offset}`,
        index: start + offset,
    }));
    const infos = new Map<string, GroupMember>(
        ids.map(({ uid, index }) => [
            uid,
            { uid, uin: String(1000 + index), joinTime: 1700000000 + index, lastSpeakTime: 0 },
        ]),
    );
    return { errCode: 0, errMsg: "", result: { ids, infos, finish, hasRobot: false } };
}

afterEach(() => {
    vi.useRealTimers();
});

it("保留原生嵌套成员 Map 中的数字时间并按场景游标续拉", async () => {
    let activeScene = false;
    const session = groupSession({
        getAllMemberList: async (group, force) =>
            group === "123" && force ? memberPage(0, 2, false) : memberPage(0, 4, true),
        createMemberListScene: (group, source) => {
            activeScene = group === "123" && source === 1;
            return activeScene ? "scene" : "";
        },
        getNextMemberList: async (scene, cursor) => {
            if (!activeScene || scene !== "scene" || cursor.uid !== "u_1" || cursor.index !== 1) {
                throw new Error("无效的原生分页游标");
            }
            return memberPage(2, 2, true);
        },
        destroyMemberListScene: () => {
            activeScene = false;
        },
    });
    const api = new GroupApi(session);
    const expected = [...(memberPage(0, 4, true).result?.infos.values() ?? [])];
    await expect(api.getGroupMemberList("123")).resolves.toEqual(expected);
    await expect(api.getGroupMemberList("123", true)).resolves.toEqual(expected);
    expect(activeScene).toBe(false);
});

it("拒绝无法前进的群成员分页并销毁场景", async () => {
    const destroy = vi.fn();
    const session = groupSession({
        getAllMemberList: async () => memberPage(0, 1, false),
        createMemberListScene: () => "stuck",
        getNextMemberList: async () => memberPage(0, 1, false),
        destroyMemberListScene: destroy,
    });
    await expect(new GroupApi(session).getGroupMemberList("123")).rejects.toMatchObject({
        code: "INVALID_STATE",
        message: expect.stringContaining("游标"),
    });
    expect(destroy).toHaveBeenCalledWith("stuck");
});

it("从独立群详情事件读取数据，忽略先到的其他群详情并处理同步回调", async () => {
    const detail = { groupCode: "123", groupName: "测试群", memberNum: 4, maxMemberNum: 200 };
    let listener: unknown;
    const session = groupSession({
        addKernelGroupListener: (value) => {
            listener = value;
            return 1;
        },
        removeKernelGroupListener: () => {
            listener = undefined;
        },
        getGroupDetailInfo: async (group, source) => {
            if (!hasFunctionProp(listener, "onGroupDetailInfoChange")) {
                throw new Error("未注册群详情回调");
            }
            expect(source).toBe(0);
            listener.onGroupDetailInfoChange({ ...detail, groupCode: "456" });
            listener.onGroupDetailInfoChange({ ...detail, groupCode: group });
            return success;
        },
    });
    await expect(new GroupApi(session).getGroupInfo("123")).resolves.toEqual(detail);
    expect(listener).toBeUndefined();
});

it("群详情仅返回成功回执时会超时并释放原生监听", async () => {
    vi.useFakeTimers();
    const remove = vi.fn();
    const session = groupSession({
        addKernelGroupListener: () => 1,
        removeKernelGroupListener: remove,
        getGroupDetailInfo: async () => success,
    });
    const rejected = expect(new GroupApi(session).getGroupInfo("123")).rejects.toMatchObject({
        code: "TIMEOUT",
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await rejected;
    expect(remove).toHaveBeenCalledWith(1);
});

it("用无参刷新回执与 relation 数据筛选置顶好友和群", async () => {
    let refreshed = false;
    const service = nativeStub<NodeIKernelRecentContactService>({
        async getRecentContactList(...args: []) {
            if (args.length !== 0) {
                throw Error("原生接口不接受参数");
            }
            refreshed = true;
            return success;
        },
        getRecentContactInfos: async () => ({
            ...success,
            relation: refreshed
                ? [
                      { peerUid: "u_friend", peerUin: "200", chatType: ChatType.C2C, topFlag: 1 },
                      { peerUid: "123", chatType: ChatType.GROUP, topFlag: 1 },
                      { peerUid: "456", chatType: ChatType.GROUP, topFlag: 0 },
                      { peerUid: "", chatType: ChatType.C2C, topFlag: 1 },
                      { peerUid: "u_other", chatType: 0, topFlag: 1 },
                  ]
                : [],
        }),
    });
    const api = new RecentContactApi(
        nativeStub<NodeIQQNTWrapperSession>({ getRecentContactService: () => service }),
    );
    await expect(api.getPinnedContacts()).resolves.toEqual([
        { peerUid: "u_friend", peerUin: "200", scene: "friend" },
        { peerUid: "123", scene: "group" },
    ]);
});

it("戳一戳按群聊/私聊实测签名传 UIN 并校验必填参数", async () => {
    const calls: [unknown, string, string][] = [];
    const service = nativeStub<NodeIKernelMsgService>({
        sendMsg: notUsed,
        recallMsg: notUsed,
        getMsgs: notUsed,
        sendNudge: async (peer, arg2, arg3) => {
            calls.push([peer, arg2, arg3]);
            if (
                peer.chatType === ChatType.GROUP &&
                peer.peerUid === "123" &&
                arg2 === "300" &&
                arg3 === "123"
            ) {
                return success;
            }
            if (
                peer.chatType === ChatType.C2C &&
                peer.peerUid === "u_friend" &&
                arg2 === "300" &&
                arg3 === "300"
            ) {
                return success;
            }
            if (
                peer.chatType === ChatType.C2C &&
                peer.peerUid === "u_friend" &&
                arg2 === "100" &&
                arg3 === "300"
            ) {
                return success;
            }
            return { result: -200, errMsg: "" };
        },
    });
    const api = new MsgApi(nativeStub<NodeIQQNTWrapperSession>({ getMsgService: () => service }));
    await expect(
        api.sendNudge({ chatType: ChatType.GROUP, peerUid: "123" }, { targetUin: "300" }),
    ).resolves.toBeUndefined();
    await expect(
        api.sendNudge(
            { chatType: ChatType.C2C, peerUid: "u_friend" },
            { targetUin: "300", callerUin: "100" },
        ),
    ).resolves.toBeUndefined();
    await expect(
        api.sendNudge({ chatType: ChatType.C2C, peerUid: "u_friend" }, { targetUin: "300" }),
    ).resolves.toBeUndefined();
    await expect(
        api.sendNudge(
            { chatType: ChatType.C2C, peerUid: "u_friend" },
            { targetUin: "300", callerUin: "100", isSelf: true },
        ),
    ).resolves.toBeUndefined();
    await expect(
        api.sendNudge(
            { chatType: ChatType.C2C, peerUid: "u_friend" },
            { targetUin: "100", peerUin: "300" },
        ),
    ).resolves.toBeUndefined();
    await expect(
        api.sendNudge({ chatType: ChatType.GROUP, peerUid: "123" }, { targetUin: "" }),
    ).rejects.toMatchObject({ code: "INVALID_PARAM" });
    await expect(
        api.sendNudge(
            { chatType: ChatType.C2C, peerUid: "u_friend" },
            { targetUin: "300", isSelf: true },
        ),
    ).rejects.toMatchObject({ code: "INVALID_PARAM" });
    await expect(
        api.sendNudge({ chatType: ChatType.GROUP, peerUid: "123" }, { targetUin: "999" }),
    ).rejects.toThrow("result=-200");
    expect(calls).toEqual([
        [{ chatType: ChatType.GROUP, peerUid: "123", guildId: "" }, "300", "123"],
        [{ chatType: ChatType.C2C, peerUid: "u_friend", guildId: "" }, "300", "300"],
        [{ chatType: ChatType.C2C, peerUid: "u_friend", guildId: "" }, "300", "300"],
        [{ chatType: ChatType.C2C, peerUid: "u_friend", guildId: "" }, "100", "300"],
        [{ chatType: ChatType.C2C, peerUid: "u_friend", guildId: "" }, "100", "300"],
        [{ chatType: ChatType.GROUP, peerUid: "123", guildId: "" }, "999", "123"],
    ]);
});

it("getGroupRemainAtTimes 兼容 QQNT 9.9.37 大写计数键与小写键", async () => {
    const groupService = nativeStub<NodeIKernelGroupService>({
        getGroupList: notUsed,
        getGroupDetailInfo: notUsed,
        getAllMemberList: notUsed,
        getGroupRemainAtTimes: async (groupCode) =>
            groupCode === "123"
                ? {
                      errCode: 0,
                      errMsg: "",
                      atInfo: {
                          canAtAll: true,
                          RemainAtAllCountForUin: 10,
                          RemainAtAllCountForGroup: 20,
                          atTimesMsg: "剩余10次",
                          canNotAtAllMsg: "",
                      },
                  }
                : {
                      errCode: 0,
                      errMsg: "",
                      atInfo: {
                          canAtAll: false,
                          remainAtAllCountForUin: 0,
                          remainAtAllCountForGroup: 5,
                          atTimesMsg: "",
                          canNotAtAllMsg: "次数已用完",
                      },
                  },
    });
    const api = new GroupApi(
        nativeStub<NodeIQQNTWrapperSession>({
            getGroupService: () => groupService,
            getMsgService: () => nativeStub<NodeIKernelMsgService>({ getMsgsByMsgId: notUsed }),
        }),
    );
    await expect(api.getGroupRemainAtTimes("123")).resolves.toEqual({
        canAtAll: true,
        remainAtAllCountForUin: 10,
        remainAtAllCountForGroup: 20,
    });
    await expect(api.getGroupRemainAtTimes("456")).resolves.toEqual({
        canAtAll: false,
        remainAtAllCountForUin: 0,
        remainAtAllCountForGroup: 5,
    });
});
