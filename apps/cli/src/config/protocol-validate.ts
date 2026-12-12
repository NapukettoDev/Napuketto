import { configError } from "@napuketto/kernel";
import type { CliAccountConfig, CliConfig } from "./schema.js";
import { PROTOCOL_NAMES, type ProtocolName } from "./template.js";

interface ProtocolIssue {
    path: readonly PropertyKey[];
    message: string;
}

interface ProtocolSchema {
    safeParse(
        input: unknown,
    ): { success: true } | { success: false; error: Error & { issues: readonly ProtocolIssue[] } };
}

type ProtocolSchemas = Record<ProtocolName, ProtocolSchema>;

/** 懒加载四个协议的 zod schema（adapter 根入口已导出）。 */
async function loadProtocolSchemas(): Promise<ProtocolSchemas> {
    const { kurobridgeConfigSchema, milkyConfigSchema, ob11ConfigSchema, satoriConfigSchema } =
        await import("@napuketto/adapter");
    return {
        onebot11: ob11ConfigSchema,
        satori: satoriConfigSchema,
        kurobridge: kurobridgeConfigSchema,
        milky: milkyConfigSchema,
    };
}

/**
 * 单账号协议段校验（空段 `{}` = 不启用，与 loader 装配语义一致而跳过——kurobridge 的 url
 * 必填只在段非空时生效；zod 错误压成单行，归 ConfigError 78 一族）。
 */
function validateAccountSections(
    account: CliAccountConfig,
    index: number,
    schemas: ProtocolSchemas,
): void {
    for (const key of PROTOCOL_NAMES) {
        const section = account[key];
        if (section === undefined || Object.keys(section).length === 0) {
            continue;
        }
        const result = schemas[key].safeParse(section);
        if (!result.success) {
            const detail = result.error.issues
                .map((issue) => {
                    const path = issue.path
                        .map((part) =>
                            typeof part === "number" ? `[${part}]` : `.${String(part)}`,
                        )
                        .join("");
                    return `accounts[${index}].${key}${path}: ${issue.message}`;
                })
                .join("；");
            throw configError(
                `账号 ${account.qq} 的 ${key} 段校验失败: ${detail} ${result.error.message.replace(/\s+/g, " ")}`,
                { cause: result.error },
            );
        }
    }
}

/** 校验配置中全部账号的协议段（与 loader 装配同 schema、同空段语义）。 */
export async function validateProtocolSections(config: CliConfig): Promise<void> {
    if (
        !config.accounts.some((account) => PROTOCOL_NAMES.some((key) => account[key] !== undefined))
    )
        return;
    const schemas = await loadProtocolSchemas();
    for (const [index, account] of config.accounts.entries()) {
        validateAccountSections(account, index, schemas);
    }
}
