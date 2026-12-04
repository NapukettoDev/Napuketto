import { kernelError } from "@napuketto/kernel";
import { z } from "zod";

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export const qqTicketDomain = z.string().refine((domain) => {
    return (
        domain.length <= 253 &&
        domain.toLowerCase().endsWith(".qq.com") &&
        domain.split(".").every((label) => HOST_LABEL.test(label))
    );
}, "domain 必须是合法的 qq.com 子域名");

export function assertTicketAccount(selfUin: string, userId: number | undefined): void {
    if (userId !== undefined && String(userId) !== selfUin) {
        throw kernelError("只能查询当前账号的凭据", "INVALID_PARAM");
    }
}
