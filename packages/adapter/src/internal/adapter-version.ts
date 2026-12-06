/**
 * `@napuketto/adapter` 运行时版本号读取：从包根 `package.json` 读取 `version` 并缓存。
 * 候选路径同时覆盖源码直跑（`src/internal/`）与 tsdown 构建产物
 * （`dist/<chunk>.mjs` 或 `dist/<protocol>/index.mjs`），并校验 `name === "@napuketto/adapter"`，
 * 避免误读上级或其他包的 `package.json`。
 */
import { readFileSync } from "node:fs";
import { isRecord } from "@napuketto/kernel";

const PACKAGE_NAME = "@napuketto/adapter";
const CANDIDATES = ["../package.json", "../../package.json", "../../../package.json"] as const;

let cachedVersion: string | null | undefined;

/**
 * 读取 `@napuketto/adapter` 的 `package.json` 版本号（仅首次执行磁盘读取并缓存结果）。
 * @returns 非空版本字符串；全部候选读取或校验失败时返回 `null`。
 */
export function readAdapterVersion(): string | null {
    if (cachedVersion !== undefined) {
        return cachedVersion;
    }
    for (const rel of CANDIDATES) {
        try {
            const parsed: unknown = JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
            if (
                isRecord(parsed) &&
                parsed["name"] === PACKAGE_NAME &&
                typeof parsed["version"] === "string" &&
                parsed["version"].length > 0
            ) {
                cachedVersion = parsed["version"];
                return cachedVersion;
            }
        } catch {
            // 候选路径不存在或 JSON 解析失败，继续尝试下一候选
        }
    }
    cachedVersion = null;
    return null;
}
