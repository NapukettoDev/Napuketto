/**
 * GroupApi 的原始响应守卫与解析：原生 wrapper 返回形状不稳定，这里集中做形状收窄
 * 与宽松提取，业务方法只消费解析结果（错误仍由调用方抛 KernelError）。
 */
import {
    hasNullableNumberProp,
    hasNullableStringProp,
    hasNumberProp,
    hasStringProp,
    isRecord,
    kernelError,
} from "../../infra/index.js";
import type { GroupBulletin, GroupDetailInfo, GroupMember } from "../../types/index.js";
import type { GroupMemberCursor } from "../../types/services/group-service.js";
import { unwrap } from "../result.js";

/** result 字段宽松取数（数字直接用，缺省 0 = 成功语义）。 */
export function toResultNumber(result: unknown): number {
    return typeof result === "number" ? result : 0;
}

/** 未知值 → string | undefined（非字符串一律丢弃）。 */
export function toOptionalString(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

/** 字符串键值 Map 收窄（非 Map / 非 string 项丢弃，不做元素级强转）。 */
export function toStringMap(value: unknown): Map<string, string> {
    const out = new Map<string, string>();
    if (!(value instanceof Map)) {
        return out;
    }
    for (const [key, val] of value) {
        if (typeof key === "string" && typeof val === "string") {
            out.set(key, val);
        }
    }
    return out;
}

/** 群成员形状判定（uid + uin 必备；展示 / 角色字段缺失即合法，存在则须类型正确）。 */
export function isGroupMember(val: unknown): val is GroupMember {
    return (
        isRecord(val) &&
        hasStringProp(val, "uid") &&
        hasStringProp(val, "uin") &&
        hasNullableStringProp(val, "nick") &&
        hasNullableStringProp(val, "cardName") &&
        hasNullableStringProp(val, "remark") &&
        (hasNullableStringProp(val, "joinTime") || hasNullableNumberProp(val, "joinTime")) &&
        (hasNullableStringProp(val, "lastSpeakTime") ||
            hasNullableNumberProp(val, "lastSpeakTime")) &&
        hasNullableNumberProp(val, "role") &&
        hasNullableNumberProp(val, "shutUpTime") &&
        hasNullableNumberProp(val, "sex") &&
        hasNullableNumberProp(val, "age")
    );
}

/** infos Map → 成员数组（逐项形状校验，非成员项丢弃）。 */
export function memberListOf(infos: Map<unknown, unknown>): GroupMember[] {
    const out: GroupMember[] = [];
    for (const value of infos.values()) {
        if (isGroupMember(value)) {
            out.push(value);
        }
    }
    return out;
}

/** 群详情形状判定（标识 / 名称 / 成员数四要素齐备；群号标识字段可选校验）。 */
export function isGroupDetailInfo(val: unknown): val is GroupDetailInfo {
    return (
        isRecord(val) &&
        hasStringProp(val, "groupCode") &&
        hasStringProp(val, "groupName") &&
        hasNumberProp(val, "memberNum") &&
        hasNumberProp(val, "maxMemberNum") &&
        hasNullableStringProp(val, "groupUin") &&
        hasNullableStringProp(val, "ownerUin")
    );
}

interface MemberPage {
    members: GroupMember[];
    finished: boolean;
    cursor: GroupMemberCursor | undefined;
}

export function extractMemberPage(method: string, raw: unknown): MemberPage {
    if (!isRecord(raw)) {
        throw kernelError(`${method} 返回格式无效（非对象）`, "INVALID_PARAM");
    }
    unwrap(method, toResultNumber(raw["errCode"]), toOptionalString(raw["errMsg"]));
    const result = isRecord(raw["result"]) ? raw["result"] : raw;
    const infos = result["infos"];
    if (!(infos instanceof Map)) {
        throw kernelError(`${method} 返回结果缺失 infos Map`, "INVALID_PARAM");
    }
    const ids = result["ids"];
    const last: unknown = Array.isArray(ids) ? ids.at(-1) : undefined;
    const cursor =
        isRecord(last) && typeof last["uid"] === "string" && typeof last["index"] === "number"
            ? { uid: last["uid"], index: last["index"] }
            : undefined;
    return { members: memberListOf(infos), finished: result["finish"] !== false, cursor };
}

/** 公告列表宽松提取（result 数组 / { bulletins } / { result: 数组 } 兼容，形状待校准）。 */
export function extractBulletins(result: unknown): GroupBulletin[] {
    const candidates: unknown[] = [result];
    if (isRecord(result)) {
        for (const key of ["bulletins", "announcementList", "result", "list"] as const) {
            candidates.push(result[key]);
        }
    }
    for (const candidate of candidates) {
        if (Array.isArray(candidate)) {
            return candidate.filter(isRecord);
        }
    }
    return [];
}

/**
 * 从 getGroupDetailInfo 返回提取群详情（兼容三种形状）：
 *  - result 为详情对象 → 直接返回
 *  - result 为 0/空 → 从 raw.groupInfo / detailInfo / info 提取
 * 提取不到（含数组 / 空对象 / 缺字段）返回 null，由调用方抛 KernelError。导出供单测。
 */
export function extractGroupDetail(result: unknown, raw: unknown): GroupDetailInfo | null {
    if (isGroupDetailInfo(result)) {
        return result;
    }
    if (!isRecord(raw)) {
        return null;
    }
    const candidate = raw["groupInfo"] ?? raw["detailInfo"] ?? raw["info"];
    return isGroupDetailInfo(candidate) ? candidate : null;
}
