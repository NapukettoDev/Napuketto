import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@napuketto/kernel";
import type { CliAccountConfig, CliConfig } from "./schema.js";
import { PROTOCOL_NAMES } from "./template.js";

const SENSITIVE_KEY = /^(?:token|access[_-]?token|secret|password)$/i;

function maskSecrets(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(maskSecrets);
    }
    return isRecord(value) ? maskRecord(value) : value;
}

/** 空串表示未配置凭据，预览中保留该状态。 */
function maskRecord(record: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(record).map(([key, value]) => [
            key,
            SENSITIVE_KEY.test(key) && typeof value === "string" && value !== ""
                ? "***"
                : maskSecrets(value),
        ]),
    );
}

export function configOutputRecord(
    config: CliConfig,
    showSecrets?: boolean,
): Record<string, unknown> {
    const record = {
        dataDir: config.dataDir,
        autoRestart: config.autoRestart,
        restartDelayMs: config.restartDelayMs,
        accounts: config.accounts,
        nativeMediaPatch: config.nativeMediaPatch,
        ...(config.log === undefined ? {} : { log: config.log }),
    };
    return showSecrets === true ? record : maskRecord(record);
}

function accountChanges(previous: CliAccountConfig, next: CliAccountConfig): string[] {
    const changes: string[] = [];
    if ((previous.enabled ?? true) !== (next.enabled ?? true)) {
        changes.push(next.enabled === false ? "停用" : "启用");
    }
    for (const protocol of PROTOCOL_NAMES) {
        if (!isDeepStrictEqual(previous[protocol], next[protocol])) {
            changes.push(protocol);
        }
    }
    return changes;
}

export function summarizeConfigChanges(previous: CliConfig, next: CliConfig): string[] {
    const summary: string[] = [];
    const globalFields = [
        "dataDir",
        "autoRestart",
        "restartDelayMs",
        "nativeMediaPatch",
        "log",
    ] as const;
    for (const field of globalFields) {
        if (!isDeepStrictEqual(previous[field], next[field])) {
            summary.push(`更新 ${field}`);
        }
    }

    const remaining = new Map(previous.accounts.map((account) => [account.qq, account]));
    for (const account of next.accounts) {
        const before = remaining.get(account.qq);
        if (before === undefined) {
            summary.push(`新增账号 ${account.qq}`);
            continue;
        }
        remaining.delete(account.qq);
        const changes = accountChanges(before, account);
        if (changes.length > 0) {
            summary.push(`更新账号 ${account.qq}（${changes.join("、")}）`);
        }
    }
    for (const qq of remaining.keys()) {
        summary.push(`删除账号 ${qq}`);
    }
    return summary;
}
