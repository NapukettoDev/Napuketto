import { stat } from "node:fs/promises";
import process from "node:process";
import { stripVTControlCharacters, styleText } from "node:util";
import { CONFIG_FILE_MODE, getErrorCode, resolveDataRoot } from "@napuketto/kernel";
import { parseInlineConfig } from "../config/inline.js";
import { validateProtocolSections } from "../config/protocol-validate.js";
import { validateSandboxConfigPaths } from "../config/sandbox.js";
import type { CliConfig } from "../config/schema.js";
import { readCliConfigFile, resolveCliConfigSource } from "../config/store.js";
import { requiresListenerToken } from "../config/wizard/listeners.js";
import {
    type DoctorFinding,
    inspectDataRoot,
    inspectLocalQq,
    inspectQqDataPaths,
    inspectStub,
} from "../runtime/diagnostics/doctor-state.js";
import {
    activeListeners,
    overlappingPorts,
    probeListener,
} from "../runtime/diagnostics/listener-probe.js";

export interface DoctorOptions {
    dataDir?: string;
    qqPath?: string;
    stubDir?: string;
    json?: boolean;
}

const GROUPS = {
    runtime: "运行环境",
    config: "生效配置",
    listeners: "端口与监听安全",
    data: "数据目录与残留状态",
    native: "本机启动文件",
} as const;

type DoctorGroup = keyof typeof GROUPS;

interface DoctorCheck extends DoctorFinding {
    group: DoctorGroup;
}

interface ConfigInspection {
    config?: CliConfig;
    findings: DoctorFinding[];
}

function checkNode(): DoctorFinding {
    const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
    const version = `Node.js ${process.versions.node}`;
    return major > 24 || (major === 24 && minor >= 11)
        ? { id: "node-version", status: "pass", message: `${version} 满足最低版本要求。` }
        : {
              id: "node-version",
              status: "fail",
              message: `${version} 低于 24.11.0。`,
              fix: "安装 Node.js 24.11.0 或更高版本，然后重新运行 napuketto doctor。",
          };
}

async function checkConfigMode(path: string): Promise<DoctorFinding | undefined> {
    const id = "config-permissions";
    try {
        const mode = (await stat(path)).mode & 0o7777;
        if (mode === CONFIG_FILE_MODE) {
            return { id, status: "pass", message: "配置文件权限为 0o600。" };
        }
        const quoted = `'${path.replaceAll("'", "'\"'\"'")}'`;
        return {
            id,
            status: "warn",
            message: `配置文件权限为 0o${mode.toString(8)}，建议使用 0o600。`,
            fix: `chmod 600 -- ${quoted}`,
        };
    } catch (err) {
        if (getErrorCode(err) === "ENOENT") {
            return;
        }
        return {
            id,
            status: "warn",
            message: "无法读取配置文件权限。",
            fix: "确认配置文件存在，并检查运行用户对所在目录的访问权限。",
        };
    }
}

async function inspectConfig(opts: DoctorOptions): Promise<ConfigInspection> {
    const id = "config";
    let source = "生效配置";
    const findings: DoctorFinding[] = [];
    let config: CliConfig;
    try {
        const resolved = resolveCliConfigSource(opts);
        if (resolved.source === "inline") {
            source = "NAPUKETTO_CONFIG_JSON";
            config = parseInlineConfig(resolved.text);
        } else {
            source = resolved.path;
            if (process.platform !== "win32") {
                const permissions = await checkConfigMode(resolved.path);
                if (permissions !== undefined) {
                    findings.push(permissions);
                }
            }
            config = await readCliConfigFile(resolved.path, resolved.dataRoot);
        }
    } catch (err) {
        const missing = err instanceof Error && getErrorCode(err.cause) === "ENOENT";
        findings.unshift({
            id,
            status: "fail",
            message: `${source}：${missing ? "配置文件不存在" : "无法读取或解析配置"}。`,
            fix: missing
                ? "运行 napuketto config init 创建配置，再填写 [[accounts]]。"
                : "在同一环境运行 napuketto config validate，按提示修正配置。",
        });
        return { findings };
    }
    try {
        validateSandboxConfigPaths(config, opts.dataDir);
        await validateProtocolSections(config);
        findings.unshift({ id, status: "pass", message: `配置来源 ${source}，校验通过。` });
    } catch {
        // Parser errors can contain raw configuration values, including credentials.
        findings.unshift({
            id,
            status: "fail",
            message: `${source}：协议段或沙箱路径校验失败。`,
            fix: "在同一环境运行 napuketto config validate，按提示修正配置。",
        });
    }
    return { config, findings };
}

