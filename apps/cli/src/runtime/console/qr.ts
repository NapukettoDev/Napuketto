/**
 * 终端二维码渲染（uqr 编码 + half-block ANSI）：只取 uqr 的编码结果，它自带的两个终端渲染器
 * 都不合用——`renderANSI` 每模块占一个全角空格使宽度翻倍，登录 URL 动辄 40+ 模块，80 列终端
 * 折行即废码；`renderUnicodeCompact` 用默认前景色，极性随主题反色。故自绘白底黑模块。
 */

import { QR_LINE_PREFIX } from "@napuketto/loader";
import { encode } from "uqr";

export { QR_LINE_PREFIX };

/** 自建宿主标记行是内部 IPC，URL 为空或 JSON 损坏时忽略。 */
export function parseQrLine(line: string): string | undefined {
    try {
        const parsed: unknown = JSON.parse(line.slice(QR_LINE_PREFIX.length));
        if (typeof parsed === "object" && parsed !== null && "qrcodeUrl" in parsed) {
            const { qrcodeUrl } = parsed;
            if (typeof qrcodeUrl === "string" && qrcodeUrl !== "" && !/\p{Cc}/u.test(qrcodeUrl)) {
                return qrcodeUrl;
            }
        }
    } catch {
        // 损坏的标记不阻断后续日志与二维码。
    }
    return undefined;
}

export function renderQrLine(line: string): string | undefined {
    const url = parseQrLine(line);
    if (url === undefined) {
        return undefined;
    }
    try {
        return renderQrAnsi(url);
    } catch {
        // 编码失败时登录流程仍保留 PNG。
        return undefined;
    }
}

/**
 * 白底 + 黑前景：静区/亮模块走背景色，暗模块走前景色，两行模块压进一个 `▀▄█` 字符行。
 * 宽度恒等于模块数（含静区）且与终端主题无关。
 */
const STYLE = "\x1b[47m\x1b[30m";
const RESET = "\x1b[0m";

/** 纠错级别 M（15% 容错）与旧 qrcode 默认值一致；静区 1 模块同旧输出。 */
const ECC = "M" as const;
const BORDER = 1;

/** 单个字符格：上/下两个模块的明暗组合映射到 half-block 字符。 */
function cellChar(upper: boolean, lower: boolean): string {
    if (upper && lower) {
        return "█";
    }
    if (upper) {
        return "▀";
    }
    if (lower) {
        return "▄";
    }
    return " ";
}

/**
 * 渲染终端二维码（ANSI 着色，返回值不含结尾换行）。
 * 每个字符行承载矩阵的两行：`▀` 上半暗、`▄` 下半暗、`█` 全暗、空格全亮；
 * 矩阵高度为奇数时最后一行的下半按静区（亮）补齐。
 * @throws uqr 编码失败（如 URL 超出二维码容量）时抛出，由调用方决定吞掉与否
 */
export function renderQrAnsi(text: string): string {
    const { data } = encode(text, { ecc: ECC, border: BORDER });
    const cols = data[0]?.length ?? 0;
    const lines: string[] = [];
    for (let y = 0; y < data.length; y += 2) {
        const top = data[y] ?? [];
        const bottom = data[y + 1] ?? [];
        let line = "";
        for (let x = 0; x < cols; x++) {
            line += cellChar(top[x] ?? false, bottom[x] ?? false);
        }
        lines.push(STYLE + line + RESET);
    }
    return lines.join("\n");
}
