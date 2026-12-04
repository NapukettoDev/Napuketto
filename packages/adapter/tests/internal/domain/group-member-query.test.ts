/**
 * 群成员单查与自身 uin↔uid 快捷路径单测
 *
 * 覆盖真实协议动作与回填链路：
 *  - OB11 `get_group_member_info`（自身快捷路径 / getUidByUins 未命中回退成员列表 /
 *    no_cache 直查 / member.uin 为空时不依赖 uidToUin / 真不在群返回 retcode=102）
 *  - Milky `get_group_member_info`（自身快捷路径 / 未命中回退 / no_cache / 真不在群 NOT_FOUND）
 *  - Satori `guild.member.get`（自身快捷路径 / 未命中回退 / 真不在群 NOT_FOUND）
 *  - OB11 / Milky 群消息 @ 机器人时 `uidToUin` 自身快捷路径（跳过不稳定的 getUinByUids）
 */
import type {
    FlashTransferApi,
    FriendApi,
    GroupApi,
    GroupCache,
    GroupMember,
    GroupNotifyApi,
    MsgApi,
    ProfileApi,
    ProfileLikeApi,
    RawMessage,
    RecentContactApi,
    RichMediaApi,
    TicketApi,
    WebApi,
} from "@napuketto/kernel";
import { ChatType, ElementType, NTGroupMemberRole } from "@napuketto/kernel";
import { describe, expect, it, vi } from "vitest";
import { createGroupQueryActions as createMilkyGroupQueryActions } from "../../../src/milky/action/group-query.js";
import { MilkyApi } from "../../../src/milky/api.js";
import { MilkyEnrichment } from "../../../src/milky/enrichment.js";
import { MessageSeqIndex } from "../../../src/milky/helper/state/seq-index.js";
import { createGroupQueryActions as createOb11GroupQueryActions } from "../../../src/onebot11/action/group/query.js";
import { OneBotApi } from "../../../src/onebot11/api/onebot-api.js";
import { Ob11Enrichment } from "../../../src/onebot11/enrichment.js";
import { toOb11MessageEvent } from "../../../src/onebot11/helper/message-event.js";
import { createGuildActions } from "../../../src/satori/action/guild.js";
import { SatoriApi } from "../../../src/satori/api/satori-api.js";
import { stub } from "../stub.js";

const GROUP_ID = 661952433;
const GROUP_CODE = String(GROUP_ID);
const SELF_UIN = 3889001122;
const SELF_UID = "u_bot_self";
const OTHER_UIN = 2248264185;
const OTHER_UID = "u_non_friend_member";
const MISSING_UIN = 999999999;

function makeMember(overrides: Partial<GroupMember> & { uid: string; uin: string }): GroupMember {
    return {
        nick: "成员昵称",
        cardName: "",
        role: NTGroupMemberRole.MEMBER,
        ...overrides,
    };
}

