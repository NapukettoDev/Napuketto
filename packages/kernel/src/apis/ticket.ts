/**
 * TicketApi：票据语义化 API（ADR-009 统一错误语义）。
 * getClientKey 解包 TicketService.forceFetchClientKey；getCookies 经 ssl.ptlogin2.qq.com/jump
 * 跟随 3xx 重定向并跨跳累积 set-cookie 头（fetch 会吞掉 Set-Cookie 头，故用 node:https 手动请求）。
 */
import type { ClientRequest, IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import { kernelError } from "../infra/index.js";
import { requireKernelService } from "../infra/type-guards.js";
import type {
    ForceFetchClientKeyRetType,
    NodeIKernelTicketService,
    NodeIQQNTWrapperSession,
} from "../types/index.js";

/** 跳转请求超时（毫秒）。 */
const JUMP_TIMEOUT_MS = 10_000;

/** 跳转跟随最大跳数（防止重定向环）。 */
const MAX_JUMP_REDIRECTS = 5;

const JUMP_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

/** 允许请求 cookie 的 QQ 域名白名单模式。 */
const ALLOWED_COOKIE_DOMAIN_RE = /^(?:[a-z0-9-]+\.)*qq\.com$/i;

/** 合法 QQ 号（纯数字且不以 0 开头）。 */
const VALID_UIN_RE = /^[1-9]\d*$/;

export type JumpRequester = (
    url: string,
    options: { headers: Record<string, string> },
    callback: (res: IncomingMessage) => void,
) => ClientRequest;

export interface FetchJumpCookiesOptions {
    requester?: JumpRequester;
    maxRedirects?: number;
    timeoutMs?: number;
    validateRedirectUrl?: (url: URL) => boolean;
}

/** 票据 API：从 session 拿 ticket service，包装成语义化方法。 */
export class TicketApi {
    private readonly service: NodeIKernelTicketService;

    constructor(session: NodeIQQNTWrapperSession) {
        this.service = requireKernelService(session.getTicketService(), "getTicketService", [
            "forceFetchClientKey",
        ]);
    }

    /** 获取 clientKey（get_clientkey）。 */
    async getClientKey(): Promise<ForceFetchClientKeyRetType> {
        const raw = await this.service.forceFetchClientKey("");
        if (raw.result !== 0 || raw.clientKey === "") {
            throw kernelError(`forceFetchClientKey 失败: ${raw.errMsg}`, "UNKNOWN");
        }
        return raw;
    }

    /** 获取指定域名的 cookies（get_cookies；uin 为机器人 QQ 号）。 */
    async getCookies(domain: string, uin: string): Promise<Record<string, string>> {
        if (!ALLOWED_COOKIE_DOMAIN_RE.test(domain)) {
            throw kernelError(`非法 cookie 域名: ${domain}`, "INVALID_PARAM");
        }
        if (!VALID_UIN_RE.test(uin)) {
            throw kernelError(`非法 uin: ${uin}`, "INVALID_PARAM");
        }
        const { clientKey } = await this.getClientKey();
        const u1 = `https://${domain}/${uin}/infocenter`;
        const jumpUrl =
            "https://ssl.ptlogin2.qq.com/jump?ptlang=1033" +
            `&clientuin=${encodeURIComponent(uin)}` +
            `&clientkey=${encodeURIComponent(clientKey)}` +
            `&u1=${encodeURIComponent(u1)}` +
            "&keyindex=19";
        return fetchJumpCookies(jumpUrl);
    }

    /** 计算 bkn（get_csrf_token 与 web 接口共用；skey → bkn 哈希）。 */
    static getBkn(skey: string): string {
        let hash = 5381;
        for (let i = 0; i < skey.length; i += 1) {
            const code = skey.charCodeAt(i);
            hash = hash + (hash << 5) + code;
        }
        return (hash & 0x7f_ff_ff_ff).toString();
    }
}

interface JumpHopResult {
    statusCode: number;
    location: string | undefined;
    cookies: Record<string, string>;
}

function isAllowedRedirectUrl(url: URL): boolean {
    return url.protocol === "https:" && ALLOWED_COOKIE_DOMAIN_RE.test(url.hostname);
}

/** 写入单条 cookie：空值清空占位不覆盖已取得的非空票据。 */
function setCookieValue(target: Record<string, string>, name: string, value: string): void {
    if (value !== "" || !(name in target)) {
        target[name] = value;
    }
}

/** 合并本跳 set-cookie；后续跳清空占位值不覆盖已取得的非空票据。 */
function mergeCookies(target: Record<string, string>, incoming: Record<string, string>): void {
    for (const [name, value] of Object.entries(incoming)) {
        setCookieValue(target, name, value);
    }
}

function serializeCookieHeader(cookies: Record<string, string>): string {
    const pairs: string[] = [];
    for (const [name, value] of Object.entries(cookies)) {
        if (value !== "") {
            pairs.push(`${name}=${value}`);
        }
    }
    return pairs.join("; ");
}

function resolveRedirectUrl(
    location: string,
    currentUrl: string,
    validate: (url: URL) => boolean,
): string {
    let nextUrl: URL;
    try {
        nextUrl = new URL(location, currentUrl);
    } catch {
        throw kernelError(`获取 cookies 重定向地址非法: ${location}`, "INVALID_PARAM");
    }
    if (!validate(nextUrl)) {
        throw kernelError(
            `获取 cookies 重定向目标不在白名单内: ${nextUrl.hostname}`,
            "INVALID_PARAM",
        );
    }
    return nextUrl.toString();
}

function requestJumpHop(
    url: string,
    cookieHeader: string,
    remainingMs: number,
    requester: JumpRequester,
): Promise<JumpHopResult> {
    if (remainingMs <= 0) {
        return Promise.reject(kernelError("获取 cookies 超时", "TIMEOUT"));
    }
    return new Promise((resolve, reject) => {
        let settled = false;
        const finishError = (err: Error): void => {
            if (settled) return;
            settled = true;
            reject(err);
        };
        const headers: Record<string, string> = { "user-agent": JUMP_USER_AGENT };
        if (cookieHeader !== "") {
            headers["cookie"] = cookieHeader;
        }
        const req = requester(url, { headers }, (res) => {
            const cookies = parseSetCookieHeaders(res.headers["set-cookie"]);
            const locationHeader = res.headers["location"];
            const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;
            const statusCode = res.statusCode ?? 0;
            res.resume();
            res.on("end", () => {
                if (settled) return;
                settled = true;
                resolve({ statusCode, location, cookies });
            });
            res.on("error", (err) => {
                finishError(
                    kernelError(`获取 cookies 网络请求失败: ${err.message}`, "UNKNOWN", {
                        cause: err,
                    }),
                );
            });
        });
        req.setTimeout(remainingMs, () => {
            req.destroy();
            finishError(kernelError("获取 cookies 超时", "TIMEOUT"));
        });
        req.on("error", (err) => {
            finishError(
                kernelError(`获取 cookies 网络请求失败: ${err.message}`, "UNKNOWN", {
                    cause: err,
                }),
            );
        });
    });
}

/** 请求 jump 地址并跟随 3xx 重定向跨跳累积 set-cookie（fetch 吞 Set-Cookie，故用 node:https）。 */
export async function fetchJumpCookies(
    url: string,
    options: FetchJumpCookiesOptions = {},
): Promise<Record<string, string>> {
    const requester = options.requester ?? httpsGet;
    const maxRedirects = options.maxRedirects ?? MAX_JUMP_REDIRECTS;
    const timeoutMs = options.timeoutMs ?? JUMP_TIMEOUT_MS;
    const validateRedirectUrl = options.validateRedirectUrl ?? isAllowedRedirectUrl;
    const deadline = Date.now() + timeoutMs;
    const jar: Record<string, string> = Object.create(null);

    let currentUrl = url;
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
        const result = await requestJumpHop(
            currentUrl,
            serializeCookieHeader(jar),
            deadline - Date.now(),
            requester,
        );
        mergeCookies(jar, result.cookies);
        if (!REDIRECT_STATUS_CODES.has(result.statusCode) || !result.location) {
            return jar;
        }
        if (hop === maxRedirects) {
            throw kernelError("获取 cookies 重定向次数超限", "UNKNOWN");
        }
        currentUrl = resolveRedirectUrl(result.location, currentUrl, validateRedirectUrl);
    }
    return jar;
}

/**
 * 解析 set-cookie 头数组 → { name: value } dict（null 原型防原型键碰撞）。
 * 同一跳可能先下发子域真实票据、后附带根域空值清空占位，禁止空值覆盖同跳内已解析的非空值。
 */
export function parseSetCookieHeaders(raw: string[] | undefined): Record<string, string> {
    const cookies: Record<string, string> = Object.create(null);
    if (raw === undefined) {
        return cookies;
    }
    for (const line of raw) {
        const [pair] = line.split(";");
        if (pair !== undefined) {
            const eq = pair.indexOf("=");
            if (eq > 0) {
                const name = pair.slice(0, eq).trim();
                const value = pair.slice(eq + 1);
                if (name !== "") {
                    setCookieValue(cookies, name, value);
                }
            }
        }
    }
    return cookies;
}
