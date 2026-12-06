import {
    ChatType,
    GroupApi,
    MsgApi,
    type NodeIKernelGroupService,
    type NodeIKernelMsgService,
    type NodeIQQNTWrapperSession,
    type Peer,
} from "@napuketto/kernel";
import { describe, expect, it } from "vitest";
import { createMilkyActionRegistry } from "../../src/milky/action/index.js";
import { MilkyApi, type MilkyApiOptions } from "../../src/milky/api.js";
import { MessageSeqIndex } from "../../src/milky/helper/state/seq-index.js";
import { stub } from "../internal/stub.js";

function setupNudgeHarness() {
    const calls: Array<{ peer: Peer; arg2: string; arg3: string }> = [];
    const session = stub<NodeIQQNTWrapperSession>({
        getMsgService: () =>
            stub<NodeIKernelMsgService>({
                sendMsg: async () => ({ result: 0, errMsg: "" }),
                recallMsg: async () => ({ result: 0, errMsg: "" }),
                getMsgs: async () => ({ result: 0, errMsg: "", msgList: [] }),
                getMsgsByMsgId: async () => ({ result: 0, errMsg: "", msgList: [] }),
                sendNudge: async (peer, arg2, arg3) => {
                    calls.push({ peer, arg2, arg3 });
                    return { result: 0, errMsg: "success" };
                },
            }),
        getGroupService: () =>
            stub<NodeIKernelGroupService>({
                getGroupList: async () => ({ result: 0, errMsg: "" }),
                getGroupDetailInfo: async () => ({ result: 1, errMsg: "unused" }),
                getAllMemberList: async () => ({
                    errCode: 0,
                    errMsg: "",
                    result: { ids: [], finish: true, hasRobot: false, infos: new Map() },
                }),
                getUidByUins: async (uins) => ({
                    errCode: 0,
                    errMsg: "",
                    uids: new Map(uins.map((uin) => [uin, `u_${uin}`])),
                }),
            }),
    });

    const api = new MilkyApi(
        stub<MilkyApiOptions>({
            msgApi: new MsgApi(session),
            groupApi: new GroupApi(session),
            self: { uin: "10001", nickname: "Bot" },
        }),
        new MessageSeqIndex(),
    );
    const registry = createMilkyActionRegistry({ api });

    return { calls, registry };
}

describe("Milky send_friend_nudge / send_group_nudge", () => {
    it("send_friend_nudge 默认及 is_self=false 时传入好友 uin 作为被戳者与对端 uin", async () => {
        const { calls, registry } = setupNudgeHarness();
        const action = registry.get("send_friend_nudge");
        expect(action).toBeDefined();
        if (action === undefined) return;

        await expect(action.handle({ user_id: 20002 })).resolves.toMatchObject({
            status: "ok",
            retcode: 0,
        });
        await expect(action.handle({ user_id: 20002, is_self: false })).resolves.toMatchObject({
            status: "ok",
            retcode: 0,
        });

        expect(calls).toEqual([
            {
                peer: { chatType: ChatType.C2C, peerUid: "u_20002", guildId: "" },
                arg2: "20002",
                arg3: "20002",
            },
            {
                peer: { chatType: ChatType.C2C, peerUid: "u_20002", guildId: "" },
                arg2: "20002",
                arg3: "20002",
            },
        ]);
    });

    it("send_friend_nudge 在 is_self=true 时传入自身 uin 作为被戳者、好友 uin 作为对端 uin", async () => {
        const { calls, registry } = setupNudgeHarness();
        const action = registry.get("send_friend_nudge");
        expect(action).toBeDefined();
        if (action === undefined) return;

        await expect(action.handle({ user_id: 20002, is_self: true })).resolves.toMatchObject({
            status: "ok",
            retcode: 0,
        });

        expect(calls).toEqual([
            {
                peer: { chatType: ChatType.C2C, peerUid: "u_20002", guildId: "" },
                arg2: "10001",
                arg3: "20002",
            },
        ]);
    });

    it("send_group_nudge 保持传入群内目标成员 uin 与群号", async () => {
        const { calls, registry } = setupNudgeHarness();
        const action = registry.get("send_group_nudge");
        expect(action).toBeDefined();
        if (action === undefined) return;

        await expect(action.handle({ group_id: 880001, user_id: 20002 })).resolves.toMatchObject({
            status: "ok",
            retcode: 0,
        });

        expect(calls).toEqual([
            {
                peer: { chatType: ChatType.GROUP, peerUid: "880001", guildId: "" },
                arg2: "20002",
                arg3: "880001",
            },
        ]);
    });
});
