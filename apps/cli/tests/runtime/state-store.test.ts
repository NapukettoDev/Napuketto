import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import process from "node:process";
import { expect, vi } from "vitest";
import {
    type AccountRuntime,
    accountDir,
    readAccountRuntime,
    writeAccountRuntime,
} from "../../src/runtime/state/index.js";
import { cliTest } from "../commands/support.js";

cliTest.skipIf(process.platform !== "win32")(
    "Windows 原子替换遇到 EPERM 时重试，永久失败时保留已提交状态",
    ({ cli }) => {
        const previous: AccountRuntime = {
            uin: "10001",
            pid: 123,
            startedAt: "2026-01-01T00:00:00.000Z",
            kind: "supervisor-child",
            status: "exited",
        };
        const running: AccountRuntime = {
            ...previous,
            pid: 456,
            startedAt: "2026-01-01T00:00:01.000Z",
            status: "running",
        };
        writeAccountRuntime(cli.dataDir, previous);
        const busy = Object.assign(new Error("runtime file in use"), { code: "EPERM" });
        const rename = vi.spyOn(fs, "renameSync");
        const failReplace = (): never => {
            throw busy;
        };
        try {
            rename.mockImplementationOnce(failReplace);
            syncBuiltinESMExports();
            writeAccountRuntime(cli.dataDir, running);
            expect(readAccountRuntime(cli.dataDir, previous.uin)).toEqual(running);

            rename.mockImplementation(failReplace);
            expect(() => writeAccountRuntime(cli.dataDir, previous)).toThrow(busy);
            expect(readAccountRuntime(cli.dataDir, previous.uin)).toEqual(running);
            expect(fs.readdirSync(accountDir(cli.dataDir, previous.uin))).toEqual(["runtime.json"]);
        } finally {
            rename.mockRestore();
            syncBuiltinESMExports();
        }
    },
);
