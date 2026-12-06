import { randomBytes } from "node:crypto";
import process from "node:process";
import { createInterface, type Key } from "node:readline";
import { styleText } from "node:util";
import { confirm, multiselect, select, text } from "@clack/prompts";
import type { AccountTemplateInput, ProtocolName } from "@napuketto/cli/config-template";
import { type CliOptions, PROTOCOL_LABELS, type Preset, validateQq } from "./options.js";

interface CustomAccount extends AccountTemplateInput {
    protocols: readonly ProtocolName[];
}

export type Configuration =
    | { preset: "full" | "docker" }
    | { preset: "custom"; account: CustomAccount };

const LOCAL_HOST = "127.0.0.1";
const ALL_INTERFACES = "0.0.0.0";

async function askPreset(): Promise<Preset | undefined> {
    const preset = await select<Preset>({
        message: "配置方式",
        options: [
            { value: "custom", label: "快速向导配置（推荐）" },
            { value: "full", label: "完整注释模板（full）" },
            { value: "docker", label: "Docker 部署模板（docker）" },
        ],
    });
    return typeof preset === "string" ? preset : undefined;
}

function askQq(): Promise<string | undefined> {
    // Clack 的 text 在提交时校验。readline 提供编辑中的实际输入，可实时显示校验结果。
    const { stdin, stdout } = process;
    const reader = createInterface({
        input: stdin,
        output: stdout,
        terminal: true,
        historySize: 0,
    });
    const prompt = (issue: string | undefined): string => {
        const status = issue === undefined ? "格式有效" : issue;
        return `QQ 号 ${styleText(issue === undefined ? "green" : "yellow", `(${status})`)} › `;
    };
    return new Promise((resolve) => {
        let currentIssue = validateQq("");
        function onKeypress(_input: string | undefined, key: Key): void {
            if (key.name === "return" || key.name === "enter") {
                return;
            }
            const issue = validateQq(reader.line);
            if (issue !== currentIssue) {
                currentIssue = issue;
                reader.setPrompt(prompt(issue));
                reader.prompt(true);
            }
        }
        stdin.on("keypress", onKeypress);
        reader.once("close", () => {
            stdin.off("keypress", onKeypress);
            resolve(undefined);
        });
        reader.on("line", (qq: string) => {
            const issue = validateQq(qq);
            if (issue === undefined) {
                resolve(qq);
                reader.close();
            } else {
                currentIssue = issue;
                reader.setPrompt(prompt(issue));
                reader.prompt();
            }
        });
        reader.setPrompt(prompt(currentIssue));
        reader.prompt();
    });
}

async function askProtocols(): Promise<ProtocolName[] | undefined> {
    const protocols = await multiselect<ProtocolName>({
        message: "启用哪些协议？",
        options: [
            { value: "onebot11", label: PROTOCOL_LABELS.onebot11 },
            { value: "milky", label: PROTOCOL_LABELS.milky },
            { value: "satori", label: PROTOCOL_LABELS.satori },
            { value: "kurobridge", label: PROTOCOL_LABELS.kurobridge },
        ],
        initialValues: ["onebot11"],
        required: true,
    });
    return typeof protocols === "symbol" ? undefined : protocols;
}

function validateKurobridgeUrl(input: string | undefined): string | undefined {
    const value = input?.trim() ?? "";
    const url = URL.parse(value);
    if (
        !/^wss?:\/\/[^/]/.test(value) ||
        !url?.hostname ||
        url.username ||
        url.password ||
        value.includes("#")
    ) {
        return "请输入有效的 ws:// 或 wss:// 服务端地址，地址中不能包含用户名、密码或片段。";
    }
    return;
}

async function askKurobridgeUrl(): Promise<string | undefined> {
    const url = await text({
        message: "KuroBridge 服务端地址",
        placeholder: "ws://127.0.0.1:25580",
        defaultValue: "ws://127.0.0.1:25580",
        validate: validateKurobridgeUrl,
    });
    return typeof url === "string" ? url.trim() : undefined;
}

