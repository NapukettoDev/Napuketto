import { expect, it, vi } from "vitest";
import { GroupApi } from "../../src/apis/group/group.js";
import { FriendApi } from "../../src/apis/social/friend.js";
import { ProfileApi } from "../../src/apis/social/profile.js";
import { hasFunctionProp } from "../../src/infra/type-guards.js";
import { createKernelRuntime } from "../../src/runtime/lifecycle.js";
import type {
    BuddyCategory,
    NodeIKernelBuddyService,
    NodeIKernelFlashTransferService,
    NodeIKernelGroupService,
    NodeIKernelMsgService,
    NodeIKernelProfileLikeService,
    NodeIKernelProfileService,
    NodeIKernelRecentContactService,
    NodeIKernelRichMediaService,
    NodeIKernelTicketService,
    NodeIQQNTWrapperSession,
} from "../../src/types/index.js";

const missingInGroup = { errCode: 1, errMsg: "Data Not Existed!" };
const cacheCategory = {
    categoryId: 1,
    categorySortId: 2,
    categroyName: "好友",
    categroyMbCount: 3,
    onlineCount: 0,
};

function stubNativeService<T>(methods: Partial<T>): T {
    return methods as T;
}

function unexpectedNativeCall(): never {
    throw new Error("意外调用了与身份解析无关的原生接口");
}

function nativeFixture(categories: BuddyCategory[] = []) {
    const group = {
        addKernelGroupListener: vi.fn(() => 1),
        removeKernelGroupListener: vi.fn(),
        getGroupList: unexpectedNativeCall,
        getGroupDetailInfo: unexpectedNativeCall,
        getAllMemberList: unexpectedNativeCall,
        getSingleScreenNotifies: unexpectedNativeCall,
        operateSysNotify: unexpectedNativeCall,
        getUidByUins: vi
            .fn<NodeIKernelGroupService["getUidByUins"]>()
            .mockResolvedValue({ ...missingInGroup, uids: new Map() }),
        getUinByUids: vi
            .fn<NodeIKernelGroupService["getUinByUids"]>()
            .mockResolvedValue({ ...missingInGroup, uins: new Map() }),
    } satisfies Partial<NodeIKernelGroupService>;
    const profile = {
        getUserDetailInfoByUin: vi
            .fn<NodeIKernelProfileService["getUserDetailInfoByUin"]>()
            .mockResolvedValue({}),
        getUserDetailInfo: vi
            .fn<NodeIKernelProfileService["getUserDetailInfo"]>()
            .mockResolvedValue({}),
    } satisfies Partial<NodeIKernelProfileService>;
    const buddy = {
        addKernelBuddyListener: vi.fn<NodeIKernelBuddyService["addKernelBuddyListener"]>(() => 1),
        removeKernelBuddyListener: vi.fn(),
        getBuddyListFromCache: vi.fn(async () => categories),
        getBuddyListV2: vi.fn(async () => ({ result: 0, errMsg: "", data: categories })),
        getBuddyNick: async (uids: string[]) => new Map(uids.map((uid) => [uid, `nick:${uid}`])),
        getBuddyRemark: async (uids: string[]) =>
            new Map(uids.map((uid) => [uid, `remark:${uid}`])),
    };
    const session = stubNativeService<NodeIQQNTWrapperSession>({
        getGroupService: () => stubNativeService<NodeIKernelGroupService>(group),
        getProfileService: () => stubNativeService<NodeIKernelProfileService>(profile),
        getBuddyService: () => stubNativeService<NodeIKernelBuddyService>(buddy),
        getMsgService: () =>
            stubNativeService<NodeIKernelMsgService>({
                addKernelMsgListener: () => 1,
                removeKernelMsgListener: vi.fn(),
                getMsgsByMsgId: unexpectedNativeCall,
                sendMsg: unexpectedNativeCall,
                recallMsg: unexpectedNativeCall,
                getMsgs: unexpectedNativeCall,
            }),
        getTicketService: () =>
            stubNativeService<NodeIKernelTicketService>({
                forceFetchClientKey: unexpectedNativeCall,
            }),
        getRichMediaService: () =>
            stubNativeService<NodeIKernelRichMediaService>({
                getGroupFileList: unexpectedNativeCall,
            }),
        getFlashTransferService: () =>
            stubNativeService<NodeIKernelFlashTransferService>({
                createFlashTransferUploadTask: unexpectedNativeCall,
                addFileSetUploadListener: unexpectedNativeCall,
                sendFlashTransferMsg: unexpectedNativeCall,
            }),
        getRecentContactService: () =>
            stubNativeService<NodeIKernelRecentContactService>({
                getRecentContactList: unexpectedNativeCall,
                getRecentContactInfos: unexpectedNativeCall,
            }),
        getProfileLikeService: () =>
            stubNativeService<NodeIKernelProfileLikeService>({
                setBuddyProfileLike: unexpectedNativeCall,
            }),
    });

    function emitBuddySnapshot(buddyList: BuddyCategory["buddyList"]): void {
        const listener = buddy.addKernelBuddyListener.mock.calls[0]?.[0];
        if (!hasFunctionProp(listener, "onBuddyListChange")) {
            throw new Error("未注册原生好友列表监听");
        }
        listener.onBuddyListChange([{ ...cacheCategory, buddyList }]);
    }

    return { session, group, profile, buddy, emitBuddySnapshot };
}