function makeOb11Env(opts?: {
    selfUid?: string | undefined;
    uinToUid?: (uins: string[]) => Promise<Map<string, string>>;
    uidToUin?: (uids: string[]) => Promise<Map<string, string>>;
    getGroupMemberInfo?: (groupCode: string, uids: string[]) => Promise<GroupMember[]>;
    getGroupMemberList?: (groupCode: string, forceRefresh?: boolean) => Promise<GroupMember[]>;
    getMember?: (groupCode: string, uid: string) => Promise<GroupMember | undefined>;
    getMembers?: (groupCode: string) => Promise<GroupMember[]>;
    withCache?: boolean;
}) {
    const uinToUid = vi.fn(opts?.uinToUid ?? (async () => new Map<string, string>()));
    const uidToUin = vi.fn(opts?.uidToUin ?? (async () => new Map<string, string>()));
    const getGroupMemberInfo = vi.fn(opts?.getGroupMemberInfo ?? (async () => []));
    const getGroupMemberList = vi.fn(opts?.getGroupMemberList ?? (async () => []));
    const getMember = vi.fn(opts?.getMember ?? (async () => undefined));
    const getMembers = vi.fn(opts?.getMembers ?? (async () => []));

    const groupApi = stub<GroupApi>({
        uinToUid,
        uidToUin,
        getGroupMemberInfo,
        getGroupMemberList,
    });
    const groupCache =
        opts?.withCache === false ? undefined : stub<GroupCache>({ getMember, getMembers });

    const api = new OneBotApi({
        msgApi: stub<MsgApi>({}),
        groupApi,
        groupNotifyApi: stub<GroupNotifyApi>({}),
        friendApi: stub<FriendApi>({}),
        ticketApi: stub<TicketApi>({}),
        richMediaApi: stub<RichMediaApi>({}),
        flashTransferApi: stub<FlashTransferApi>({}),
        profileApi: stub<ProfileApi>({}),
        profileLikeApi: stub<ProfileLikeApi>({}),
        webApi: stub<WebApi>({}),
        self: {
            uin: String(SELF_UIN),
            nickname: "NapukettoBot",
            ...(opts !== undefined && "selfUid" in opts
                ? { uid: opts.selfUid }
                : { uid: SELF_UID }),
        },
        groupCache,
    });

    const actions = createOb11GroupQueryActions(api);
    const getMemberInfo = actions.find((a) => a.name === "get_group_member_info");
    if (getMemberInfo === undefined) {
        throw new Error("missing OB11 get_group_member_info action");
    }

    return {
        api,
        getMemberInfo,
        spies: {
            uinToUid,
            uidToUin,
            getGroupMemberInfo,
            getGroupMemberList,
            getMember,
            getMembers,
        },
    };
}

function makeMilkyEnv(opts?: {
    selfUid?: string | undefined;
    uinToUid?: (uins: string[]) => Promise<Map<string, string>>;
    uidToUin?: (uids: string[]) => Promise<Map<string, string>>;
    getGroupMemberInfo?: (groupCode: string, uids: string[]) => Promise<GroupMember[]>;
    getGroupMemberList?: (groupCode: string, forceRefresh?: boolean) => Promise<GroupMember[]>;
    getMember?: (groupCode: string, uid: string) => Promise<GroupMember | undefined>;
    getMembers?: (groupCode: string) => Promise<GroupMember[]>;
    withCache?: boolean;
}) {
    const uinToUid = vi.fn(opts?.uinToUid ?? (async () => new Map<string, string>()));
    const uidToUin = vi.fn(opts?.uidToUin ?? (async () => new Map<string, string>()));
    const getGroupMemberInfo = vi.fn(opts?.getGroupMemberInfo ?? (async () => []));
    const getGroupMemberList = vi.fn(opts?.getGroupMemberList ?? (async () => []));
    const getMember = vi.fn(opts?.getMember ?? (async () => undefined));
    const getMembers = vi.fn(opts?.getMembers ?? (async () => []));

    const groupApi = stub<GroupApi>({
        uinToUid,
        uidToUin,
        getGroupMemberInfo,
        getGroupMemberList,
    });
    const groupCache =
        opts?.withCache === false ? undefined : stub<GroupCache>({ getMember, getMembers });

    const api = new MilkyApi(
        {
            msgApi: stub<MsgApi>({}),
            groupApi,
            friendApi: stub<FriendApi>({}),
            profileApi: stub<ProfileApi>({}),
            profileLikeApi: stub<ProfileLikeApi>({}),
            ticketApi: stub<TicketApi>({}),
            webApi: stub<WebApi>({}),
            groupNotifyApi: stub<GroupNotifyApi>({}),
            richMediaApi: stub<RichMediaApi>({}),
            flashTransferApi: stub<FlashTransferApi>({}),
            recentContactApi: stub<RecentContactApi>({}),
            self: {
                uin: String(SELF_UIN),
                nickname: "NapukettoBot",
                ...(opts !== undefined && "selfUid" in opts
                    ? { uid: opts.selfUid }
                    : { uid: SELF_UID }),
            },
            groupCache,
        },
        new MessageSeqIndex(),
    );

    const actions = createMilkyGroupQueryActions(api);
    const getMemberInfo = actions.find((a) => a.name === "get_group_member_info");
    if (getMemberInfo === undefined) {
        throw new Error("missing Milky get_group_member_info action");
    }

    return {
        api,
        getMemberInfo,
        spies: {
            uinToUid,
            uidToUin,
            getGroupMemberInfo,
            getGroupMemberList,
            getMember,
            getMembers,
        },
    };
}