async function inspectListeners(config: CliConfig | undefined): Promise<DoctorFinding[]> {
    if (config === undefined) {
        return [
            {
                id: "listeners",
                status: "warn",
                message: "无法从配置读取监听项。",
                fix: "修复主配置后重新运行 napuketto doctor。",
            },
        ];
    }
    const listeners = activeListeners(config.accounts);
    if (listeners.length === 0) {
        return [{ id: "listeners", status: "pass", message: "启用的账号没有配置 TCP 监听。" }];
    }

    const findings: DoctorFinding[] = overlappingPorts(listeners).map(([port, owners]) => ({
        id: "port-overlap",
        status: "fail",
        message: `端口 ${port} 被多个监听配置使用：${owners.map(({ label }) => label).join("、")}。`,
        fix: "为这些监听设置不同的 port，或禁用多余的监听。",
    }));
    for (const listener of listeners) {
        const { label, host, port, token } = listener;
        if (requiresListenerToken(host, token)) {
            findings.push({
                id: "listener-token",
                status: "fail",
                message: `${label} 非回环监听缺少有效 Token。`,
                fix: "用 napuketto config token 生成随机 Token 并填入 token，或改绑 127.0.0.1 / ::1。",
            });
        }
        const error = await probeListener(listener);
        const endpoint = `${label}（${host}，TCP ${port}）`;
        if (error === undefined) {
            findings.push({ id: "port-bind", status: "pass", message: `${endpoint} 可绑定。` });
        } else {
            findings.push({
                id: "port-bind",
                status: "fail",
                message: `${endpoint} ${error === "EADDRINUSE" ? "已被占用" : "无法绑定"}（${error}）。`,
                fix:
                    error === "EADDRINUSE"
                        ? "用 napuketto status 检查已有实例，释放端口或更改 port。"
                        : "检查监听 host、port 及当前用户的绑定权限。",
            });
        }
    }
    return findings;
}

function renderDoctor(
    checks: DoctorCheck[],
    summary: Record<DoctorFinding["status"], number>,
): string {
    const lines: string[] = [];
    let group: DoctorGroup | undefined;
    const colors = { pass: "green", warn: "yellow", fail: "red" } as const;
    for (const check of checks) {
        if (check.group !== group) {
            group = check.group;
            lines.push(styleText("cyan", GROUPS[group]));
        }
        lines.push(
            `  ${styleText(colors[check.status], check.status.toUpperCase())}  ${stripVTControlCharacters(check.message)}`,
        );
        if (check.fix !== undefined) {
            lines.push(`        修复建议：${stripVTControlCharacters(check.fix)}`);
        }
    }
    lines.push(`\n合计 ${summary.pass} pass / ${summary.warn} warn / ${summary.fail} fail`);
    return lines.join("\n");
}

export async function cmdDoctor(opts: DoctorOptions): Promise<void> {
    const checks: DoctorCheck[] = [];
    const add = (group: DoctorGroup, ...findings: DoctorFinding[]): void => {
        checks.push(...findings.map((finding) => ({ group, ...finding })));
    };
    add("runtime", checkNode());
    const { config, findings } = await inspectConfig(opts);
    add("config", ...findings);
    add("listeners", ...(await inspectListeners(config)));

    let dataRoot: string | undefined;
    try {
        dataRoot = resolveDataRoot(opts.dataDir);
        add("data", ...(await inspectDataRoot(dataRoot)));
    } catch {
        add("data", {
            id: "data-dir",
            status: "fail",
            message: "无法解析运行时数据根。",
            fix: "检查 --data-dir、NAPUKETTO_DATA 和沙箱路径限制。",
        });
    }
    const qq = await inspectLocalQq(dataRoot, opts.qqPath);
    if (dataRoot !== undefined) {
        add(
            "data",
            ...inspectQqDataPaths(
                dataRoot,
                qq.some((finding) => finding.id === "qq-native" && finding.status === "pass"),
            ),
        );
    }
    add("native", await inspectStub(opts.stubDir), ...qq);

    const summary = { pass: 0, warn: 0, fail: 0 };
    for (const { status } of checks) {
        summary[status] += 1;
    }
    const status = summary.fail > 0 ? "fail" : summary.warn > 0 ? "warn" : "pass";
    const output =
        opts.json === true || process.stdout.isTTY !== true
            ? JSON.stringify({ status, summary, checks }, null, 2)
            : renderDoctor(checks, summary);
    process.stdout.write(`${output}\n`);
    if (status === "fail") {
        process.exitCode = 1;
    }
}
