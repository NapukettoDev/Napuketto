import type { ChildProcess } from "node:child_process";
import { isRecord } from "@napuketto/kernel";
import { isValidPid } from "@napuketto/loader";
import { type AccountRuntime, writeAccountRuntime } from "../state/index.js";

export interface HostIdentity {
    type: "host";
    selfHostPid: number;
    selfHostCmdline?: string;
}

function isHostIdentity(input: unknown): input is HostIdentity {
    return (
        isRecord(input) &&
        input["type"] === "host" &&
        isValidPid(input["selfHostPid"]) &&
        (input["selfHostCmdline"] === undefined || typeof input["selfHostCmdline"] === "string")
    );
}

export class ManagedAccount {
    child?: ChildProcess;
    stopTimer?: NodeJS.Timeout;
    restartTimer?: NodeJS.Timeout;
    manuallyStopped = false;
    restartRequested = false;
    restartCount = 0;
    failures = 0;
    runtime?: AccountRuntime;

    readonly dataRoot: string;
    readonly uin: string;
    constructor(dataRoot: string, uin: string) {
        this.dataRoot = dataRoot;
        this.uin = uin;
    }

    get busy(): boolean {
        return this.child !== undefined || this.restartTimer !== undefined;
    }

    cancelRestart(): void {
        clearTimeout(this.restartTimer);
        delete this.restartTimer;
        this.restartRequested = false;
    }

    private persist(runtime: AccountRuntime): void {
        this.runtime = runtime;
        writeAccountRuntime(this.dataRoot, runtime);
    }

    begin(child: ChildProcess, cmdline: string): void {
        this.child = child;
        if (child.pid === undefined) return;
        this.persist({
            uin: this.uin,
            pid: child.pid,
            startedAt: new Date().toISOString(),
            cmdline,
            kind: "supervisor-child",
            status: "running",
            restartCount: this.restartCount,
        });
        child.on("message", (message: unknown) => {
            if (this.child !== child || !this.runtime || !isHostIdentity(message)) return;
            const { selfHostPid, selfHostCmdline } = message;
            this.persist({
                ...this.runtime,
                selfHostPid,
                ...(selfHostCmdline === undefined ? {} : { selfHostCmdline }),
            });
        });
    }

    spawnFailed(cmdline: string): void {
        delete this.child;
        this.persist({
            uin: this.uin,
            pid: 0,
            startedAt: new Date().toISOString(),
            cmdline,
            kind: "supervisor-child",
            status: "exited",
            exitCode: 1,
            restartCount: this.restartCount,
        });
    }

    /** 子进程身份隔离旧一代的 error、exit 和 IPC 迟到消息。 */
    exit(child: ChildProcess, exitCode: number | null, cmdline: string): boolean {
        if (this.child !== child) return false;
        clearTimeout(this.stopTimer);
        delete this.stopTimer;
        delete this.child;
        if (child.pid === undefined || !this.runtime) {
            this.spawnFailed(cmdline);
        } else {
            this.persist({ ...this.runtime, status: "exited", exitCode });
        }
        return true;
    }
}