describe("OB11 get_group_member_info 成员解析与自身快捷路径", () => {
    it("查询机器人自身：命中 selfUin→selfUid 快捷路径，跳过 uinToUid 与 uidToUin", async () => {
        const selfMember = makeMember({
            uid: SELF_UID,
            uin: "",
            nick: "机器人本体",
            cardName: "群内机器人",
            role: NTGroupMemberRole.ADMIN,
        });
        const { getMemberInfo, spies } = makeOb11Env({
            getMember: async (gc, uid) =>
                gc === GROUP_CODE && uid === SELF_UID ? selfMember : undefined,
        });

        const res = await getMemberInfo.handle({ group_id: GROUP_ID, user_id: SELF_UIN });
        expect(res.status).toBe("ok");
        expect(res.retcode).toBe(0);
        expect(res.data).toMatchObject({
            group_id: GROUP_ID,
            user_id: SELF_UIN,
            nickname: "机器人本体",
            card: "群内机器人",
            role: "admin",
        });
        expect(spies.uinToUid).not.toHaveBeenCalled();
        expect(spies.uidToUin).not.toHaveBeenCalled();
        expect(spies.getMember).toHaveBeenCalledWith(GROUP_CODE, SELF_UID);
    });

    it("查询机器人自身（no_cache=true）：直查 getGroupMemberInfo(selfUid) 跳过 uinToUid", async () => {
        const selfMember = makeMember({
            uid: SELF_UID,
            uin: String(SELF_UIN),
            nick: "机器人直查",
        });
        const { getMemberInfo, spies } = makeOb11Env({
            getGroupMemberInfo: async (gc, uids) =>
                gc === GROUP_CODE && uids.includes(SELF_UID) ? [selfMember] : [],
        });

        const res = await getMemberInfo.handle({
            group_id: GROUP_ID,
            user_id: SELF_UIN,
            no_cache: true,
        });
        expect(res.status).toBe("ok");
        expect(res.data).toMatchObject({
            group_id: GROUP_ID,
            user_id: SELF_UIN,
            nickname: "机器人直查",
        });
        expect(spies.uinToUid).not.toHaveBeenCalled();
        expect(spies.getGroupMemberInfo).toHaveBeenCalledWith(GROUP_CODE, [SELF_UID]);
    });

    it("查询 getUidByUins 未命中的普通群成员：回退 groupCache.getMembers 按 member.uin 匹配", async () => {
        const target = makeMember({
            uid: OTHER_UID,
            uin: String(OTHER_UIN),
            nick: "非好友群友",
            cardName: "热心群友",
        });
        const { getMemberInfo, spies } = makeOb11Env({
            uinToUid: async () => new Map(),
            getMembers: async (gc) => (gc === GROUP_CODE ? [target] : []),
        });

        const res = await getMemberInfo.handle({ group_id: GROUP_ID, user_id: OTHER_UIN });
        expect(res.status).toBe("ok");
        expect(res.data).toMatchObject({
            group_id: GROUP_ID,
            user_id: OTHER_UIN,
            nickname: "非好友群友",
            card: "热心群友",
        });
        expect(spies.uinToUid).toHaveBeenCalledWith([String(OTHER_UIN)]);
        expect(spies.getMembers).toHaveBeenCalledWith(GROUP_CODE);
        expect(spies.uidToUin).not.toHaveBeenCalled();
    });

    it("查询 getUidByUins 未命中的普通群成员（no_cache=true）：回退 getGroupMemberList 匹配", async () => {
        const target = makeMember({
            uid: OTHER_UID,
            uin: String(OTHER_UIN),
            nick: "直查群友",
        });
        const { getMemberInfo, spies } = makeOb11Env({
            uinToUid: async () => {
                throw new Error("getUidByUins failed");
            },
            getGroupMemberList: async (gc, force) => (gc === GROUP_CODE && force ? [target] : []),
        });

        const res = await getMemberInfo.handle({
            group_id: GROUP_ID,
            user_id: OTHER_UIN,
            no_cache: true,
        });
        expect(res.status).toBe("ok");
        expect(res.data).toMatchObject({
            group_id: GROUP_ID,
            user_id: OTHER_UIN,
            nickname: "直查群友",
        });
        expect(spies.getGroupMemberList).toHaveBeenCalledWith(GROUP_CODE, true);
    });

    it("查询真正不在群的成员：仍返回 retcode=102（NOT_FOUND）", async () => {
        const { getMemberInfo } = makeOb11Env({
            uinToUid: async () => new Map(),
            getMembers: async () => [makeMember({ uid: OTHER_UID, uin: String(OTHER_UIN) })],
        });

        const res = await getMemberInfo.handle({ group_id: GROUP_ID, user_id: MISSING_UIN });
        expect(res.status).toBe("failed");
        expect(res.retcode).toBe(102);
        expect(res.message).toBe(`成员 ${MISSING_UIN} 不在群 ${GROUP_ID}`);
    });
});

