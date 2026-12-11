import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { isRecord } from "../shared/type-guards.js";
import { compareQqVersions, isQqVersion } from "./manifests/releases.js";
import { requireNativeFile } from "./native-file.js";
import type { QqInstallInfo } from "./types.js";

const NUMERIC_BUILD = /^\d+$/;

export function readPackageVersion(appDir: string): string | undefined {
    const path = join(appDir, "package.json");
    if (!existsSync(path)) {
        return undefined;
    }
    let raw: unknown;
    try {
        raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (cause) {
        throw new Error(`无法读取 QQ 构件版本文件：${path}`, { cause });
    }
    if (!isRecord(raw) || typeof raw["version"] !== "string" || !isQqVersion(raw["version"])) {
        throw new Error(`QQ 构件 package.json 缺少有效版本：${path}`);
    }
    const version = raw["version"];
    const build = raw["buildVersion"];
    return !version.includes("-") && typeof build === "string" && NUMERIC_BUILD.test(build)
        ? `${version}-${build}`
        : version;
}

export function validateQqArtifact(
    info: QqInstallInfo,
    platform: NodeJS.Platform = process.platform,
    packageVersion?: string,
): QqInstallInfo {
    if (platform !== "win32" && platform !== "linux") {
        throw new Error(`不支持在 ${platform} 上加载 QQ 原生构件`);
    }
    const appDir = dirname(info.wrapperPath);
    requireNativeFile(info.wrapperPath, platform, process.arch);
    requireNativeFile(join(appDir, "major.node"), platform, process.arch);
    const version = packageVersion ?? readPackageVersion(appDir);
    if (version !== undefined) {
        const [base = ""] = info.version.split("-");
        const expected = version.includes("-") ? info.version : base;
        if (compareQqVersions(version, expected) !== 0) {
            throw new Error(`QQ 构件版本 ${version} 与选定版本 ${info.version} 不一致：${appDir}`);
        }
    }
    return info;
}

export function cachedVersionInfo(root: string, version: string): QqInstallInfo {
    return {
        qqPath: join(root, "QQ.exe"),
        installDir: root,
        version,
        wrapperPath: join(root, "versions", version, "resources", "app", "wrapper.node"),
        source: "cached",
        origin: "managed-cache",
    };
}
