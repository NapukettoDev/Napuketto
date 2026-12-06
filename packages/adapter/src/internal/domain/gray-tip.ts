/**
 * 系统提示（grayTip）的操作者和成员 uid 在协议边界批量转换为 uin。
 * Linux 会把缺失的变体置为 `null`，元素和子元素都按空值判定是否存在。
 */
import {
    ChatType,
    type GrayTipElement,
    hasStringProp,
    isRecord,
    type RawMessage,
} from "@napuketto/kernel";
import { z } from "zod";

/** `jsonGrayTipElement`（`busiId="1061"`）解析出的戳一戳语义。 */
export interface JsonGrayTipNudge {
    actorUid: string;
    targetUid: string;
    action: string;
    suffix: string;
    actionImgUrl: string;
}

const jsonGrayTipPayloadSchema = z.object({
    items: z.array(z.unknown()),
});

function parseJsonGrayTipItems(jsonStr: string): unknown[] | undefined {
    let raw: unknown;
    try {
        raw = JSON.parse(jsonStr);
    } catch {
        return undefined;
    }
    const parsed = jsonGrayTipPayloadSchema.safeParse(raw);
    return parsed.success ? parsed.data.items : undefined;
}

/**
 * 解析 `busiId="1061"` 的 JSON 灰色提示戳一戳载荷。
 *
 * 按 `items` 顺序提取前两个有效 `qq.uid`（仅 1 个时视为自戳，目标回填发起者）、
 * 首个非空 `img.src`，以及夹在 `qq` 之间/之后的 `nor.txt` 作为动作与后缀。
 */
export function parseJsonGrayTipNudge(grayTip: GrayTipElement): JsonGrayTipNudge | undefined {
    const jsonTip = grayTip.jsonGrayTipElement;
    if (jsonTip?.busiId !== "1061" || typeof jsonTip.jsonStr !== "string") {
        return undefined;
    }
    const items = parseJsonGrayTipItems(jsonTip.jsonStr);
    if (items === undefined) {
        return undefined;
    }
    let actorUid = "";
    let targetUid = "";
    let qqCount = 0;
    let action = "";
    let suffix = "";
    let actionImgUrl = "";
    for (const item of items) {
        if (!isRecord(item) || !hasStringProp(item, "type")) {
            continue;
        }
        if (item["type"] === "qq" && hasStringProp(item, "uid") && item["uid"] !== "") {
            qqCount += 1;
            if (qqCount === 1) {
                actorUid = item["uid"];
            } else if (qqCount === 2) {
                targetUid = item["uid"];
            }
        } else if (
            item["type"] === "img" &&
            actionImgUrl === "" &&
            hasStringProp(item, "src") &&
            item["src"] !== ""
        ) {
            actionImgUrl = item["src"];
        } else if (item["type"] === "nor" && hasStringProp(item, "txt")) {
            if (qqCount === 1) {
                action += item["txt"];
            } else if (qqCount >= 2) {
                suffix += item["txt"];
            }
        }
    }
    if (qqCount === 0) {
        return undefined;
    }
    if (qqCount === 1) {
        targetUid = actorUid;
    }
    return {
        actorUid,
        targetUid,
        action,
        suffix,
        actionImgUrl,
    };
}

export function hasGrayTip(msg: RawMessage): boolean {
    return msg.elements.some((el) => el.grayTipElement != null);
}

function collectUids(uids: Set<string>, ...candidates: Array<string | null | undefined>): void {
    for (const uid of candidates) {
        if (uid != null && uid !== "") {
            uids.add(uid);
        }
    }
}

export function collectGrayTipUids(msg: RawMessage): string[] {
    const uids = new Set<string>();
    for (const el of msg.elements) {
        const g = el.grayTipElement;
        if (g == null) {
            continue;
        }
        collectUids(uids, g.revokeElement?.operatorUid, g.aioOpGrayTipElement?.peerUid);
        if (g.revokeElement != null) {
            collectUids(uids, msg.senderUid);
            if (msg.chatType !== ChatType.GROUP) {
                collectUids(uids, msg.peerUid);
            }
        }
        const nudge = parseJsonGrayTipNudge(g);
        if (nudge !== undefined) {
            collectUids(uids, nudge.actorUid, nudge.targetUid);
        }
        const grp = g.groupElement;
        if (grp == null) {
            continue;
        }
        collectUids(
            uids,
            grp.memberUid,
            grp.adminUid,
            grp.shutUp?.admin?.uid,
            grp.shutUp?.member?.uid,
        );
    }
    return [...uids];
}

/** 通知翻译未命中时定位原始元素供日志使用。撤回由独立事件处理。 */
export function firstUntranslatedGrayTip(msg: RawMessage): GrayTipElement | undefined {
    for (const el of msg.elements) {
        const g = el.grayTipElement;
        if (g != null && g.revokeElement == null) {
            return g;
        }
    }
    return undefined;
}

export function findRevokeElement(
    msg: RawMessage,
): NonNullable<GrayTipElement["revokeElement"]> | undefined {
    return (
        msg.elements.find((el) => el.grayTipElement?.revokeElement != null)?.grayTipElement
            ?.revokeElement ?? undefined
    );
}
