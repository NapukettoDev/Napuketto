import { kernelError } from "@napuketto/kernel";
import { inferExtension, type MediaOutboundPolicy } from "@napuketto/media";
import { downloadProtocolMedia } from "../../../internal/domain/media.js";
import type { MessageMediaBudget } from "../../../internal/domain/message-media-budget.js";
import {
    CACHE_FILE_RE,
    cacheMediaFile,
    ENTRY_RE,
    leaseInternalMedia,
} from "../../../internal/infra/media-cache.js";

export interface ParsedInternalAsset {
    platform: "qq";
    account: string;
    namespace: "_tmp";
    entry: string;
    file: string;
}

export type ParseInternalAssetResult =
    | { ok: true; value: ParsedInternalAsset }
    | { ok: false; reason: "invalid_format" | "forbidden" };

const INTERNAL_SCHEME_PREFIX = "internal:";

/** 解析 Satori 内部媒体引用（internal:qq/<account>/_tmp/<entry>/<file>）。 */
export function parseInternalAsset(
    src: string,
    expectedAccount: string | undefined,
): ParseInternalAssetResult {
    if (!src.startsWith(INTERNAL_SCHEME_PREFIX)) {
        return { ok: false, reason: "invalid_format" };
    }
    const [platform, account, namespace, entry, file, extra] = src
        .slice(INTERNAL_SCHEME_PREFIX.length)
        .split("/");
    if (
        platform === undefined ||
        platform === "" ||
        account === undefined ||
        account === "" ||
        namespace !== "_tmp" ||
        entry === undefined ||
        file === undefined ||
        extra !== undefined
    ) {
        return { ok: false, reason: "invalid_format" };
    }
    if (platform !== "qq" || expectedAccount === undefined || account !== expectedAccount) {
        return { ok: false, reason: "forbidden" };
    }
    if (!ENTRY_RE.test(entry) || !CACHE_FILE_RE.test(file)) {
        return { ok: false, reason: "invalid_format" };
    }
    return {
        ok: true,
        value: { platform: "qq", account, namespace: "_tmp", entry, file },
    };
}

/** http(s) URL 前缀。 */
const HTTP_URL_RE = /^https?:\/\//i;
const UNSAFE_NAME_RE = /[^a-zA-Z0-9._-]/g;

/** Logical file title stays independent of the opaque, collision-free cache path. */
export function assetFileName(src: string): string | undefined {
    if (!HTTP_URL_RE.test(src)) return undefined;
    const name = (src.split("/").pop() ?? "").replace(UNSAFE_NAME_RE, "_");
    return name === "" || name === "." || name === ".." ? undefined : name;
}
interface AssetOptions {
    outboundPolicy?: MediaOutboundPolicy | undefined;
    localMediaRoots?: readonly string[] | undefined;
    account?: string;
    budget: MessageMediaBudget;
}

export async function resolveAsset(
    src: string,
    cacheDir: string,
    opts: AssetOptions,
): Promise<string> {
    if (src.startsWith(INTERNAL_SCHEME_PREFIX)) {
        const parsed = parseInternalAsset(src, opts.account);
        if (!parsed.ok) {
            throw kernelError(
                parsed.reason === "forbidden"
                    ? "内部媒体引用不属于当前平台及账号"
                    : "内部媒体引用格式无效",
                "INVALID_PARAM",
            );
        }
        const { account, entry, file } = parsed.value;
        return await opts.budget.addFile(await leaseInternalMedia(cacheDir, account, entry, file));
    }
    if (HTTP_URL_RE.test(src)) {
        const path = await cacheMediaFile(cacheDir, inferExtension(null, src), async (path) => {
            await downloadProtocolMedia(src, path, {
                outboundPolicy: opts.outboundPolicy,
                maxBytes: opts.budget.downloadMaxBytes,
                errorLabel: "下载资源失败",
            });
        });
        return await opts.budget.addFile(path);
    }
    return await opts.budget.resolveLocal(src, opts.localMediaRoots);
}
