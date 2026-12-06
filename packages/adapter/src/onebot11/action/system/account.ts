/**
 * 账号票据与资料域动作
 *
 * - get_cookies：kernel TicketApi.getCookies，domain 缺省 v2.qq.com
 *   （NapCat 行为）；user_id 缺省用机器人自身 uin
 * - get_clientkey：kernel TicketApi.getClientKey
 * - get_csrf_token / get_credentials：qun.qq.com cookies 的 skey → bkn
 *   （csrf 等价物）；get_credentials 返回指定域名 cookies + bkn
 * - set_self_longnick / set_qq_profile / set_qq_avatar：kernel ProfileApi；
 *   set_qq_profile 的 sex 忽略，头像 URL 需先经 cacheDir 下载
 */

import { kernelError, TicketApi } from "@napuketto/kernel";
import { z } from "zod";
import { cacheProtocolDownload } from "../../../internal/domain/media.js";
import { assertTicketAccount, qqTicketDomain } from "../../../internal/domain/ticket-domain.js";
import { resolveLocalMedia } from "../../../internal/infra/local-media.js";
import type { OneBotApi } from "../../api/onebot-api.js";
import { defineOb11Action, type Ob11Action } from "../base-action.js";

/** URL 前缀（头像在线文件识别）。 */
const URL_PREFIX = /^https?:\/\//;

/** 默认域名。 */
const DEFAULT_DOMAIN = "v2.qq.com";

/** 默认域名（bkn 计算用）。 */
const BKN_DOMAIN = "qun.qq.com";

const ticketParamsSchema = z.object({
    domain: qqTicketDomain.optional(),
    user_id: z.number().int().optional(),
});

const getClientkeySchema = z.object({});

const getCsrfTokenSchema = z.object({});

const setSelfLongnickSchema = z.object({
    longNick: z.string(),
});

const setQQProfileSchema = z.object({
    nickname: z.string(),
    personal_note: z.string().optional(),
    sex: z.union([z.number(), z.string()]).optional(),
});

const setQQAvatarSchema = z.object({
    /** 本地路径（URL 需先下载，由装配方 cacheDir 支持）。 */
    file: z.string(),
});

function getOwnCookies(
    api: OneBotApi,
    domain: string,
    userId?: number,
): Promise<Record<string, string>> {
    assertTicketAccount(api.selfUin, userId);
    return api.ticketApi.getCookies(domain, api.selfUin);
}

function serializeCookies(cookies: Record<string, string>): string {
    return Object.entries(cookies)
        .map(([key, value]) => `${key}=${value}`)
        .join("; ");
}

/** URL 头像下载到缓存目录（cacheDir 缺省抛错）。 */
async function downloadAvatarToCache(url: string, api: OneBotApi): Promise<string> {
    const { cacheDir } = api;
    if (cacheDir === undefined || cacheDir === "") {
        throw kernelError("set_qq_avatar 处理 URL 需要缓存目录（装配方未注入）", "INVALID_STATE");
    }
    return await cacheProtocolDownload(cacheDir, url, {
        outboundPolicy: api.getMediaOutboundPolicy?.(),
        errorLabel: "头像下载失败",
    });
}

/**
 * 账号票据与资料域动作工厂（cookies / clientkey / csrf_token / credentials /
 * self_longnick / qq_profile / qq_avatar）。
 */
export function createSystemAccountActions(api: OneBotApi): Ob11Action[] {
    return [
        defineOb11Action({
            name: "get_clientkey",
            schema: getClientkeySchema,
            handle: async () => {
                const raw = await api.ticketApi.getClientKey();
                return {
                    clientKey: raw.clientKey,
                    keyIndex: raw.keyIndex,
                    expireTime: raw.expireTime,
                    url: raw.url,
                };
            },
        }),
        defineOb11Action({
            name: "get_cookies",
            schema: ticketParamsSchema,
            handle: async (payload): Promise<{ cookies: string }> => {
                const domain = payload.domain ?? DEFAULT_DOMAIN;
                const cookies = await getOwnCookies(api, domain, payload.user_id);
                return { cookies: serializeCookies(cookies) };
            },
        }),
        defineOb11Action({
            name: "get_csrf_token",
            schema: getCsrfTokenSchema,
            handle: async () => {
                const cookies = await api.ticketApi.getCookies(BKN_DOMAIN, api.selfUin);
                const skey = cookies["skey"] ?? "";
                return { token: Number(TicketApi.getBkn(skey)) };
            },
        }),
        defineOb11Action({
            name: "get_credentials",
            schema: ticketParamsSchema,
            handle: async (payload): Promise<{ cookies: string; csrf_token: number }> => {
                const domain = payload.domain ?? BKN_DOMAIN;
                const cookies = await getOwnCookies(api, domain, payload.user_id);
                return {
                    cookies: serializeCookies(cookies),
                    csrf_token: Number(TicketApi.getBkn(cookies["skey"] ?? "")),
                };
            },
        }),
        defineOb11Action({
            name: "set_self_longnick",
            schema: setSelfLongnickSchema,
            handle: async (payload) => {
                await api.profileApi.setLongNick(payload.longNick);
                return null;
            },
        }),
        defineOb11Action({
            name: "set_qq_profile",
            schema: setQQProfileSchema,
            handle: async (payload) => {
                await api.profileApi.setNickName(payload.nickname);
                if (payload.personal_note !== undefined) {
                    await api.profileApi.setLongNick(payload.personal_note);
                }
                return null;
            },
        }),
        defineOb11Action({
            name: "set_qq_avatar",
            schema: setQQAvatarSchema,
            handle: async (payload) => {
                const filePath = URL_PREFIX.test(payload.file)
                    ? await downloadAvatarToCache(payload.file, api)
                    : await resolveLocalMedia(payload.file, api.getLocalMediaRoots?.());
                await api.profileApi.setHeader(filePath);
                return null;
            },
        }),
    ];
}
