import { isIP } from "node:net";
import process from "node:process";
import { parseArgs as parseNodeArgs } from "node:util";
import { type ProtocolName, qqInvalidReason } from "@napuketto/cli/config-template";

export type Preset = "full" | "docker" | "custom";

export const PROTOCOL_LABELS = {
    onebot11: "OneBot 11",
    milky: "Milky",
    satori: "Satori",
    kurobridge: "KuroBridge",
} satisfies { [Protocol in ProtocolName]: string };

export interface CliOptions {
    name: string | undefined;
    forced: boolean;
    nonInteractive: boolean;
    noInstall: boolean;
    help: boolean;
    preset: Preset | undefined;
    qq: string | undefined;
    protocols: ProtocolName[] | undefined;
    host: string | undefined;
}

export function validateQq(qq: string): string | undefined {
    switch (qqInvalidReason(qq)) {
        case "format":
            return "QQ 号必须是 5–11 位纯数字。";
        case "placeholder":
            return "请输入真实 QQ 号，模板占位值不可用。";
        default:
            return;
    }
}

function isProtocolName(value: string): value is ProtocolName {
    return Object.hasOwn(PROTOCOL_LABELS, value);
}

function parseProtocols(list: string): ProtocolName[] {
    const names = list.split(",").map((name) => name.trim().toLowerCase());
    return [...new Set(names)].map((name) => {
        if (!isProtocolName(name)) {
            throw new Error(
                "--protocol 必须提供逗号分隔的 onebot11、milky、satori 或 kurobridge。",
            );
        }
        return name;
    });
}

function parsePreset(value: string | undefined, customOptions: boolean): Preset | undefined {
    switch (value) {
        case undefined:
            return customOptions ? "custom" : undefined;
        case "custom":
            return value;
        case "full":
        case "docker":
            if (customOptions) {
                throw new Error("--qq、--protocol 和 --host 适用于 custom 预设。");
            }
            return value;
        default:
            throw new Error("--preset 必须是 full、docker 或 custom。");
    }
}

export function parseArgs(args: string[]): CliOptions {
    const { values, positionals } = parseNodeArgs({
        args,
        allowPositionals: true,
        options: {
            forced: { type: "boolean", short: "f" },
            yes: { type: "boolean", short: "y" },
            help: { type: "boolean", short: "h" },
            "no-interactive": { type: "boolean" },
            "no-install": { type: "boolean" },
            preset: { type: "string" },
            qq: { type: "string" },
            protocol: { type: "string" },
            host: { type: "string" },
        },
    });
    if (positionals.length > 1) {
        throw new Error("最多只能指定一个项目目录名。");
    }

    const { qq, protocol, host } = values;
    const preset = parsePreset(
        values.preset,
        [qq, protocol, host].some((value) => value !== undefined),
    );
    const qqError = qq === undefined ? undefined : validateQq(qq);
    if (qqError) {
        throw new Error(`--qq：${qqError}`);
    }
    if (host !== undefined && isIP(host) === 0) {
        throw new Error("--host 必须是 IPv4 或 IPv6 地址。");
    }
    return {
        name: positionals[0],
        forced: values.forced ?? false,
        nonInteractive: (values.yes ?? false) || (values["no-interactive"] ?? false),
        noInstall: values["no-install"] ?? false,
        help: values.help ?? false,
        preset,
        qq,
        protocols: protocol === undefined ? undefined : parseProtocols(protocol),
        host,
    };
}

export function isInteractive(opts: CliOptions): boolean {
    return (
        !opts.nonInteractive &&
        Boolean(process.stdin.isTTY && process.stdout.isTTY) &&
        process.env["CI"] !== "true"
    );
}