it("ProfileApi 按 QQ 号读取资料 UID，缺少 UID 或为空时返回 null", async () => {
    const { session, profile } = nativeFixture();
    profile.getUserDetailInfoByUin.mockImplementation(async (uin) => {
        if (uin === "10001") {
            return { detail: { uid: "u_profile" } };
        }
        return uin === "10002" ? { detail: { uid: "" } } : {};
    });
    const api = new ProfileApi(session);

    await expect(api.getUidByUin("10001")).resolves.toBe("u_profile");
    await expect(api.getUidByUin("10002")).resolves.toBeNull();
    await expect(api.getUidByUin("10003")).resolves.toBeNull();
});

it("陌生人资料保留由原生资料返回的掩码 UID", async () => {
    const { session, profile } = nativeFixture();
    profile.getUserDetailInfoByUin.mockResolvedValue({
        detail: { uid: "u_***********_10001", uin: "10001" },
    });
    await expect(new ProfileApi(session).getStrangerInfo("10001")).resolves.toMatchObject({
        uid: "u_***********_10001",
    });
});

it("UIN 转 UID 优先查好友快照，保留群服务的部分命中并用资料补齐", async () => {
    const { session, group, profile, emitBuddySnapshot } = nativeFixture();
    group.getUidByUins.mockResolvedValue({
        ...missingInGroup,
        uids: new Map([
            ["10002", "u_group"],
            ["10003", ""],
        ]),
    });
    profile.getUserDetailInfoByUin.mockResolvedValue({ detail: { uid: "u_profile" } });
    using runtime = createKernelRuntime({ session });
    emitBuddySnapshot([{ uid: "u_cached", uin: "10001" }]);

    await expect(runtime.groupApi.uinToUid(["10001"])).resolves.toEqual(
        new Map([["10001", "u_cached"]]),
    );
    expect(group.getUidByUins).not.toHaveBeenCalled();

    await expect(runtime.groupApi.uinToUid(["10001", "10002", "10003", "10003"])).resolves.toEqual(
        new Map([
            ["10001", "u_cached"],
            ["10002", "u_group"],
            ["10003", "u_profile"],
        ]),
    );
    expect(group.getUidByUins).toHaveBeenCalledExactlyOnceWith(["10002", "10003"]);
    expect(profile.getUserDetailInfoByUin).toHaveBeenCalledExactlyOnceWith("10003");
});

it("原生注册好友监听时同步推送的初始快照可立即用于 UID 查询", async () => {
    const { session, group, buddy } = nativeFixture();
    buddy.addKernelBuddyListener.mockImplementation((listener) => {
        if (!hasFunctionProp(listener, "onBuddyListChange")) {
            throw new Error("未注册原生好友列表监听");
        }
        listener.onBuddyListChange([
            { ...cacheCategory, buddyList: [{ uid: "u_first", uin: "10001" }] },
        ]);
        return 1;
    });
    using runtime = createKernelRuntime({ session });
    await expect(runtime.groupApi.uinToUid(["10001"])).resolves.toEqual(
        new Map([["10001", "u_first"]]),
    );
    expect(group.getUidByUins).not.toHaveBeenCalled();
});

it("UID 转 UIN 在群服务拒绝时保留缓存命中，单项资料错误不影响其余结果", async () => {
    const { session, group, profile, emitBuddySnapshot } = nativeFixture();
    group.getUinByUids.mockRejectedValue(new Error("Data Not Existed!"));
    profile.getUserDetailInfo.mockImplementation(async (uid) => {
        if (uid === "u_rejected") {
            throw new Error("profile lookup failed");
        }
        return { detail: { uin: uid === "u_profile" ? "10002" : "0" } };
    });
    using runtime = createKernelRuntime({ session });
    emitBuddySnapshot([{ uid: "u_cached", uin: "10001" }]);

    await expect(
        runtime.groupApi.uidToUin([
            "u_cached",
            "u_rejected",
            "u_profile",
            "u_profile",
            "u_unknown",
        ]),
    ).resolves.toEqual(
        new Map([
            ["u_cached", "10001"],
            ["u_profile", "10002"],
        ]),
    );
    expect(group.getUinByUids).toHaveBeenCalledExactlyOnceWith([
        "u_rejected",
        "u_profile",
        "u_unknown",
    ]);
    expect(profile.getUserDetailInfo.mock.calls).toEqual([
        ["u_rejected"],
        ["u_profile"],
        ["u_unknown"],
    ]);
});

it("GroupApi 单独构造时仍传播原生查无映射错误", async () => {
    const { session } = nativeFixture();
    const group = new GroupApi(session);

    await expect(group.uinToUid(["10001"])).rejects.toMatchObject({
        code: "UNKNOWN",
        message: "getUidByUins 失败: Data Not Existed!",
    });
    await expect(group.uidToUin(["u_friend"])).rejects.toMatchObject({
        code: "UNKNOWN",
        message: "getUinByUids 失败: Data Not Existed!",
    });
});