describe("Milky get_group_member_info 成员解析与自身快捷路径", () => {
    it("查询机器人自身：跳过 uinToUid 直接查 GroupCache", async () => {
        const selfMember = makeMember({
            uid: SELF_UID,
            uin: String(SELF_UIN),
            nick: "Milky机器人",
        });
        const { getMemberInfo, spies } = makeMilkyEnv({
            getMember: async (gc, uid) =>
                gc === GROUP_CODE && uid === SELF_UID ? selfMember : undefined,
        });

        const res = await getMemberInfo.handle({ group_id: GROUP_ID, user_id: SELF_UIN });
        expect(res.status).toBe("ok");
        expect(res.retcode).toBe(0);
        if (res.status === "ok") {
            expect(res.data).toMatchObject({
                member: {
                    group_id: GROUP_ID,
                    user_id: SELF_UIN,
                    nickname: "Milky机器人",
                },
            });
        }
        expect(spies.uinToUid).not.toHaveBeenCalled();
    });

    it("查询 uinToUid 未命中的普通群成员：回退 groupCache.getMembers 匹配", async () => {
        const target = makeMember({
            uid: OTHER_UID,
            uin: String(OTHER_UIN),
            nick: "Milky群友",
        });
        const { getMemberInfo, spies } = makeMilkyEnv({
            uinToUid: async () => new Map(),
            getMembers: async (gc) => (gc === GROUP_CODE ? [target] : []),
        });

        const res = await getMemberInfo.handle({ group_id: GROUP_ID, user_id: OTHER_UIN });
        expect(res.status).toBe("ok");
        if (res.status === "ok") {
            expect(res.data).toMatchObject({
                member: {
                    group_id: GROUP_ID,
                    user_id: OTHER_UIN,
                    nickname: "Milky群友",
                },
            });
        }
        expect(spies.getMembers).toHaveBeenCalledWith(GROUP_CODE);
    });

    it("查询真正不在群的成员：返回 NOT_FOUND 错误", async () => {
        const { getMemberInfo } = makeMilkyEnv({
            uinToUid: async () => new Map(),
            getMembers: async () => [],
        });

        const res = await getMemberInfo.handle({ group_id: GROUP_ID, user_id: MISSING_UIN });
        expect(res.status).toBe("failed");
        expect(res.retcode).toBe(-404);
        if (res.status === "failed") {
            expect(res.message).toContain(`成员 ${MISSING_UIN} 不在群 ${GROUP_CODE}`);
        }
    });
});

