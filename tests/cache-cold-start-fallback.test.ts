import { ChatType, type GroupMember, NTGroupMemberRole } from "@napuketto/kernel";
import { expect, test } from "vitest";
import { attachFailureDump } from "./harness/flight-recorder.js";
import { createIntegrationHarness } from "./harness/runtime-harness.js";

type Harness = Awaited<ReturnType<typeof createIntegrationHarness>>;
type Request = Awaited<ReturnType<Harness["startOneBot11"]>>["request"];

interface HttpResult {
    status: number;
    body: unknown;
}

async function post(request: Request, path: string, payload: unknown): Promise<HttpResult> {
    const response = await request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(3_000),
    });
    return { status: response.status, body: await response.json() };
}

function success(data: unknown) {
    return { status: 200, body: { status: "ok", retcode: 0, data } };
}

const groups = ["20001", "20002"] as const;
const ordinaryMember: GroupMember = {
    uid: "u_unmapped_member",
    uin: "10002",
    nick: "Unmapped member",
    cardName: "Group card",
    role: NTGroupMemberRole.MEMBER,
};

const groupQueries = [
    {
        protocol: "OB11",
        start: (harness: Harness) => harness.startOneBot11(),
        query: (request: Request, group: string, uin: string) =>
            post(request, "/get_group_member_info", {
                group_id: Number(group),
                user_id: Number(uin),
            }),
        expected: (group: string, uin: string, nickname: string, card: string, role: string) =>
            success({ group_id: Number(group), user_id: Number(uin), nickname, card, role }),
    },
    {
        protocol: "Milky",
        start: (harness: Harness) => harness.startMilky(),
        query: (request: Request, group: string, uin: string) =>
            post(request, "/api/get_group_member_info", {
                group_id: Number(group),
                user_id: Number(uin),
            }),
        expected: (group: string, uin: string, nickname: string, card: string, role: string) =>
            success({
                member: { group_id: Number(group), user_id: Number(uin), nickname, card, role },
            }),
    },
    {
        protocol: "Satori",
        start: (harness: Harness) => harness.startSatori(),
        query: (request: Request, group: string, uin: string) =>
            post(request, "/v1/guild.member.get", { guild_id: group, user_id: uin }),
        expected: (_group: string, uin: string, nickname: string, card: string) => ({
            status: 200,
            body: { user: { id: uin, name: nickname }, nick: card },
        }),
    },
];

test.each(groupQueries)(
    "$protocol resolves self and an unmapped member from cold groups",
    async ({ start, query, expected }) => {
        await using harness = await createIntegrationHarness({
            coldCache: true,
            omitSelfUidLookup: true,
            login: { uin: "10001", uid: "u_fake_self", nick: "Robot" },
            seed(driver) {
                for (const groupCode of groups) {
                    driver.groups.set(groupCode, {
                        groupCode,
                        groupName: `Cold group ${groupCode}`,
                        memberCount: 1,
                        maxMember: 100,
                    });
                }
                // The self row only carries UID, so scanning the list by UIN cannot recover it.
                const self = {
                    uid: driver.login.uid,
                    uin: "",
                    nick: driver.login.nick,
                    cardName: "Robot card",
                    role: NTGroupMemberRole.ADMIN,
                } satisfies GroupMember;
                driver.groupMembers.set(groups[0], new Map([[self.uid, self]]));
                driver.groupMembers.set(groups[1], new Map([[ordinaryMember.uid, ordinaryMember]]));
                driver.intercept("group.getUidByUins", async () => ({
                    errCode: 0,
                    errMsg: "",
                    uids: new Map(),
                }));
            },
        });
        attachFailureDump(harness.recorder);
        const { driver, runtime } = harness;
        const { request } = await start(harness);
        expect(runtime.groupCache.listGroups()).toEqual([]);

        expect(await query(request, groups[0], driver.login.uin)).toMatchObject(
            expected(groups[0], driver.login.uin, "Robot", "Robot card", "admin"),
        );
        expect(driver.calls.filter(({ method }) => method === "group.getUidByUins")).toEqual([]);

        expect(await query(request, groups[1], ordinaryMember.uin)).toMatchObject(
            expected(groups[1], ordinaryMember.uin, "Unmapped member", "Group card", "member"),
        );
        expect(driver.calls).toContainEqual({
            method: "group.getMemberInfo",
            args: [groups[0], [driver.login.uid], true],
        });
        expect(driver.calls.filter(({ method }) => method === "group.getAllMemberList")).toEqual([
            { method: "group.getAllMemberList", args: [groups[1], true] },
        ]);
        expect(driver.calls).toContainEqual({
            method: "group.getUidByUins",
            args: [[ordinaryMember.uin]],
        });
        expect(driver.calls).toContainEqual({
            method: "profile.getUserDetailInfoByUin",
            args: [ordinaryMember.uin],
        });
    },
);

const friend = {
    uid: "u_profile_friend",
    uin: "10003",
    nickname: "Profile friend",
    remark: "Friend card",
};
const mappedFriend = { uid: "u_mapped_friend", uin: "10004" };
const unknownUin = "10005";
const privateText = "Private message through the cold identity lookup";
const sendSegments = [{ type: "text", data: { text: privateText } }];

