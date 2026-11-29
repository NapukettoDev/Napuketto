import type { CliAccountConfig } from "../../config/schema.js";

interface AccountDelta {
    added: CliAccountConfig[];
    removed: string[];
}

/** 配置变化仅调整受管集合，保留账号的存活进程与手动停止状态。 */
export function diffSupervisorAccounts(
    current: ReadonlyMap<string, CliAccountConfig>,
    next: readonly CliAccountConfig[],
): AccountDelta {
    const enabled = new Set(
        next.filter((account) => account.enabled !== false).map(({ qq }) => qq),
    );
    return {
        added: next.filter(({ qq }) => enabled.has(qq) && !current.has(qq)),
        removed: [...current.keys()].filter((qq) => !enabled.has(qq)),
    };
}
