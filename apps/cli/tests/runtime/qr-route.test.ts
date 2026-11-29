import { expect, it } from "vitest";
import { QR_LINE_PREFIX, renderQrAnsi } from "../../src/runtime/console/qr.js";
import { routeBootLine } from "../../src/runtime/process/boot.js";

it("受管 boot 原样透传二维码，独立日志模式保留 ANSI 渲染", () => {
    const url = "https://example.invalid/synthetic-qr";
    const marker = `${QR_LINE_PREFIX}{"qrcodeUrl":"${url}","pngBase64":"AA=="}`;
    const qr: string[] = [];
    const logs: string[] = [];
    const output = {
        interactive: false,
        qr: (line: string) => qr.push(line),
        log: (line: string) => logs.push(line),
    };
    routeBootLine(marker, true, output);
    routeBootLine(marker, false, output);
    routeBootLine(`${QR_LINE_PREFIX}invalid`, false, output);
    routeBootLine("ready", true, output);
    expect(qr).toEqual([marker, renderQrAnsi(url)]);
    expect(logs).toEqual(["ready"]);
});