describe("Satori guild.member.get 成员解析与自身快捷路径", () => {
    it("查询机器人自身与 uinToUid 未命中成员成功，不存在成员抛 NOT_FOUND", async () => {
        const selfMember = makeMember({ uid: SELF_UID, uin: String(SELF_UIN), nick: "SatoriBot" });
        const otherMember = makeMember({ uid: OTHER_UID, uin: String(OTHER_UIN), nick: "群友B" });
        const uinToUid = vi.fn(async () => new Map<string, string>());
        const getMember = vi.fn(async (_gc: string, uid: string) =>
            uid === SELF_UID ? selfMember : undefined,
        );
        const getMembers = vi.fn(async () => [selfMember, otherMember]);

        const api = new SatoriApi({
            msgApi: stub<MsgApi>({}),
            groupApi: stub<GroupApi>({ uinToUid }),
            groupNotifyApi: stub<GroupNotifyApi>({}),
            friendApi: stub<FriendApi>({}),
            profileApi: stub<ProfileApi>({}),
            self: { uin: String(SELF_UIN), nickname: "SatoriBot", uid: SELF_UID },
            groupCache: stub<GroupCache>({ getMember, getMembers }),
        });

        const actions = createGuildActions(api);
        const memberGet = actions.find((a) => a.name === "guild.member.get");
        if (memberGet === undefined) {
            throw new Error("missing Satori guild.member.get action");
        }

        const selfRes = await memberGet.run({
            guild_id: GROUP_CODE,
            user_id: String(SELF_UIN),
        });
        expect(selfRes).toMatchObject({ user: { id: String(SELF_UIN), name: "SatoriBot" } });
        expect(uinToUid).not.toHaveBeenCalled();

        const otherRes = await memberGet.run({
            guild_id: GROUP_CODE,
            user_id: String(OTHER_UIN),
        });
        expect(otherRes).toMatchObject({ user: { id: String(OTHER_UIN), name: "群友B" } });

        await expect(
            memberGet.run({ guild_id: GROUP_CODE, user_id: String(MISSING_UIN) }),
        ).rejects.toThrow("群成员不存在");
    });
});

describe("群消息 @ 机器人时 uidToUin 自身快捷路径", () => {
    it("OB11 收链路 @ 机器人：即使 groupApi.uidToUin 返回空，at 段仍准确回填机器人 UIN", async () => {
        const { api, spies } = makeOb11Env({
            uidToUin: async () => new Map(),
        });
        const enrichment = new Ob11Enrichment({ api });
        const msg: RawMessage = {
            msgId: "74200001",
            msgSeq: "300",
            msgTime: "1760000200",
            msgType: 2,
            chatType: ChatType.GROUP,
            peerUid: GROUP_CODE,
            peerUin: GROUP_CODE,
            senderUid: OTHER_UID,
            senderUin: String(OTHER_UIN),
            peerName: "测试群",
            sendNickName: "群友",
            elements: [
                {
                    elementType: ElementType.TEXT,
                    textElement: {
                        atType: 2,
                        atNtUid: SELF_UID,
                        content: "@NapukettoBot",
                    },
                },
                {
                    elementType: ElementType.TEXT,
                    textElement: { content: " 你好" },
                },
            ],
        };

        const ctx = await enrichment.messageContext(msg);
        const event = toOb11MessageEvent(msg, String(SELF_UIN), api.messageUnique, "array", ctx);
        const segments = Array.isArray(event.message) ? event.message : [];
        expect(segments[0]).toMatchObject({ type: "at", data: { qq: String(SELF_UIN) } });
        expect(spies.uidToUin).not.toHaveBeenCalled();
    });

    it("Milky 收链路 @ 机器人与普通成员混合：仅把非自身 uid 交给 groupApi.uidToUin", async () => {
        const { api, spies } = makeMilkyEnv({
            uidToUin: async (uids) =>
                new Map(uids.map((uid) => [uid, uid === OTHER_UID ? String(OTHER_UIN) : ""])),
        });
        const enrichment = new MilkyEnrichment({ api });
        const ctx: { selfUin: string; uidToUin?: Map<string, string> } = {
            selfUin: String(SELF_UIN),
        };
        await enrichment.fillMentionUids(
            [
                { type: "at", target: SELF_UID },
                { type: "at", target: OTHER_UID },
            ],
            ctx,
        );

        expect(spies.uidToUin).toHaveBeenCalledWith([OTHER_UID]);
        expect(ctx.uidToUin?.get(SELF_UID)).toBe(String(SELF_UIN));
        expect(ctx.uidToUin?.get(OTHER_UID)).toBe(String(OTHER_UIN));
    });
});