async function askHost(): Promise<string | undefined> {
    const host = await select({
        message: "监听地址",
        options: [
            { value: LOCAL_HOST, label: LOCAL_HOST, hint: "仅本机访问" },
            {
                value: ALL_INTERFACES,
                label: ALL_INTERFACES,
                hint: "所有 IPv4 网卡，自动生成 Token",
            },
        ],
    });
    return typeof host === "string" ? host : undefined;
}

async function configureListener(
    hostOption: string | undefined,
    interactive: boolean,
): Promise<Pick<AccountTemplateInput, "host" | "listenerToken"> | undefined> {
    const host = hostOption ?? (interactive ? await askHost() : LOCAL_HOST);
    if (host === undefined) {
        return;
    }
    const generateToken =
        host !== LOCAL_HOST ||
        (interactive &&
            (await confirm({
                message: "为监听协议生成随机 Token？",
                initialValue: true,
            })));
    if (typeof generateToken !== "boolean") {
        return;
    }
    return generateToken
        ? { host, listenerToken: randomBytes(24).toString("base64url") }
        : { host };
}

export async function chooseConfiguration(
    opts: CliOptions,
    interactive: boolean,
): Promise<Configuration | undefined> {
    const preset = opts.preset ?? (interactive ? await askPreset() : "full");
    if (preset === undefined) {
        return;
    }
    if (preset !== "custom") {
        return { preset };
    }
    if (!interactive && (opts.qq === undefined || opts.protocols === undefined)) {
        throw new Error("无交互使用 custom 预设时必须指定 --qq 和 --protocol。");
    }

    const qq = opts.qq ?? (await askQq());
    if (qq === undefined) {
        return;
    }
    const protocols = opts.protocols ?? (await askProtocols());
    if (protocols === undefined) {
        return;
    }
    return configureAccount(qq, protocols, opts.host, interactive);
}

async function configureAccount(
    qq: string,
    protocols: ProtocolName[],
    host: string | undefined,
    interactive: boolean,
): Promise<Configuration | undefined> {
    const account: CustomAccount = { qq, protocols };
    if (interactive && protocols.includes("kurobridge")) {
        const kurobridgeUrl = await askKurobridgeUrl();
        if (kurobridgeUrl === undefined) {
            return;
        }
        account.kurobridgeUrl = kurobridgeUrl;
    }

    if (protocols.some((protocol) => protocol !== "kurobridge")) {
        const listener = await configureListener(host, interactive);
        return listener && { preset: "custom", account: { ...account, ...listener } };
    }
    if (host !== undefined) {
        throw new Error("--host 需要选择至少一种监听协议（OneBot 11、Milky 或 Satori）。");
    }
    return { preset: "custom", account };
}

export function configurationSummary(config: Configuration): string {
    if (config.preset !== "custom") {
        return config.preset === "full"
            ? "配置摘要 · 完整注释模板（full） · QQ 号待填写 · 默认启用 OneBot 11"
            : "配置摘要 · Docker 部署模板（docker） · QQ 号待填写 · OneBot 11 监听待配置 Token 后启用";
    }

    const { qq, protocols, host, listenerToken, kurobridgeUrl } = config.account;
    const lines = [
        `配置摘要 · QQ ***${qq.slice(-4)}`,
        `协议 · ${protocols.map((protocol) => PROTOCOL_LABELS[protocol]).join(" / ")}`,
    ];
    if (host !== undefined) {
        const token = listenerToken === undefined ? "未生成" : `***${listenerToken.slice(-4)}`;
        lines.push(`监听 · ${host} · Token ${token}`);
    }
    if (protocols.includes("kurobridge")) {
        lines.push(
            kurobridgeUrl === undefined
                ? "KuroBridge · 使用模板中的服务端地址"
                : "KuroBridge · 服务端地址已设置",
        );
    }
    return lines.join("\n");
}
