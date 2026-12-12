import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import type { ProtocolKey } from "../../contract/constants.js";
import { getErrorCode, getErrorMessage } from "../../shared/type-guards.js";
import { env, isEnvEnabled } from "./env.js";
import { ConfigError } from "./errors.js";
import type { KernelLike } from "./types.js";

/** 协议段表（协议键 → 宽松段对象；装配时 zod 校验）。 */
type SectionMap = Record<ProtocolKey, Record<string, unknown>>;

export interface ProtocolSections {
    cfgFile: string;
    sections: SectionMap;
}

/** 内联来源时 cfgFile 的哨兵值（非文件路径；日志/错误标注里不出现真实路径）。 */
const INLINE_CONFIG_SENTINEL = "<inline>";

/** Relative local media roots in IPC and network mode have the same deployment base. */
export function localMediaBaseDir(cfgFile: string, dataRoot: string | undefined): string {
    return cfgFile === INLINE_CONFIG_SENTINEL
        ? resolve(dataRoot ?? ".")
        : dirname(resolve(cfgFile));
}

/** 用动态加载的协议 schema 校验内存配置，保留宿主配置错误的退出码。 */
export function parseProtocolSeed(
    label: string,
    schema: { parse(input: unknown): unknown },
    section: Record<string, unknown>,
): unknown {
    try {
        return schema.parse(section);
    } catch (error) {
        const detail = getErrorMessage(error).replace(/\s+/g, " ").trim();
        throw new ConfigError(`协议配置 ${label} 段校验失败: ${detail}`, { cause: error });
    }
}

const section = z.record(z.string(), z.unknown()).optional();
const documentSchema = z.object({
    accounts: z
        .array(
            z.object({
                qq: z.string().min(1),
                onebot11: section,
                satori: section,
                kurobridge: section,
                milky: section,
            }),
        )
        .min(1),
    log: section,
});

export interface HostConfig {
    cfgFile: string;
    document?: z.infer<typeof documentSchema>;
}

function parseDocument(input: unknown, cfgFile: string): HostConfig {
    const result = documentSchema.safeParse(input);
    if (!result.success) {
        throw new ConfigError(`主配置无效: ${cfgFile} ${result.error.issues[0]?.path.join(".")}`);
    }
    const document = result.data;
    if (new Set(document.accounts.map((account) => account.qq)).size !== document.accounts.length) {
        throw new ConfigError("主配置账号重复");
    }
    return { cfgFile, document };
}

export function readHostConfig(kernel: Pick<KernelLike, "parseToml">): HostConfig {
    const text = env.NAPUKETTO_CONFIG_JSON;
    if (text?.trim()) {
        let input: unknown;
        try {
            input = JSON.parse(text);
        } catch {
            throw new ConfigError("内联配置 JSON 解析失败");
        }
        return parseDocument(input, env.NAPUKETTO_CONFIG_ORIGIN || INLINE_CONFIG_SENTINEL);
    }
    const cfgFile = env.NAPUKETTO_CONFIG || join(env.NAPUKETTO_CFG_DIR || ".", "napuketto.toml");
    let raw: string;
    try {
        raw = readFileSync(cfgFile, "utf8");
    } catch (cause) {
        if (
            !env.NAPUKETTO_CONFIG &&
            isEnvEnabled(env.NAPUKETTO_IPC) &&
            getErrorCode(cause) === "ENOENT"
        ) {
            return { cfgFile };
        }
        throw new ConfigError(`读取主配置失败: ${cfgFile}`, { cause });
    }
    let input: unknown;
    try {
        input = kernel.parseToml(raw);
    } catch {
        throw new ConfigError(`主配置 TOML 解析失败: ${cfgFile}`);
    }
    return parseDocument(input, cfgFile);
}

export function protocolSections({ document, cfgFile }: HostConfig, uin: string): ProtocolSections {
    const account = document?.accounts.find((item) => item.qq === uin);
    if (document !== undefined && !account) {
        throw new ConfigError(`主配置中找不到实际登录账号 ${uin}`);
    }
    return {
        cfgFile,
        sections: {
            onebot11: account?.onebot11 ?? {},
            satori: account?.satori ?? {},
            kurobridge: account?.kurobridge ?? {},
            milky: account?.milky ?? {},
        },
    };
}
