import type { GroupApi } from "../../apis/index.js";
import { kernelError, raceWithTimeout } from "../../infra/index.js";
import type { GroupEventChannel } from "../../native/bridge/index.js";
import type { Group, GroupDetailInfo, GroupMember } from "../../types/index.js";
import { GroupListUpdateType } from "../../types/index.js";
import { GroupMembership } from "./group-membership.js";

export interface GroupCacheOptions {
    channel: GroupEventChannel;
    groupApi: GroupApi;
}

const ALL_MEMBERS = Symbol("all members");

interface GroupListRequest {
    acknowledged: Promise<Group[]>;
    snapshot: Promise<void>;
    finishSnapshot(): void;
}

interface GroupState {
    detail?: GroupDetailInfo;
    members: Map<string, GroupMember>;
    membersLoaded?: boolean;
    detailRequest?: Promise<GroupDetailInfo>;
    memberRequests: Map<string | typeof ALL_MEMBERS, Promise<GroupMember[]>>;
}

/** 群/成员缓存：事件主动维护 + 查询惰性回填。 */
export class GroupCache {
    private readonly channel: GroupEventChannel;
    private readonly groupApi: GroupApi;
    private readonly membership = new GroupMembership();
    private readonly groups = new Map<string, GroupState>();
    private readonly groupList = new Map<string, Group>();
    private listRevision = 0;
    private listRequest: GroupListRequest | undefined;
    private lifetime = new AbortController();
    private unsubscribes: Array<() => void> | null = null;

    constructor(opts: GroupCacheOptions) {
        this.channel = opts.channel;
        this.groupApi = opts.groupApi;
    }

    register(): void {
        if (this.unsubscribes !== null) {
            return;
        }
        if (this.lifetime.signal.aborted) {
            this.lifetime = new AbortController();
        }
        const { signal } = this.lifetime;
        this.unsubscribes = [
            this.channel.on("Group/onGroupListInited", (listEmpty) => {
                if (!signal.aborted && listEmpty) {
                    this.updateGroupList(GroupListUpdateType.ALL, []);
                }
            }),
            this.channel.on("Group/onGroupListUpdate", (type, groups) => {
                if (!signal.aborted) {
                    this.updateGroupList(type, groups);
                }
            }),
            this.channel.on("Group/onGroupDetailInfoChange", (detail) => {
                if (!signal.aborted) {
                    const state = this.stateFor(detail.groupCode);
                    if (state !== undefined) {
                        state.detail = detail;
                    }
                }
            }),
            this.channel.on("Group/onMemberListChange", ({ sceneId, infos }) => {
                if (!signal.aborted) {
                    this.upsertMembers(sceneId, infos);
                }
            }),
            this.channel.on("Group/onMemberInfoChange", (groupCode, _source, members) => {
                if (!signal.aborted) {
                    this.upsertMembers(groupCode, members);
                }
            }),
        ];
        const offQuit = this.groupApi.onGroupQuit?.((groupCode) => {
            if (!signal.aborted) {
                this.membership.leave(groupCode);
                this.groups.delete(groupCode);
                this.groupList.delete(groupCode);
            }
        });
        if (offQuit !== undefined) {
            this.unsubscribes.push(offQuit);
        }
    }

    unregister(): void {
        this.lifetime.abort(kernelError("群缓存已停用", "INVALID_STATE"));
        for (const off of this.unsubscribes ?? []) {
            off();
        }
        this.unsubscribes = null;
        this.membership.clear();
        this.groupList.clear();
        this.groups.clear();
        this.listRevision = 0;
        this.listRequest?.finishSnapshot();
        this.listRequest = undefined;
    }

    dispose(): void {
        this.unregister();
    }

    [Symbol.dispose](): void {
        this.unregister();
    }

    private updateGroupList(type: GroupListUpdateType, groups: Group[]): void {
        this.membership.update(type, groups);
        if (type === GroupListUpdateType.ALL) {
            this.listRevision += 1;
            this.groupList.clear();
            for (const groupCode of this.groups.keys()) {
                if (!this.membership.allows(groupCode)) {
                    this.groups.delete(groupCode);
                }
            }
        }
        for (const group of groups) {
            this.groupList.set(group.groupCode, group);
        }
        if (type === GroupListUpdateType.ALL) {
            this.listRequest?.finishSnapshot();
        }
    }

    private stateFor(groupCode: string): GroupState | undefined {
        if (!this.membership.allows(groupCode)) {
            return undefined;
        }
        let state = this.groups.get(groupCode);
        if (state === undefined) {
            state = { members: new Map(), memberRequests: new Map() };
            this.groups.set(groupCode, state);
        }
        return state;
    }

    private upsertMembers(groupCode: string, infos: ReadonlyMap<string, GroupMember>): void {
        const state = this.stateFor(groupCode);
        if (state === undefined) {
            return;
        }
        for (const [uid, member] of infos) {
            state.members.set(uid, member);
        }
    }

    hasGroup(groupCode: string): boolean {
        return this.groupList.has(groupCode) || this.groups.get(groupCode)?.detail !== undefined;
    }

    /** 群成员资格尚未同步时，允许实时事件先到。 */
    allowsGroupEvents(groupCode: string): boolean {
        return !this.lifetime.signal.aborted && this.membership.allows(groupCode);
    }

    listGroups(): Group[] {
        return [...this.groupList.values()];
    }

    /** 原生 getGroupList 只确认请求，列表（含空快照）由事件回填。 */
    async listGroupsRefreshed(forceFetch = false): Promise<Group[]> {
        const { signal } = this.lifetime;
        if (signal.aborted || (!forceFetch && this.listRevision > 0)) {
            return this.listGroups();
        }
        await this.requestGroupList().snapshot;
        return signal.aborted ? [] : this.listGroups();
    }

