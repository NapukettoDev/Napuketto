import process from "node:process";
import { stripVTControlCharacters, styleText } from "node:util";
import { isPidAlive } from "./control.js";
import {
    type AccountRuntime,
    listAccountRuntimes,
    readSupervisorRuntime,
    type SupervisorRuntime,
} from "./store.js";

/** 状态聚合视图（status 命令输出）。 */
export interface AccountStatusRow {
    uin: string;
    pid: number;
    /** self-host 子进程 pid（诊断；可能缺省）。 */
    selfHostPid?: number;
    /** 文件状态 + liveness 修正后的实际状态。 */
    alive: boolean;
    kind: AccountRuntime["kind"];
    startedAt: string;
    restartCount: number;
    exitCode: number | null | undefined;
}

interface SupervisorStatus extends Pick<SupervisorRuntime, "pid" | "accounts" | "startedAt"> {
    alive: boolean;
}

interface StatusView {
    supervisor: SupervisorStatus | null;
    accounts: AccountStatusRow[];
}

/** 聚合各账号状态（liveness 修正：文件 running 但 pid 已死 → not running）。 */
export function aggregateStatus(
    runtimes: AccountRuntime[],
    aliveFn: (pid: number) => boolean = isPidAlive,
): AccountStatusRow[] {
    return runtimes.map((r) => ({
        uin: r.uin,
        pid: r.pid,
        ...(r.selfHostPid !== undefined ? { selfHostPid: r.selfHostPid } : {}),
        alive: r.status === "running" ? aliveFn(r.pid) : false,
        kind: r.kind,
        startedAt: r.startedAt,
        restartCount: r.restartCount ?? 0,
        exitCode: r.exitCode,
    }));
}

export function readStatus(dataRoot: string, qq?: string): StatusView {
    const supervisor = readSupervisorRuntime(dataRoot);
    const runtimes = listAccountRuntimes(dataRoot).filter((r) => qq === undefined || r.uin === qq);
    return {
        supervisor:
            supervisor === null
                ? null
                : {
                      pid: supervisor.pid,
                      alive: isPidAlive(supervisor.pid),
                      accounts: supervisor.accounts,
                      startedAt: supervisor.startedAt,
                  },
        accounts: aggregateStatus(runtimes),
    };
}

const HEADERS = ["QQ", "状态", "模式", "PID (宿主 PID)", "运行时长", "重启次数", "退出码"];
const COMPACT_HEADERS = ["QQ", "状态", "模式", "PID(宿主)", "时长", "重启", "码"];

function uptime(startedAt: string | undefined, alive: boolean, now: number): string {
    if (!alive || startedAt === undefined) {
        return "-";
    }
    const elapsed = now - Date.parse(startedAt);
    if (!Number.isFinite(elapsed)) {
        return "-";
    }
    const seconds = Math.max(0, Math.floor(elapsed / 1000));
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);
    if (days > 0) {
        return `${days}d${hours % 24}h`;
    }
    if (hours > 0) {
        return `${hours}h${minutes % 60}m`;
    }
    return minutes > 0 ? `${minutes}m${seconds % 60}s` : `${seconds}s`;
}

function stateLabel(alive: boolean): string {
    return alive ? "运行中" : "已停止";
}

function colorState(label: string): string {
    return styleText(label === "运行中" ? "green" : "yellow", label);
}

function sanitizeCell(text: string): string {
    return process.stdout.isTTY === true
        ? stripVTControlCharacters(text).replace(/[\u0080-\u009f]/gu, "")
        : text;
}

function accountCells(account: AccountStatusRow, now: number): string[] {
    const pid =
        account.selfHostPid === undefined
            ? `${account.pid}`
            : `${account.pid} (${account.selfHostPid})`;
    return [
        sanitizeCell(account.uin),
        stateLabel(account.alive),
        account.kind === "supervisor-child" ? "托管" : "单账号",
        pid,
        uptime(account.startedAt, account.alive, now),
        String(account.restartCount),
        String(account.exitCode ?? "-"),
    ];
}

// 表格包含中文标签和 ASCII 状态数据，中文占两列；在填充空格后才加 ANSI 样式。
function cellWidth(text: string): number {
    return text.replace(/[\u4e00-\u9fff]/gu, "  ").length;
}

function renderTable(
    headers: string[],
    rows: string[][],
    gap: string,
    columns: number,
): string | undefined {
    const widths = headers.map(cellWidth);
    for (const row of rows) {
        row.forEach((cell, index) => {
            widths[index] = Math.max(widths[index] ?? 0, cellWidth(cell));
        });
    }
    const tableWidth = widths.reduce(
        (total, width) => total + width,
        gap.length * (widths.length - 1),
    );
    if (tableWidth > columns) {
        return undefined;
    }
    const formatRow = (cells: string[], header: boolean): string =>
        cells
            .map((cell, index) => {
                const padding = " ".repeat((widths[index] ?? 0) - cellWidth(cell));
                return (!header && index === 1 ? colorState(cell) : cell) + padding;
            })
            .join(gap)
            .trimEnd();
    return [
        styleText("bold", formatRow(headers, true)),
        ...rows.map((row) => formatRow(row, false)),
    ].join("\n");
}

function renderSupervisor(
    supervisor: SupervisorStatus | null,
    columns: number,
    now: number,
): string {
    const alive = supervisor?.alive === true;
    const state = stateLabel(alive);
    const details = `PID ${supervisor?.pid ?? "-"}  ${uptime(supervisor?.startedAt, alive, now)}`;
    const gap = cellWidth(`Supervisor ${state}  ${details}`) <= columns ? "  " : "\n";
    return `${styleText("bold", "Supervisor")} ${colorState(state)}${gap}${details}`;
}

export function renderStatusPanel(status: StatusView, columns = 80): string {
    const now = Date.now();
    const summary = renderSupervisor(status.supervisor, columns, now);
    if (status.accounts.length === 0) {
        return `${summary}\n没有匹配的账号状态`;
    }
    const rows = status.accounts.map((account) => accountCells(account, now));
    const accounts =
        renderTable(HEADERS, rows, "  ", columns) ??
        renderTable(COMPACT_HEADERS, rows, " ", columns) ??
        rows
            .map((row) =>
                row
                    .map(
                        (cell, index) =>
                            `${COMPACT_HEADERS[index]} ${index === 1 ? colorState(cell) : cell}`,
                    )
                    .join("\n"),
            )
            .join("\n\n");
    return `${summary}\n${accounts}`;
}
