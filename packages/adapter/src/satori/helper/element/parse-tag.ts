/**
 * Satori 标签读取（元素名 / 属性解析，从 element.ts 拆分，FTA 优化）
 *
 * - decodeEntity/decodeEntities：文本和属性值的命名/十进制/十六进制实体解码
 * - readTagName：读取元素名（小写字母/数字/连字符，以字母开头）
 * - readTagAttrs / readAttr / skipSpaces：标签属性区解析（无值属性 / 引号值 / 无引号值）
 * - readTag：完整标签（名 + 属性 + 自闭合指示）
 */
import { kernelError } from "@napuketto/kernel";

/** 命名实体（规范规定的四个 + apos 宽容）。 */
const NAMED_ENTITIES = new Map([
    ["quot", '"'],
    ["amp", "&"],
    ["lt", "<"],
    ["gt", ">"],
    ["apos", "'"],
]);

const HEX_ENTITY_RE = /^#x[0-9a-f]+$/i;
const DECIMAL_ENTITY_RE = /^#[0-9]+$/;

/** 解码单个实体（命名/十进制/十六进制）。 */
function decodeEntity(body: string): string {
    const named = NAMED_ENTITIES.get(body);
    if (named !== undefined) {
        return named;
    }
    const code = HEX_ENTITY_RE.test(body)
        ? Number.parseInt(body.slice(2), 16)
        : DECIMAL_ENTITY_RE.test(body)
          ? Number.parseInt(body.slice(1), 10)
          : NaN;
    return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : `&${body};`;
}

/** 解码字符串中的全部实体。 */
const ENTITY_RE = /&([^;&\s]{1,32});/g;

/** 解码字符串中的全部实体。 */
export function decodeEntities(input: string): string {
    return input.replace(ENTITY_RE, (_full, body: string) => decodeEntity(body));
}

/** 元素名：小写字母/数字/连字符，以字母开头（规范）。 */
const NAME_RE = /[a-z][a-z0-9-]*/iy;

interface TagName {
    name: string;
    end: number;
}

/** 读取元素名（pos 起）；未匹配返回空名。 */
export function readTagName(source: string, pos: number): TagName {
    NAME_RE.lastIndex = pos;
    const m = NAME_RE.exec(source);
    if (m === null) {
        return { name: "", end: pos };
    }
    return { name: m[0], end: pos + m[0].length };
}

/** 空白字符。 */
const SPACE_RE = /\s/;

/** 跳过空白；返回下一个非空白位置。 */
function skipSpaces(source: string, start: number): number {
    let i = start;
    while (i < source.length && SPACE_RE.test(source.charAt(i))) {
        i += 1;
    }
    return i;
}

/** 属性名（字母数字 / 冒号（命名空间）/ 连字符 / 下划线）。 */
const ATTR_NAME_RE = /[a-zA-Z0-9:_-]+/y;
/** 无引号属性值的结束字符（空白 / >）。 */
const ATTR_VALUE_END_RE = /[\s>]/;

/** 读取单个属性（名 / = / 值 / 无值属性），更新 attrs，返回下一个位置。 */
function readAttr(source: string, start: number, attrs: Record<string, string>): number {
    // 属性名（字母数字 / 冒号（命名空间）/ 连字符 / 下划线）
    ATTR_NAME_RE.lastIndex = start;
    const keyMatch = ATTR_NAME_RE.exec(source);
    if (keyMatch === null) {
        return start;
    }
    const key = keyMatch[0];
    let i = skipSpaces(source, start + key.length);
    if (source.charAt(i) !== "=") {
        // 无值属性
        attrs[key] = "";
        return i;
    }
    i = skipSpaces(source, i + 1);
    const quote = source.charAt(i);
    if (quote === '"' || quote === "'") {
        i += 1;
        const valueStart = i;
        while (i < source.length && source.charAt(i) !== quote) {
            i += 1;
        }
        attrs[key] = decodeEntities(source.slice(valueStart, i));
        if (i < source.length) {
            i += 1; // 跳过结束引号
        }
    } else {
        // 无引号值（到空白或 > 为止）
        const valueStart = i;
        while (i < source.length && !ATTR_VALUE_END_RE.test(source.charAt(i))) {
            i += 1;
        }
        attrs[key] = decodeEntities(source.slice(valueStart, i));
    }
    return i;
}

const MAX_TAG_ATTRS = 128;

interface TagAttrs {
    attrs: Record<string, string>;
    attrCount: number;
    selfClosing: boolean;
    end: number;
}

/** 读取标签属性区（到 > 或 /> 为止），返回属性表与闭合指示、结束位置。 */
function readTagAttrs(source: string, start: number, maxAttrs: number): TagAttrs {
    const attrs: Record<string, string> = Object.create(null);
    let attrCount = 0;
    let i = start;
    let selfClosing = false;
    while (i < source.length) {
        const ch = source.charAt(i);
        if (ch === ">") {
            i += 1;
            break;
        }
        if (ch === "/") {
            if (source.charAt(i + 1) === ">") {
                selfClosing = true;
                i += 2;
                break;
            }
            i += 1;
            continue;
        }
        if (SPACE_RE.test(ch)) {
            i += 1;
            continue;
        }
        const next = readAttr(source, i, attrs);
        if (next === i) {
            i += 1;
            continue;
        }
        attrCount += 1;
        if (attrCount > maxAttrs) {
            throw kernelError("Satori 消息属性数超过限制", "INVALID_PARAM");
        }
        i = next;
    }
    return { attrs, attrCount, selfClosing, end: i };
}

interface ParsedTag extends TagAttrs {
    name: string;
}

/** 读取完整标签（元素名 + 属性 + 闭合指示），返回属性表与结束位置。 */
export function readTag(source: string, pos: number, remainingAttrs = MAX_TAG_ATTRS): ParsedTag {
    const { name, end } = readTagName(source, pos);
    if (name === "") {
        return { name: "", attrs: {}, attrCount: 0, selfClosing: false, end: pos };
    }
    return { name, ...readTagAttrs(source, end, Math.min(MAX_TAG_ATTRS, remainingAttrs)) };
}