    private requestGroupList(): GroupListRequest {
        if (this.listRequest !== undefined) {
            return this.listRequest;
        }
        const acknowledged = Promise.withResolvers<Group[]>();
        const snapshot = Promise.withResolvers<void>();
        const request: GroupListRequest = {
            acknowledged: acknowledged.promise,
            snapshot: acknowledged.promise.then(() =>
                raceWithTimeout(snapshot.promise, 5_000, () => undefined),
            ),
            finishSnapshot: snapshot.resolve,
        };
        this.listRequest = request;
        const release = (): void => {
            if (this.listRequest === request) {
                this.listRequest = undefined;
            }
        };
        void request.snapshot.then(release, release);
        void this.groupApi.getGroupList(true).then(acknowledged.resolve, acknowledged.reject);
        return request;
    }

    async getGroup(groupCode: string): Promise<Group | undefined> {
        const { signal } = this.lifetime;
        const cached = this.groupList.get(groupCode);
        if (cached !== undefined) {
            return cached;
        }
        if (!signal.aborted && this.listRevision === 0) {
            await this.requestGroupList().acknowledged;
        }
        return signal.aborted ? undefined : this.groupList.get(groupCode);
    }

    async getGroupDetail(groupCode: string, forceFetch = false): Promise<GroupDetailInfo> {
        this.lifetime.signal.throwIfAborted();
        const state = this.stateFor(groupCode);
        if (state === undefined) {
            return await this.groupApi.getGroupInfo(groupCode);
        }
        if (!forceFetch && state.detail !== undefined) {
            return state.detail;
        }
        state.detailRequest ??= this.groupApi
            .getGroupInfo(groupCode)
            .then((detail) => {
                if (this.groups.get(groupCode) === state) {
                    state.detail = detail;
                }
                return detail;
            })
            .finally(() => {
                delete state.detailRequest;
            });
        return await state.detailRequest;
    }

    async getMembers(groupCode: string, forceFetch = false): Promise<GroupMember[]> {
        if (this.lifetime.signal.aborted) {
            return [];
        }
        const state = this.stateFor(groupCode);
        return state === undefined
            ? await this.groupApi.getGroupMemberList(groupCode, true)
            : await this.loadMembers(groupCode, state, forceFetch);
    }

    private async loadMembers(
        groupCode: string,
        state: GroupState,
        forceFetch = false,
    ): Promise<GroupMember[]> {
        if (!forceFetch && state.membersLoaded) {
            return [...state.members.values()];
        }
        return await this.dedupe(state.memberRequests, ALL_MEMBERS, async () => {
            const before = new Map(state.members);
            const members = await this.groupApi.getGroupMemberList(groupCode, true);
            if (this.groups.get(groupCode) !== state) {
                return members;
            }
            const refreshed = new Map(members.map((member) => [member.uid, member]));
            for (const [uid, member] of state.members) {
                if (before.get(uid) !== member) {
                    refreshed.set(uid, member);
                }
            }
            state.members = refreshed;
            state.membersLoaded = true;
            return [...refreshed.values()];
        });
    }

    async getMember(groupCode: string, uid: string): Promise<GroupMember | undefined> {
        const { signal } = this.lifetime;
        if (signal.aborted) {
            return undefined;
        }
        const state = this.stateFor(groupCode);
        if (state === undefined) {
            let members = await this.groupApi.getGroupMemberInfo(groupCode, [uid]);
            if (!signal.aborted && !members.some((member) => member.uid === uid)) {
                members = await this.groupApi.getGroupMemberList(groupCode, true);
            }
            return signal.aborted ? undefined : members.find((member) => member.uid === uid);
        }
        const known = state.members.get(uid);
        if (known !== undefined) {
            return known;
        }
        await this.dedupe(state.memberRequests, uid, async () => {
            const pendingList = state.memberRequests.get(ALL_MEMBERS);
            if (pendingList !== undefined) {
                await pendingList;
                if (this.groups.get(groupCode) !== state || state.members.has(uid)) {
                    return [];
                }
            }
            const members = await this.groupApi
                .getGroupMemberInfo(groupCode, [uid])
                .catch(async (cause: unknown) => {
                    // 单查失败时保留已有的事件回填，并兼容仅支持全量查询的构件。
                    if (this.groups.get(groupCode) !== state) {
                        return [];
                    }
                    const current = state.members.get(uid);
                    if (current !== undefined) {
                        return [current];
                    }
                    const fallback = state.membersLoaded
                        ? [...state.members.values()]
                        : await this.loadMembers(groupCode, state);
                    if (!fallback.some((member) => member.uid === uid)) {
                        throw cause;
                    }
                    return fallback;
                });
            if (this.groups.get(groupCode) !== state || state.members.has(uid)) {
                return members;
            }
            const member = members.find((item) => item.uid === uid);
            if (member !== undefined) {
                state.members.set(uid, member);
            } else if (!state.membersLoaded) {
                // 部分构件只确认单查请求，成员数据经事件或全量列表返回。
                return await this.loadMembers(groupCode, state);
            }
            return members;
        });
        return this.groups.get(groupCode) === state ? state.members.get(uid) : undefined;
    }

    private async dedupe(
        map: GroupState["memberRequests"],
        key: string | typeof ALL_MEMBERS,
        load: () => Promise<GroupMember[]>,
    ): Promise<GroupMember[]> {
        const current = map.get(key);
        if (current !== undefined) {
            return await current;
        }
        const promise = load().finally(() => {
            if (map.get(key) === promise) {
                map.delete(key);
            }
        });
        map.set(key, promise);
        return await promise;
    }
}
