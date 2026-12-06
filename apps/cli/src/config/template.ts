import globalTemplate from "../../templates/global.toml?raw";
import kurobridgeTemplate from "../../templates/kurobridge.toml?raw";
import logTemplate from "../../templates/log.toml?raw";
import milkyTemplate from "../../templates/milky.toml?raw";
import onebot11Template from "../../templates/onebot11.toml?raw";
import satoriTemplate from "../../templates/satori.toml?raw";

export const RESERVED_PLACEHOLDER_QINS = ["123456", "654321"] as const;

export type QqInvalidReason = "format" | "placeholder";

/** QQ 号必须是 5–11 位纯数字，并避开模板占位值。 */
export function qqInvalidReason(qq: string): QqInvalidReason | undefined {
    if (!/^\d{5,11}$/.test(qq)) {
        return "format";
    }
    if (RESERVED_PLACEHOLDER_QINS.some((placeholder) => placeholder === qq)) {
        return "placeholder";
    }
    return;
}

export const PROTOCOL_NAMES = ["onebot11", "satori", "kurobridge", "milky"] as const;
export type ProtocolName = (typeof PROTOCOL_NAMES)[number];

const PROTOCOL_TEMPLATES: Record<ProtocolName, string> = {
    onebot11: onebot11Template,
    satori: satoriTemplate,
    kurobridge: kurobridgeTemplate,
    milky: milkyTemplate,
};

export interface AccountTemplateInput {
    qq: string;
    enabled?: boolean;
    /** full 与 docker 缺省选择 OneBot 11，custom 缺省不选择协议。 */
    protocols?: readonly ProtocolName[];
    /** 监听地址，仅应用于提供监听服务的协议。 */
    host?: string;
    /** 协议级鉴权 token。展开可选项时，实例级 token 示例也使用此值。 */
    token?: string;
    /** 入站协议的鉴权 token，优先于 token。 */
    listenerToken?: string;
    /** KuroBridge 服务端地址，仅应用于 KuroBridge。 */
    kurobridgeUrl?: string;
}

export interface RenderConfigOptions {
    preset?: "full" | "docker" | "custom";
    accounts?: readonly AccountTemplateInput[];
    /** 是否包含日志示例，full 与 custom 缺省包含。 */
    includeLog?: boolean;
    /** 展开标记为可选的行，供检查所有公开配置项时使用。 */
    uncommentOptional?: boolean;
}

const DEFAULT_ACCOUNT: AccountTemplateInput = { qq: RESERVED_PLACEHOLDER_QINS[0] };
const OPTIONAL_PREFIX = /^#\? /gm;
const DOCKER_HEADER = [
    "# Napuketto Docker 部署配置示例",
    "# 复制为 napuketto.toml 后填写 QQ 号。为入站服务生成随机 token，替换占位值后将所需监听的 enabled 改为 true。",
    "# 容器内绑定 0.0.0.0 才能接收 Compose 映射的流量。同网络容器也可能直连，客户端须配置相同 token。",
    "# 使用 docker compose up -d 启动。正向 WS、端口映射和其他部署选项见 docs/guides/docker.md。",
].join("\n");

function tomlString(value: string): string {
    if (!value.isWellFormed()) {
        throw new TypeError("TOML 字符串必须是合法 Unicode");
    }
    return JSON.stringify(value).replaceAll("\u007f", "\\u007F");
}

function renderProtocol(
    protocol: ProtocolName,
    account: AccountTemplateInput,
    docker: boolean,
): string {
    const host = account.host ?? (docker ? "0.0.0.0" : undefined);
    const configuredToken =
        protocol === "kurobridge" ? account.token : (account.listenerToken ?? account.token);
    const token = configuredToken ?? (docker ? "REPLACE_WITH_RANDOM_TOKEN" : undefined);
    let text = PROTOCOL_TEMPLATES[protocol];
    if (protocol === "kurobridge" && account.kurobridgeUrl !== undefined) {
        const url = tomlString(account.kurobridgeUrl);
        text = text.replace(/^url = "[^"]*"/m, () => `url = ${url}`);
    }
    if (host !== undefined) {
        text = text.replace(/^host = "[^"]*"/gm, () => `host = ${tomlString(host)}`);
    }
    if (token !== undefined) {
        const assignment = `token = ${tomlString(token)}`;
        text = text
            .replace(/^#\? token = "[^"]*"/m, () => assignment)
            .replace(/^#\? token = "[^"]*"/gm, () => `#? ${assignment}`);
    }
    // 非回环监听只有配置真实 token 才能启用，示例的占位值不能用于鉴权。
    if (docker && configuredToken === undefined) {
        text = text.replace(/^enabled = true/gm, "enabled = false");
    }
    return text;
}

/** 渲染带中文注释的配置；full 默认将其他协议作为可选示例附在同一账号下。 */
export function renderConfig(options: RenderConfigOptions = {}): string {
    const { preset = "full", accounts = [DEFAULT_ACCOUNT], uncommentOptional = false } = options;
    const docker = preset === "docker";
    const includeLog = options.includeLog ?? !docker;
    const sections = docker ? [DOCKER_HEADER, globalTemplate] : [globalTemplate];
    if (includeLog) {
        sections.push(logTemplate);
    }

    for (const account of accounts) {
        const qqHint = RESERVED_PLACEHOLDER_QINS.some((qq) => qq === account.qq)
            ? "  # 必须替换为真实 QQ 号，否则启动校验失败"
            : "";
        sections.push(
            [
                "[[accounts]]",
                `qq = ${tomlString(account.qq)}${qqHint}`,
                `enabled = ${account.enabled ?? true}  # 是否启用此账号，缺省 true`,
            ].join("\n"),
        );
        const protocols = account.protocols ?? (preset === "custom" ? [] : (["onebot11"] as const));
        for (const protocol of new Set(protocols)) {
            sections.push(renderProtocol(protocol, account, docker));
        }
        if (preset === "full" && options.accounts === undefined) {
            for (const template of [satoriTemplate, kurobridgeTemplate, milkyTemplate]) {
                sections.push(template.replace(/^(?!#)(?=\S)/gm, "#? "));
            }
        }
    }

    const content = sections
        .map((section) => {
            if (!docker || section === DOCKER_HEADER || section === logTemplate) {
                return section.trimEnd();
            }
            const prose = uncommentOptional ? /^#(?!\? ).*\n/gm : /^#.*\n/gm;
            return section
                .replace(prose, "")
                .replace(/\n{3,}/g, "\n\n")
                .trim();
        })
        .join("\n\n");
    return `${content.replace(OPTIONAL_PREFIX, uncommentOptional ? "" : "# ").replace(/\r\n?/g, "\n")}\n`;
}
