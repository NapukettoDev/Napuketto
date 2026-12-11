/**
 * Satori 资源翻译（RawMessage → Satori Message / 频道 / 群组，纯函数 + 注入转换）
 *
 * 收方向 ID 空间：canonical at.target 是 uid，Satori 规范是 uin——经
 * uidToUin 批量转换（依赖注入，与 OB11 的 ReceiveTranslateContext 同思路）。
 */
import { ChatType, type RawMessage, toCanonicalElements } from "@napuketto/kernel";
import { toUnixSeconds } from "../../internal/domain/raw-message.js";
import { MS_TO_SEC } from "../../internal/domain/uid-uin.js";
import type { Channel, Message } from "../types/index.js";
import { canonicalToSatoriElements } from "./element/canonical.js";
import { renderElements, type SatoriElement } from "./element/element.js";
import { toDirectChannel, toGroupChannel, toGuild, toUser } from "./ids.js";

const HTTP_URL_RE = /^https?:\/\//i;
const INTERNAL_SCHEME_PREFIX = "internal:";

function removeUnsafeAsset(element: SatoriElement): void {
    delete element.attrs?.["src"];
    if (element.type === "img") {
        element.type = "text";
        element.text = "[图片不可用]";
    }
}

function isSafeMediaSrc(src: string): boolean {
    return (
        HTTP_URL_RE.test(src) ||
        (src.startsWith(INTERNAL_SCHEME_PREFIX) && src.length > INTERNAL_SCHEME_PREFIX.length)
    );
}

function stripUnsafeElementAssets(elements: SatoriElement[]): void {
    for (const element of elements) {
        const attrs = element.attrs;
        const source = attrs?.["src"];
        if (attrs !== undefined && source !== undefined && !isSafeMediaSrc(source)) {
            removeUnsafeAsset(element);
        }
        if (element.children !== undefined) {
            stripUnsafeElementAssets(element.children);
        }
    }
}

async function resolveSingleElementAsset(
    element: SatoriElement,
    publishLocalAsset: NonNullable<SatoriTranslateDeps["publishLocalAsset"]>,
): Promise<void> {
    const attrs = element.attrs;
    const source = attrs?.["src"];
    if (attrs === undefined || source === undefined || isSafeMediaSrc(source)) {
        return;
    }
    const reference = await publishSafeAsset(source, publishLocalAsset);
    if (reference !== undefined) {
        attrs["src"] = reference;
        return;
    }
    removeUnsafeAsset(element);
}

async function publishSafeAsset(
    source: string,
    publishLocalAsset: NonNullable<SatoriTranslateDeps["publishLocalAsset"]>,
): Promise<string | undefined> {
    if (source === "") return undefined;
    try {
        const reference = await publishLocalAsset(source);
        return reference !== undefined && isSafeMediaSrc(reference) ? reference : undefined;
    } catch {
        // 导出失败时保留消息并按无本地引用处理。
        return undefined;
    }
}

async function resolveElementAssets(
    elements: SatoriElement[],
    publishLocalAsset: NonNullable<SatoriTranslateDeps["publishLocalAsset"]>,
): Promise<void> {
    for (const element of elements) {
        await resolveSingleElementAsset(element, publishLocalAsset);
        if (element.children !== undefined) {
            await resolveElementAssets(element.children, publishLocalAsset);
        }
    }
}

/** 收方向翻译依赖（uid → uin 转换，缺省 at 原样 uid）。 */
export interface SatoriTranslateDeps {
    /** 机器人自身 uin（频道类型判定 / 私聊对端兜底）。 */
    selfUin: string;
    /** uid → uin（at 目标 / 用户 ID；缺省不转换）。 */
    uidToUin?: (uids: string[]) => Promise<Map<string, string>>;
    publishLocalAsset?: ((path: string) => Promise<string | undefined>) | undefined;
}

async function renderMessageContent(raw: RawMessage, deps: SatoriTranslateDeps): Promise<string> {
    const elementDeps: { uidToUin?: (uids: string[]) => Promise<Map<string, string>> } = {};
    if (deps.uidToUin !== undefined) {
        elementDeps.uidToUin = deps.uidToUin;
    }
    const canonical = toCanonicalElements(raw);
    if (deps.publishLocalAsset !== undefined) {
        for (const element of canonical) {
            if (element.type !== "image" || !element.url || element.path === element.url) continue;
            const reference = await publishSafeAsset(element.path, deps.publishLocalAsset);
            if (reference !== undefined) {
                element.path = reference;
                delete element.url;
            }
        }
    }
    const elements = await canonicalToSatoriElements(canonical, elementDeps);
    if (deps.publishLocalAsset !== undefined) {
        await resolveElementAssets(elements, deps.publishLocalAsset);
    } else {
        stripUnsafeElementAssets(elements);
    }
    return renderElements(elements);
}

function directMessageResources(
    raw: RawMessage,
    selfUin: string,
): Pick<Message, "channel" | "user"> {
    const senderUin = raw.senderUin ?? "";
    const peerUin = raw.peerUin ?? "";
    const peerId = peerUin !== "" && peerUin !== selfUin ? peerUin : senderUin || peerUin;
    const nickname = raw.sendNickName ?? "";
    return {
        channel: toDirectChannel(peerId, peerId === senderUin ? nickname : raw.peerName),
        ...(senderUin === "" ? {} : { user: toUser(senderUin, nickname) }),
    };
}

/** RawMessage → Satori Message（资源提升：message 不嵌套 user/member/channel）。 */
export async function toSatoriMessage(
    raw: RawMessage,
    deps: SatoriTranslateDeps,
): Promise<Message> {
    const content = await renderMessageContent(raw, deps);
    const isGroup = raw.chatType === ChatType.GROUP;
    const peerUin = String(raw.peerUin ?? "");
    const senderUin = String(raw.senderUin ?? "");
    const nickname = raw.sendNickName ?? "";
    const memberName = raw.sendMemberName ?? "";

    const message: Message = { id: raw.msgId };
    if (content !== "") {
        message.content = content;
    }
    if (isGroup) {
        message.guild = toGuild(peerUin, raw.peerName);
        message.channel = toGroupChannel(peerUin, raw.peerName);
        message.user = toUser(senderUin, nickname);
        message.member = { user: message.user };
        if (memberName !== "" && memberName !== nickname) {
            message.member.nick = memberName;
        }
    } else {
        Object.assign(message, directMessageResources(raw, deps.selfUin));
    }
    // Satori 规范 created_at 为毫秒级时间戳；msgTime 单位随平台不一致，
    // 先归一成 Unix 秒再换算毫秒（Windows 毫秒 / Linux 秒）
    const created = toUnixSeconds(raw.msgTime) * MS_TO_SEC;
    if (created > 0) {
        message.created_at = created;
    }
    return message;
}

/** 按频道 id 构造频道（isGroup 由调用方从事件/缓存得知）。 */
export function toChannelById(channelId: string, isGroup: boolean, name?: string): Channel {
    if (isGroup) {
        return toGroupChannel(channelId, name);
    }
    return toDirectChannel(channelId, name);
}
