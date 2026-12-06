/**
 * Satori 媒体代理路由（GET /v1/proxy/*）
 *
 * 解析 `internal:qq/<account>/_tmp/<entry>/<file>` 内部引用，经 MediaCache 租约
 * 校验并打开只读句柄后流式回传，避免向外部暴露本机缓存路径。
 */
import { type FileHandle, open } from "node:fs/promises";
import { extname } from "node:path";
import { Readable } from "node:stream";
import { isKernelError, kernelError } from "@napuketto/kernel";
import { detectFileType } from "@napuketto/media";
import type { RawRequestHook } from "@napuketto/network";
import { leaseInternalMedia, type MediaCache } from "../internal/infra/media-cache.js";
import { parseInternalAsset } from "./helper/element/asset.js";
import { HTTP_STATUS } from "./helper/index.js";

const PROXY_PATH = "/v1/proxy";
const PROXY_PREFIX = "/v1/proxy/";
const METHOD_NOT_ALLOWED = 405;

const EXTENSION_MIME_MAP: ReadonlyMap<string, string> = new Map([
    [".png", "image/png"],
    [".jpg", "image/jpeg"],
    [".jpeg", "image/jpeg"],
    [".gif", "image/gif"],
    [".webp", "image/webp"],
    [".bmp", "image/bmp"],
    [".svg", "image/svg+xml"],
    [".mp4", "video/mp4"],
    [".webm", "video/webm"],
    [".mov", "video/quicktime"],
    [".mp3", "audio/mpeg"],
    [".wav", "audio/wav"],
    [".ogg", "audio/ogg"],
    [".amr", "audio/amr"],
    [".silk", "audio/silk"],
    [".slk", "audio/silk"],
    [".pdf", "application/pdf"],
    [".txt", "text/plain"],
    [".json", "application/json"],
]);

/** Satori 媒体代理处理器依赖。 */
export interface SatoriMediaProxyDeps {
    cacheDir: string;
    account: string;
    mediaCache: MediaCache;
}

function jsonError(error: string, status: number): Response {
    return Response.json({ error }, { status });
}

function isNotFoundError(err: unknown): boolean {
    if (isKernelError(err) && err.code === "INVALID_PARAM") {
        return true;
    }
    return err instanceof Error && "code" in err && err.code === "ENOENT";
}

async function resolveContentType(leasedPath: string): Promise<string> {
    try {
        const detected = await detectFileType(leasedPath);
        return detected.mime;
    } catch {
        // Fallback to extension when magic-byte detection cannot identify the file (e.g. text/silk).
        return (
            EXTENSION_MIME_MAP.get(extname(leasedPath).toLowerCase()) ?? "application/octet-stream"
        );
    }
}

/** 构造 Satori `GET /v1/proxy/*` 原始请求处理器。 */
export function createSatoriProxyHandler(deps: SatoriMediaProxyDeps): RawRequestHook {
    return async (ctx, req) => {
        if (ctx.path !== PROXY_PATH && !ctx.path.startsWith(PROXY_PREFIX)) {
            return undefined;
        }
        if (ctx.method !== "GET") {
            return jsonError("method not allowed", METHOD_NOT_ALLOWED);
        }
        if (ctx.path === PROXY_PATH) {
            return jsonError("invalid proxy url", HTTP_STATUS.badRequest);
        }

        let pathname: string;
        try {
            pathname = new URL(req.url, "http://localhost").pathname;
        } catch {
            return jsonError("invalid proxy url", HTTP_STATUS.badRequest);
        }
        if (!pathname.startsWith(PROXY_PREFIX)) {
            return jsonError("invalid proxy url", HTTP_STATUS.badRequest);
        }

        let target: string;
        try {
            target = decodeURIComponent(pathname.slice(PROXY_PREFIX.length));
        } catch {
            return jsonError("invalid proxy url", HTTP_STATUS.badRequest);
        }

        const parsed = parseInternalAsset(target, deps.account);
        if (!parsed.ok) {
            return parsed.reason === "forbidden"
                ? jsonError("forbidden", HTTP_STATUS.forbidden)
                : jsonError("invalid internal asset", HTTP_STATUS.badRequest);
        }

        const { account, entry, file } = parsed.value;
        let handle: FileHandle | undefined;
        try {
            const opened = await deps.mediaCache.run(async () => {
                const leasedPath = await leaseInternalMedia(deps.cacheDir, account, entry, file);
                const fileHandle = await open(leasedPath, "r");
                handle = fileHandle;
                const info = await fileHandle.stat();
                if (!info.isFile()) {
                    throw kernelError("媒体缓存不是普通文件", "INVALID_PARAM");
                }
                const contentType = await resolveContentType(leasedPath);
                return { fileHandle, size: info.size, contentType };
            });
            const stream = opened.fileHandle.createReadStream({ start: 0, autoClose: true });
            const body = Readable.toWeb(stream);
            // Stream owns the FileHandle lifecycle from here on.
            handle = undefined;
            return new Response(body, {
                status: HTTP_STATUS.ok,
                headers: {
                    "content-type": opened.contentType,
                    "content-length": String(opened.size),
                },
            });
        } catch (err) {
            await handle?.close().catch(() => undefined);
            if (isNotFoundError(err)) {
                return jsonError("not found", HTTP_STATUS.notFound);
            }
            return jsonError("internal error", HTTP_STATUS.serverError);
        }
    };
}
