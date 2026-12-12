import { raceWithTimeout } from "../../infra/index.js";
import { GroupBridge, type GroupEventChannel } from "../../native/bridge/index.js";
import {
    type Group,
    GroupListUpdateType,
    type NodeIQQNTWrapperSession,
} from "../../types/index.js";
import type { GroupApi } from "./group.js";

interface PendingList {
    result: Promise<Group[] | undefined>;
    cancel(): void;
}

/** 每个查询方只持有在途请求；持久快照由运行时缓存维护。 */
export class GroupListQuery {
    private pending: PendingList | undefined;

    read(
        api: GroupApi,
        channel: GroupEventChannel,
        session?: NodeIQQNTWrapperSession,
    ): Promise<Group[] | undefined> {
        if (this.pending !== undefined) return this.pending.result;
        const cancelled = Promise.withResolvers<undefined>();
        const snapshot = Promise.withResolvers<Group[] | undefined>();
        const result = snapshot.promise.finally(() => {
            if (this.pending?.result === result) this.pending = undefined;
        });
        // 注册监听或调用原生服务时可能同步派发事件，先公开同一请求给重入的查询。
        this.pending = { result, cancel: () => cancelled.resolve(undefined) };
        snapshot.resolve(this.fetch(api, channel, cancelled.promise, session));
        return result;
    }

    cancel(): void {
        this.pending?.cancel();
        this.pending = undefined;
    }

    private async fetch(
        api: GroupApi,
        channel: GroupEventChannel,
        cancelled: Promise<undefined>,
        session?: NodeIQQNTWrapperSession,
    ): Promise<Group[] | undefined> {
        using bridge = session === undefined ? undefined : new GroupBridge(session, channel);
        const snapshot = Promise.withResolvers<Group[]>();
        const offList = channel.on("Group/onGroupListUpdate", (type, groups) => {
            if (type === GroupListUpdateType.ALL) snapshot.resolve(groups);
        });
        const offEmpty = channel.on("Group/onGroupListInited", (empty) => {
            if (empty) snapshot.resolve([]);
        });
        try {
            bridge?.register();
            const response = api.getGroupList(true).then(() => snapshot.promise);
            return await raceWithTimeout(
                Promise.race([response, cancelled]),
                5000,
                () => undefined,
            );
        } finally {
            offList();
            offEmpty();
        }
    }
}
