import { errorMessage, isRecord, kernelError } from "../../infra/index.js";
import { toOptionalString, toResultNumber, toStringMap } from "./group-parsers.js";

const PROFILE_LOOKUP_LIMIT = 64;
const PROFILE_LOOKUP_CONCURRENCY = 4;

export interface IdentityLookupFallback {
    fromCache(id: string): string | undefined;
    fromProfile(id: string): Promise<string | null>;
}

export interface IdentityLookupLogger {
    debug?(obj: unknown, msg?: string): void;
}

interface GroupIdentityQuery {
    method: "getUidByUins" | "getUinByUids";
    mapKey: "uids" | "uins";
    query(ids: string[]): Promise<unknown>;
    isValid(id: string): boolean;
}

async function readGroupIdentities(
    ids: string[],
    lookup: GroupIdentityQuery,
    onFailure?: (error: unknown) => void,
): Promise<Map<string, string>> {
    if (ids.length === 0) {
        return new Map();
    }
    const { method, mapKey } = lookup;
    try {
        const raw = await lookup.query(ids);
        if (!isRecord(raw)) {
            throw kernelError(`${method} 返回非对象结果`, "INVALID_PARAM");
        }
        if (toResultNumber(raw["errCode"]) !== 0) {
            const error = kernelError(
                `${method} 失败: ${toOptionalString(raw["errMsg"]) ?? ""}`,
                "UNKNOWN",
            );
            if (onFailure === undefined) {
                throw error;
            }
            onFailure(error);
        }
        return toStringMap(raw[mapKey]);
    } catch (error) {
        if (onFailure === undefined) {
            throw error;
        }
        onFailure(error);
        return new Map();
    }
}

export async function resolveGroupIdentities(
    ids: string[],
    lookup: GroupIdentityQuery,
    fallback: IdentityLookupFallback | undefined,
    logger: IdentityLookupLogger | undefined,
): Promise<Map<string, string>> {
    if (fallback === undefined) {
        return readGroupIdentities(ids, lookup);
    }

    const resolved = new Map<string, string>();
    const missing: string[] = [];
    for (const id of new Set(ids)) {
        const cached = fallback.fromCache(id);
        if (cached === undefined || !lookup.isValid(cached)) {
            missing.push(id);
        } else {
            resolved.set(id, cached);
        }
    }

    const fromGroup = await readGroupIdentities(missing, lookup, (error) => {
        logger?.debug?.(
            { method: lookup.method, error: errorMessage(error) },
            "群服务身份查询失败，继续补齐缺失映射",
        );
    });
    const pendingProfile: string[] = [];
    for (const id of missing) {
        const value = fromGroup.get(id);
        if (value === undefined || !lookup.isValid(value)) {
            pendingProfile.push(id);
        } else {
            resolved.set(id, value);
        }
    }

    await fillFromProfiles(pendingProfile, resolved, lookup, fallback, logger);
    return resolved;
}

async function fillFromProfiles(
    ids: string[],
    resolved: Map<string, string>,
    lookup: GroupIdentityQuery,
    fallback: IdentityLookupFallback,
    logger: IdentityLookupLogger | undefined,
): Promise<void> {
    const limited = ids.slice(0, PROFILE_LOOKUP_LIMIT);
    for (let offset = 0; offset < limited.length; offset += PROFILE_LOOKUP_CONCURRENCY) {
        const batch = limited.slice(offset, offset + PROFILE_LOOKUP_CONCURRENCY);
        await Promise.all(
            batch.map(async (id) => {
                try {
                    const value = await fallback.fromProfile(id);
                    if (value !== null && lookup.isValid(value)) {
                        resolved.set(id, value);
                    }
                } catch (error) {
                    logger?.debug?.(
                        { method: lookup.method, error: errorMessage(error) },
                        "资料服务身份查询失败",
                    );
                }
            }),
        );
    }
}
