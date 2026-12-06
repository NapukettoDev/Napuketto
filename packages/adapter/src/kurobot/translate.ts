/**
 * 消息映射纯函数（QQ↔MC 映射；翻译层无副作用）。
 *
 * QQ → MC：canonical elements 富文本降级为单行文本（无法表达的类型静默跳过）。
 * MC → QQ：渲染模板占位符替换 + 1500 字符截断。
 */
import { type CanonicalElement, type RawMessage, toCanonicalElements } from "@napuketto/kernel";
import type { WsCommandResultBody } from "./schema.js";

/** 发往 QQ 文本的总长上限（超出截断追加 …(截断)）。 */
export const MAX_GROUP_TEXT_LENGTH = 1500;

/** 截断追加的省略标记。 */
const TRUNCATE_SUFFIX = "…(截断)";

/** 超长截断（按 UTF-16 码元计，超限部分丢弃）。 */
export function truncateForGroup(text: string): string {
    if (text.length <= MAX_GROUP_TEXT_LENGTH) {
        return text;
    }
    return `${text.slice(0, MAX_GROUP_TEXT_LENGTH)}${TRUNCATE_SUFFIX}`;
}

/** QQ 群消息发送者显示名：sendMemberName ?? sendNickName（双空兜底 senderUin，schema min(1)）。 */
export function resolveSenderName(msg: RawMessage): string {
    const member = msg.sendMemberName;
    if (typeof member === "string" && member !== "") {
        return member;
    }
    const nick = msg.sendNickName;
    if (typeof nick === "string" && nick !== "") {
        return nick;
    }
    return String(msg.senderUin);
}

/** at 元素 → 文本占位（@全体成员 / @{display ?? uid}）。 */
function atToText(el: { target: string; display?: string }): string {
    if (el.target === "all") {
        return "@全体成员";
    }
    return `@${el.display ?? el.target}`;
}

/** canonical 元素序列 → 降级文本（text 原文、@、图片/表情/回复占位；空白返回 null = 不发）。 */
export function degradeElements(elements: CanonicalElement[]): string | null {
    const parts: string[] = [];
    for (const el of elements) {
        switch (el.type) {
            case "text":
                parts.push(el.text);
                break;
            case "at":
                parts.push(atToText(el));
                break;
            case "image":
                parts.push("[图片]");
                break;
            case "face":
                parts.push("[表情]");
                break;
            case "reply":
                parts.push("[回复]");
                break;
            default:
                // voice/video/file/forward/json/xml/unknown：无法表达，静默跳过
                break;
        }
    }
    const text = parts.join("").trim();
    return text === "" ? null : text;
}

/** RawMessage → 降级文本（便捷封装；null = 空消息不发）。 */
export function degradeMessage(msg: RawMessage): string | null {
    return degradeElements(toCanonicalElements(msg));
}

/** 渲染模板变量（各事件按需提供对应字段）。 */
export interface TemplateVars {
    player?: string | undefined;
    content?: string | undefined;
    message?: string | undefined;
    title?: string | undefined;
    reason?: string | undefined;
    operator?: string | undefined;
    source?: string | undefined;
    level?: string | undefined;
    fromServer?: string | undefined;
    toServer?: string | undefined;
    serverId?: string | undefined;
    serverName?: string | undefined;
}

const PLACEHOLDER_PATTERN =
    /\{(player|content|message|title|reason|operator|source|level|fromServer|toServer|serverId|serverName)\}/g;

/** 渲染模板：替换已知占位符（未知占位符原样保留）。 */
export function renderTemplate(template: string, vars: TemplateVars): string {
    return template.replace(PLACEHOLDER_PATTERN, (_, key: keyof TemplateVars) => vars[key] ?? "");
}

/** death 事件 → 群文本（message 空串时以「死亡了」代入：Bukkit deathMessage null 兜底）。 */
export function renderDeathText(
    template: string,
    player: string,
    message: string,
    extra?: Pick<TemplateVars, "serverId" | "serverName">,
): string {
    return renderTemplate(template, {
        player,
        message: message === "" ? "死亡了" : message,
        ...extra,
    });
}

/** kick / ban 事件 → 群文本（reason 空串时以「无原因」代入）。 */
export function renderPunishmentText(
    template: string,
    player: string,
    reason: string,
    extra?: Pick<TemplateVars, "operator" | "serverId" | "serverName">,
): string {
    return renderTemplate(template, {
        player,
        reason: reason === "" ? "无原因" : reason,
        ...extra,
    });
}

/** command_result body → 群文本（ok 合并 output；error → 命令失败：{error}）。 */
export function renderCommandResult(body: WsCommandResultBody): string {
    if (!body.ok) {
        return `命令失败：${body.error}`;
    }
    const output = body.output ?? [];
    if (output.length === 0) {
        return "（命令执行成功，无输出）";
    }
    return output.join("\n");
}
