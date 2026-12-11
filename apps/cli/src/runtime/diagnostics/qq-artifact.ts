import { readdirSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import {
    checkInstanceLock,
    compareQqVersions,
    isQqVersion,
    latestRelease,
    loadQqReleases,
    type QqInstallInfo,
    type QqReadyState,
    readQqReady,
} from "@napuketto/loader";

const INSTANCE_SCOPE = /^(?:\d{5,11}|default)$/;

export interface QqArtifactComparison {
    bundledVersion?: string;
    previousVersion?: string;
    downgrade: boolean;
}

export function qqScopeNames(dataRoot: string): string[] {
    try {
        return readdirSync(dataRoot, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && INSTANCE_SCOPE.test(entry.name))
            .map((entry) => entry.name);
    } catch {
        // A missing or inaccessible data root is reported by the directory inspection.
        return [];
    }
}

export function mostRecentQqReady(dataRoot: string): QqReadyState | undefined {
    let latest: QqReadyState | undefined;
    for (const account of qqScopeNames(dataRoot)) {
        const ready = readQqReady(join(dataRoot, account));
        if (ready?.platform === process.platform && ready.arch === process.arch) {
            if (latest === undefined || latest.readyAt < ready.readyAt) {
                latest = ready;
            }
        }
    }
    return latest;
}

export function bundledQqVersion(): string | undefined {
    try {
        return latestRelease(loadQqReleases()).version;
    } catch {
        // Manual installations can remain usable without a packaged release for the host.
        return undefined;
    }
}

export function compareQqArtifact(
    artifact: QqInstallInfo,
    previous?: QqReadyState,
): QqArtifactComparison {
    const bundledVersion = bundledQqVersion();
    const previousVersion = previous?.version;
    return {
        ...(bundledVersion === undefined ? {} : { bundledVersion }),
        ...(previousVersion === undefined ? {} : { previousVersion }),
        downgrade:
            previousVersion !== undefined &&
            isQqVersion(previousVersion) &&
            compareQqVersions(artifact.version, previousVersion) < 0,
    };
}

export function qqArtifactSource(artifact: QqInstallInfo): string {
    switch (artifact.origin) {
        case "pinned":
            return "显式固定";
        case "managed-cache":
            return "受管缓存";
        default:
            return artifact.source === "local" ? "本机安装" : "缓存";
    }
}

/** default and a named entry have separate launcher locks while sharing the native data location. */
export function competingQqScope(dataRoot: string, account: string): string | undefined {
    const scopes =
        account === "default"
            ? qqScopeNames(dataRoot).filter((scope) => scope !== "default")
            : ["default"];
    return scopes.find((scope) => checkInstanceLock(join(dataRoot, scope)).occupied);
}
