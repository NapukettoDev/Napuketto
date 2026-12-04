/**
 * 群成员单查共享原语（OB11 / Milky / Satori 共用）
 *
 * QQNT 原生 `getUidByUins` 对机器人自身 UIN 与部分未入映射缓存的非好友群成员
 * 会返回缺失。统一按三级优先级解析目标成员：
 *   1. 自身快捷路径：`uin === self.uin` 且已有 `self.uid` 时跳过 `uinToUid`；
 *   2. 常规路径：`uinToUid` 命中后按 `uid` 查 `GroupCache.getMember` 或 `getGroupMemberInfo`；
 *   3. 兜底路径：`uinToUid` 失败/未命中或按 `uid` 未命中时，从 `GroupCache.getMembers`
 *      （`noCache=true` 或未装配缓存时走 `getGroupMemberList`）按 `member.uin` 精确匹配。
 */
import type { GroupApi, GroupCache, GroupMember } from "@napuketto/kernel";
import { errorMessage } from "@napuketto/kernel";
import type { AdapterLoggerLike } from "../infra/log.js";
import type { SelfIdentityRef } from "./uid-uin.js";

/** 群成员单查依赖视图（各协议 Api 的最小投影）。 */
export interface GroupMemberLookupDeps {
    groupApi: Pick<GroupApi, "getGroupMemberInfo" | "getGroupMemberList">;
    groupCache?: Pick<GroupCache, "getMember" | "getMembers"> | undefined;
    uinToUid: (uins: string[]) => Promise<Map<string, string>>;
    self?: SelfIdentityRef | undefined;
    logger?: AdapterLoggerLike | undefined;
    scope: "ob11" | "milky" | "satori";
}

/** 群成员单查参数。 */
export interface GroupMemberLookupOptions {
    groupCode: string;
    uin: string;
    noCache?: boolean | undefined;
}

/**
 * 按群号 + uin 解析群成员（未命中返回 undefined，由调用方按协议口径抛 NOT_FOUND）。
 */
export async function resolveGroupMemberByUin(
    deps: GroupMemberLookupDeps,
    opts: GroupMemberLookupOptions,
): Promise<GroupMember | undefined> {
    const { groupCode, uin } = opts;
    const noCache = opts.noCache === true;
    const selfUid =
        deps.self !== undefined &&
        deps.self.uin !== "" &&
        uin === deps.self.uin &&
        deps.self.uid !== undefined &&
        deps.self.uid !== ""
            ? deps.self.uid
            : undefined;

    const uid = selfUid ?? (await lookupUidFailSoft(deps, groupCode, uin));
    if (uid !== undefined) {
        const direct = await lookupMemberByUid(deps, groupCode, uid, noCache);
        if (direct !== undefined) {
            return direct;
        }
    }

    const members =
        noCache || deps.groupCache === undefined
            ? await deps.groupApi.getGroupMemberList(groupCode, noCache)
            : await deps.groupCache.getMembers(groupCode);
    return members.find(
        (member) => member.uin === uin || (selfUid !== undefined && member.uid === selfUid),
    );
}

async function lookupUidFailSoft(
    deps: GroupMemberLookupDeps,
    groupCode: string,
    uin: string,
): Promise<string | undefined> {
    try {
        const uid = (await deps.uinToUid([uin])).get(uin);
        return uid !== undefined && uid !== "" ? uid : undefined;
    } catch (err) {
        // fail-soft：uin→uid 失败后回退整群成员列表按 member.uin 匹配
        deps.logger?.debug(
            { group: groupCode, uin, error: errorMessage(err) },
            `${deps.scope}: 成员 uin→uid 失败，回退群成员列表匹配`,
        );
        return undefined;
    }
}

async function lookupMemberByUid(
    deps: GroupMemberLookupDeps,
    groupCode: string,
    uid: string,
    noCache: boolean,
): Promise<GroupMember | undefined> {
    if (noCache || deps.groupCache === undefined) {
        const members = await deps.groupApi.getGroupMemberInfo(groupCode, [uid]);
        return members.find((member) => member.uid === uid) ?? members[0];
    }
    return await deps.groupCache.getMember(groupCode, uid);
}
