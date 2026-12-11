import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";

const readyStateSchema = z.object({
    version: z.string().min(1),
    readyAt: z.number().int().positive(),
    platform: z.string().min(1),
    arch: z.string().min(1),
    globalPath: z.string().refine(isAbsolute).optional(),
    downloadPath: z.string().refine(isAbsolute).optional(),
});

export type QqReadyState = z.infer<typeof readyStateSchema>;

export interface QqReadyRecord {
    cfgDir: string;
    version: string;
    globalPath?: string;
    downloadPath?: string;
}

const READY_FILENAME = "qq-ready.json";

export function readQqReady(cfgDir: string): QqReadyState | undefined {
    try {
        const raw: unknown = JSON.parse(readFileSync(join(cfgDir, READY_FILENAME), "utf8"));
        return readyStateSchema.safeParse(raw).data;
    } catch {
        // A first run or partial history leaves no usable comparison.
        return undefined;
    }
}

export function recordQqReady({ cfgDir, version, globalPath, downloadPath }: QqReadyRecord): void {
    if (!isAbsolute(cfgDir) || version === "") {
        return;
    }
    const state: QqReadyState = {
        version,
        readyAt: Date.now(),
        platform: process.platform,
        arch: process.arch,
        globalPath,
        downloadPath,
    };
    const temp = join(cfgDir, `${READY_FILENAME}.${randomUUID()}.tmp`);
    try {
        writeFileSync(temp, JSON.stringify(state), { flag: "wx", mode: 0o600 });
        renameSync(temp, join(cfgDir, READY_FILENAME));
    } finally {
        rmSync(temp, { force: true });
    }
}
