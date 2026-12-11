import type {
    Group,
    GroupListener,
    NodeIKernelGroupService,
    NodeIKernelMsgService,
    NodeIQQNTWrapperSession,
} from "@napuketto/kernel";
import { GroupApi, GroupCache, GroupListUpdateType, NTEventChannel } from "@napuketto/kernel";
import { expect, it, vi } from "vitest";
import { createSocialActions } from "../../../../adapter/src/milky/action/social.js";
import type { MilkyApi } from "../../../../adapter/src/milky/api.js";
import { createOb11ActionRegistry } from "../../../../adapter/src/onebot11/action/index.js";
import type { OneBotApiOptions } from "../../../../adapter/src/onebot11/api/onebot-api.js";
import { OneBotApi } from "../../../../adapter/src/onebot11/api/onebot-api.js";
import {
    createGuildActions,
    type GuildActionDeps,
} from "../../../../adapter/src/satori/action/guild.js";
import { stub } from "../../../../adapter/tests/internal/stub.js";
import { createIpcActions, type IpcApiContext } from "../../../src/host/ipc/actions.js";

it("OB11、Milky、Satori 与 IPC 同时查询群列表，共用一次原生刷新并返回各自动作结果", async () => {
    const channel = new NTEventChannel<GroupListener, "Group">("Group");
    const nativeReply = Promise.withResolvers<{ result: number; errMsg: string }>();
    const getGroupList = vi.fn<NodeIKernelGroupService["getGroupList"]>(() => nativeReply.promise);
    const group = stub<NodeIKernelGroupService>({
        getGroupList,
        getGroupDetailInfo: vi.fn(),
        getAllMemberList: vi.fn(),
    });
    const msg = stub<NodeIKernelMsgService>({ getMsgsByMsgId: vi.fn() });
    const session = stub<NodeIQQNTWrapperSession>({
        getGroupService: () => group,
        getMsgService: () => msg,
    });
    const groupApi = new GroupApi(session, { channel });
    using groupCache = new GroupCache({ channel, groupApi });
    groupCache.register();
    const deps = { groupApi, groupCache, self: { uin: "10001", nickname: "fixture" } };
    const ob11Api = new OneBotApi(stub<OneBotApiOptions>(deps));
    const ob11 = createOb11ActionRegistry({ api: ob11Api }).get("get_group_list");
    const milky = createSocialActions(stub<MilkyApi>(deps)).find(
        (action) => action.name === "get_group_list",
    );
    const satori = createGuildActions(stub<GuildActionDeps>(deps)).find(
        (action) => action.name === "guild.list",
    );
    const ipc = createIpcActions(stub<IpcApiContext>(deps)).get("group.getGroupList");
    if (ob11 === undefined || milky === undefined || satori === undefined || ipc === undefined) {
        throw new Error("缺少群列表动作");
    }

    const calls = [ob11.handle({}), milky.handle({}), satori.run({}), ipc({})];
    const summary: Group = {
        groupCode: "10002",
        groupName: "fixture group",
        memberCount: 3,
        maxMember: 100,
    };
    channel.emit("Group/onGroupListUpdate", GroupListUpdateType.ALL, [summary]);
    nativeReply.resolve({ result: 0, errMsg: "" });
    const [ob11Result, milkyResult, satoriResult, ipcResult] = await Promise.all(calls);
    expect(ob11Result).toMatchObject({
        retcode: 0,
        data: [{ group_id: 10002, group_name: "fixture group" }],
    });
    expect(milkyResult).toMatchObject({
        retcode: 0,
        data: { groups: [{ group_id: 10002, group_name: "fixture group" }] },
    });
    expect(satoriResult).toEqual({ data: [{ id: "10002", name: "fixture group" }] });
    expect(ipcResult).toEqual([summary]);
    expect(getGroupList).toHaveBeenCalledExactlyOnceWith(true);
});