async function coldFriendHarness() {
    return createIntegrationHarness({
        coldCache: true,
        seed(driver) {
            driver.buddies.set(friend.uid, {
                uid: friend.uid,
                coreInfo: {
                    uid: friend.uid,
                    uin: "",
                    nick: friend.nickname,
                    remark: friend.remark,
                },
            });
            driver.buddies.set(mappedFriend.uid, {
                uid: mappedFriend.uid,
                coreInfo: { uid: mappedFriend.uid, uin: "", nick: "Mapped friend" },
            });
            driver.profiles.set(friend.uid, { detail: { uid: friend.uid, uin: friend.uin } });

            // A snapshot read can return UID-only entries before the first buddy event.
            driver.intercept("buddy.getBuddyListFromCache", async () => [
                {
                    categoryId: 0,
                    categorySortId: 0,
                    categroyName: "Friends",
                    categroyMbCount: 2,
                    onlineCount: 0,
                    buddyUids: [friend.uid, mappedFriend.uid],
                },
            ]);
            driver.intercept("group.getUidByUins", async (uins) => ({
                errCode: 0,
                errMsg: "",
                uids: new Map(
                    uins.includes(mappedFriend.uin) ? [[mappedFriend.uin, mappedFriend.uid]] : [],
                ),
            }));
            driver.intercept("group.getUinByUids", async (uids) => ({
                errCode: 0,
                errMsg: "",
                uins: new Map(
                    uids.includes(mappedFriend.uid) ? [[mappedFriend.uid, mappedFriend.uin]] : [],
                ),
            }));
        },
    });
}

function expectFriendFallback(harness: Harness, sendUsesForwardLookup: boolean): void {
    expect(harness.runtime.buddyCache.listBuddies()).toEqual([]);
    expect(harness.driver.calls).toContainEqual({
        method: "group.getUinByUids",
        args: [[friend.uid, mappedFriend.uid]],
    });
    expect(harness.driver.calls).toContainEqual({
        method: "profile.getUserDetailInfo",
        args: [friend.uid],
    });
    expect(harness.driver.calls).not.toContainEqual({
        method: "profile.getUserDetailInfo",
        args: [mappedFriend.uid],
    });
    if (sendUsesForwardLookup) {
        expect(harness.driver.calls).toContainEqual({
            method: "group.getUidByUins",
            args: [[friend.uin]],
        });
        expect(harness.driver.calls).toContainEqual({
            method: "profile.getUserDetailInfoByUin",
            args: [friend.uin],
        });
    }
    expect([...harness.driver.messages.values()]).toMatchObject([
        {
            chatType: ChatType.C2C,
            peerUid: friend.uid,
            elements: [{ textElement: { content: privateText } }],
        },
    ]);
}

test("OB11 sends to a profile-resolved UID and fills the friend list from a partial batch", async () => {
    await using harness = await coldFriendHarness();
    attachFailureDump(harness.recorder);
    const { request } = await harness.startOneBot11();
    const send = (uin: string) =>
        post(request, "/send_private_msg", { user_id: Number(uin), message: privateText });
    expect(await send(friend.uin)).toMatchObject(success({ message_id: expect.any(Number) }));
    expect(await post(request, "/get_friend_list", {})).toMatchObject(
        success([
            { user_id: Number(friend.uin), nickname: friend.nickname, remark: friend.remark },
            { user_id: Number(mappedFriend.uin), nickname: "Mapped friend" },
        ]),
    );
    expect(await send(unknownUin)).toMatchObject({
        status: 200,
        body: { status: "failed", retcode: 105, message: expect.stringContaining(unknownUin) },
    });
    expectFriendFallback(harness, true);
});

test("Milky sends to a profile-resolved UID and returns typed errors for a missing friend", async () => {
    await using harness = await coldFriendHarness();
    attachFailureDump(harness.recorder);
    const { request } = await harness.startMilky();
    expect(
        await post(request, "/api/send_private_message", {
            user_id: Number(friend.uin),
            message: sendSegments,
        }),
    ).toMatchObject(success({ message_seq: 1 }));
    const lookup = (uin: string) => post(request, "/api/get_friend_info", { user_id: Number(uin) });
    expect(await lookup(friend.uin)).toMatchObject(
        success({
            friend: {
                user_id: Number(friend.uin),
                nickname: friend.nickname,
                remark: friend.remark,
            },
        }),
    );
    expect(await lookup(unknownUin)).toMatchObject({
        status: 200,
        body: {
            status: "failed",
            retcode: -404,
            data: null,
            message: expect.stringContaining(unknownUin),
        },
    });
    expectFriendFallback(harness, true);
});

test("Satori identifies a private channel from the cold friend list and sends to the resolved UID", async () => {
    await using harness = await coldFriendHarness();
    attachFailureDump(harness.recorder);
    const { request } = await harness.startSatori();
    const send = (uin: string) =>
        post(request, "/v1/message.create", { channel_id: uin, content: privateText });
    expect(await send(friend.uin)).toMatchObject({
        status: 200,
        body: [
            { id: expect.any(String), channel: { id: friend.uin, type: 1 }, content: privateText },
        ],
    });
    expect(await post(request, "/v1/friend.list", {})).toMatchObject({
        status: 200,
        body: {
            data: [
                { user: { id: friend.uin, name: friend.nickname }, nick: friend.remark },
                { user: { id: mappedFriend.uin, name: "Mapped friend" } },
            ],
        },
    });
    expect(await send(unknownUin)).toMatchObject({
        status: 500,
        body: { error: `无法确认频道 ${unknownUin} 的类型` },
    });
    expectFriendFallback(harness, false);
});
