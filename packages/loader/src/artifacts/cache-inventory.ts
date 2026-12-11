import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { QqInstallInfo } from "./types.js";

const INVENTORY_FILENAME = "runtime-inventory.sha256";

function runtimeInventory(info: QqInstallInfo): string {
    const app = dirname(info.wrapperPath);
    const files = readdirSync(app, { recursive: true, withFileTypes: true });
    const inventory = files
        .filter((entry) => entry.isFile() || entry.isSymbolicLink())
        .map((entry) => {
            const path = join(entry.parentPath, entry.name);
            return JSON.stringify([relative(app, path), statSync(path).size]);
        })
        .sort();
    return createHash("sha256").update(inventory.join("\n")).digest("hex");
}

export function writeRuntimeInventory(info: QqInstallInfo): void {
    writeFileSync(join(info.installDir, INVENTORY_FILENAME), runtimeInventory(info), {
        flag: "wx",
    });
}

export function verifyRuntimeInventory(info: QqInstallInfo): void {
    const expected = readFileSync(join(info.installDir, INVENTORY_FILENAME), "utf8");
    if (expected !== runtimeInventory(info)) {
        throw new Error(`QQ 受管缓存的运行文件不完整：${info.installDir}`);
    }
}