it("每批资料补齐最多查询 64 个标识，并发最多 4 个", async () => {
    const { session, profile } = nativeFixture();
    let active = 0;
    let peak = 0;
    profile.getUserDetailInfoByUin.mockImplementation(async (uin) => {
        active++;
        peak = Math.max(peak, active);
        await Promise.resolve();
        active--;
        return { detail: { uid: `u_${uin}` } };
    });
    using runtime = createKernelRuntime({ session });
    const uins = Array.from({ length: 65 }, (_, i) => String(10000 + i));

    const result = await runtime.groupApi.uinToUid([...uins, "10000"]);
    expect(result).toEqual(new Map(uins.slice(0, 64).map((uin) => [uin, `u_${uin}`])));
    expect(peak).toBe(4);
    expect(profile.getUserDetailInfoByUin).toHaveBeenCalledTimes(64);
});

it("好友分类只含 buddyUids 时仍返回平铺及分类列表，并保留未知 QQ 号", async () => {
    const { session, group, profile, emitBuddySnapshot } = nativeFixture([
        { ...cacheCategory, buddyUids: ["u_cached", "u_profile", "u_unknown"] },
    ]);
    profile.getUserDetailInfo.mockImplementation(async (uid) =>
        uid === "u_profile" ? { detail: { uin: "10002" } } : {},
    );
    using runtime = createKernelRuntime({ session });
    emitBuddySnapshot([{ uid: "u_cached", uin: "10001" }]);

    const friends = [
        { uid: "u_cached", uin: "10001", nickname: "nick:u_cached", remark: "remark:u_cached" },
        { uid: "u_profile", uin: "10002", nickname: "nick:u_profile", remark: "remark:u_profile" },
        { uid: "u_unknown", uin: null, nickname: "nick:u_unknown", remark: "remark:u_unknown" },
    ];
    await expect(runtime.friendApi.getFriendList()).resolves.toEqual(friends);
    expect(group.getUinByUids).toHaveBeenCalledExactlyOnceWith(["u_profile", "u_unknown"]);
    await expect(runtime.friendApi.getFriendCategories()).resolves.toEqual([
        {
            categoryId: 1,
            categorySortId: 2,
            categoryName: "好友",
            categoryMbCount: 3,
            onlineCount: 0,
            buddyList: friends,
        },
    ]);
});

it("同时查询好友平铺列表与分类列表只读取一次快照，失败回退与编号补全也只运行一次", async () => {
    const { session, group, profile, buddy } = nativeFixture([
        { ...cacheCategory, buddyUids: ["u_profile"] },
    ]);
    buddy.getBuddyListFromCache.mockRejectedValueOnce(new Error("fixture cache failure"));
    profile.getUserDetailInfo.mockResolvedValue({ detail: { uin: "10002" } });
    using runtime = createKernelRuntime({ session });

    const [friends, categories] = await Promise.all([
        runtime.friendApi.getFriendList(),
        runtime.friendApi.getFriendCategories(),
    ]);
    expect(friends).toEqual([
        { uid: "u_profile", uin: "10002", nickname: "nick:u_profile", remark: "remark:u_profile" },
    ]);
    expect(categories[0]?.buddyList).toEqual(friends);
    expect(buddy.getBuddyListFromCache).toHaveBeenCalledExactlyOnceWith(0);
    expect(buddy.getBuddyListV2).toHaveBeenCalledExactlyOnceWith("cli", true, 0);
    expect(group.getUinByUids).toHaveBeenCalledExactlyOnceWith(["u_profile"]);
    expect(profile.getUserDetailInfo).toHaveBeenCalledExactlyOnceWith("u_profile");

    await expect(runtime.friendApi.getFriendList()).resolves.toEqual(friends);
    expect(buddy.getBuddyListFromCache).toHaveBeenCalledTimes(2);
    expect(buddy.getBuddyListV2).toHaveBeenCalledTimes(1);
});

it("注入的批量转换拒绝时，FriendApi 仍返回明细和缺少 QQ 号的好友", async () => {
    const { session, group } = nativeFixture([
        {
            ...cacheCategory,
            buddyList: [
                {
                    uid: "u_details",
                    uin: "",
                    coreInfo: { uid: "u_details", uin: "10001", nick: "好友", remark: "备注" },
                },
                { uid: "u_unknown" },
            ],
        },
    ]);
    const standaloneGroup = new GroupApi(session);
    const friends = new FriendApi(session, { uidToUin: (uids) => standaloneGroup.uidToUin(uids) });

    await expect(friends.getFriendList()).resolves.toEqual([
        { uid: "u_details", uin: "10001", nickname: "好友", remark: "备注" },
        { uid: "u_unknown", uin: null, nickname: "nick:u_unknown", remark: "remark:u_unknown" },
    ]);
    expect(group.getUinByUids).toHaveBeenCalledExactlyOnceWith(["u_unknown"]);
});
