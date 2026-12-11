/**
 * message-element.ts toCanonicalElements 基线测试（接收方向，fallow 真实覆盖率
 * 暴露 0% 覆盖的对称缺口）
 *
 * 锁定 NT 元素 → canonical 的接收映射规则：
 *  - TEXT：at all/单/我 → at；普通 → text
 *  - PIC/PTT/VIDEO/FILE：path 兜底（url 可选）
 *  - FACE/REPLY：id 转字符串
 *  - ARK：bytesData JSON 字符串原样透传 → json；缺失/空 → unknown
 *  - 未知 elementType → unknown（宽容不抛）
 *  - 子元素缺失 → 默认空值 canonical
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ChatType, type RawElement, type RawMessage } from "@napuketto/kernel";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toCanonicalElements } from "../../src/native/message-codec.js";
import { ElementType } from "../../src/types/services/msg-service.js";

/** 构造 RawMessage（elements 可覆盖）。 */
function makeMsg(elements: RawElement[]): RawMessage {
    return {
        msgId: "m1",
        msgSeq: "1",
        msgTime: "0",
        msgType: 0,
        chatType: ChatType.GROUP,
        peerUid: "g1",
        peerUin: "10001",
        senderUid: "u1",
        senderUin: "1",
        peerName: "群",
        sendNickName: "",
        elements,
    };
}

// pic 本地路径存在性防御（2026-11-14）：「存在 → 直通」用例用真实临时文件承载。
let picTmpDir: string;
let realPicPath: string;
beforeAll(() => {
    picTmpDir = mkdtempSync(join(tmpdir(), "napuketto-pic-recv-"));
    realPicPath = join(picTmpDir, "real.png");
    writeFileSync(realPicPath, "png");
});
afterAll(() => {
    rmSync(picTmpDir, { recursive: true, force: true });
});

describe("toCanonicalElements", () => {
    it("TEXT 普通 → canonical text", () => {
        expect(
            toCanonicalElements(
                makeMsg([{ elementType: ElementType.TEXT, textElement: { content: "hi" } }]),
            ),
        ).toEqual([{ type: "text", text: "hi" }]);
    });

    it("TEXT at all → canonical at all", () => {
        expect(
            toCanonicalElements(
                makeMsg([
                    {
                        elementType: ElementType.TEXT,
                        textElement: { content: "@全体成员", atType: 1 },
                    },
                ]),
            ),
        ).toEqual([{ type: "at", target: "all" }]);
    });

    it("TEXT at 单人（content 带 @ 前缀）→ at + display 剥 @", () => {
        expect(
            toCanonicalElements(
                makeMsg([
                    {
                        elementType: ElementType.TEXT,
                        textElement: { content: "@小明", atType: 2, atUid: "u1" },
                    },
                ]),
            ),
        ).toEqual([{ type: "at", target: "u1", display: "小明" }]);
    });

    it("TEXT at 单人无 atUid → 原始文本", () => {
        expect(
            toCanonicalElements(
                makeMsg([
                    { elementType: ElementType.TEXT, textElement: { content: "@x", atType: 2 } },
                ]),
            ),
        ).toEqual([{ type: "text", text: "@x" }]);
    });

    it("TEXT at 我（atType=4）→ at + display", () => {
        expect(
            toCanonicalElements(
                makeMsg([
                    {
                        elementType: ElementType.TEXT,
                        textElement: { content: "@我", atType: 4, atUid: "self" },
                    },
                ]),
            ),
        ).toEqual([{ type: "at", target: "self", display: "我" }]);
    });

    it("TEXT 子元素缺失 → canonical text 空", () => {
        expect(toCanonicalElements(makeMsg([{ elementType: ElementType.TEXT }]))).toEqual([
            { type: "text", text: "" },
        ]);
    });

    it("PIC：本地路径存在 → path 直通 + url；无 url → 仅 path", () => {
        expect(
            toCanonicalElements(
                makeMsg([
                    {
                        elementType: ElementType.PIC,
                        picElement: { picPath: realPicPath, picUrl: "https://x/p.png" },
                    },
                ]),
            ),
        ).toEqual([{ type: "image", path: realPicPath, url: "https://x/p.png" }]);
        expect(
            toCanonicalElements(
                makeMsg([{ elementType: ElementType.PIC, picElement: { picPath: realPicPath } }]),
            ),
        ).toEqual([{ type: "image", path: realPicPath }]);
    });

    it("PIC 路径不存在 → 不暴露（有 url 回退 url，无 url 置空）", () => {
        expect(
            toCanonicalElements(
                makeMsg([
                    {
                        elementType: ElementType.PIC,
                        picElement: { picPath: "/nonexistent/p.png", picUrl: "https://x/p.png" },
                    },
                ]),
            ),
        ).toEqual([{ type: "image", path: "https://x/p.png", url: "https://x/p.png" }]);
        expect(
            toCanonicalElements(
                makeMsg([
                    { elementType: ElementType.PIC, picElement: { picPath: "/nonexistent/p.png" } },
                ]),
            ),
        ).toEqual([{ type: "image", path: "" }]);
    });

    it("PIC 无 path 无 url → path 空", () => {
        expect(toCanonicalElements(makeMsg([{ elementType: ElementType.PIC }]))).toEqual([
            { type: "image", path: "" },
        ]);
    });

    it("PIC 目录和相对下载地址不作为可用来源，保留后续文本", () => {
        expect(
            toCanonicalElements(
                makeMsg([
                    {
                        elementType: ElementType.PIC,
                        picElement: {
                            sourcePath: picTmpDir,
                            originImageUrl: "/download?appid=1407&fileid=fixture",
                            fileUuid: "fixture",
                        },
                    },
                    { elementType: ElementType.TEXT, textElement: { content: "after" } },
                ]),
            ),
        ).toEqual([
            { type: "image", path: "" },
            { type: "text", text: "after" },
        ]);
    });

    it("PIC 原生完整 originImageUrl 保留查询字符串", () => {
        const url = "https://example.invalid/download?fileid=fixture&rkey=%2F%2B%3D";
        expect(
            toCanonicalElements(
                makeMsg([
                    {
                        elementType: ElementType.PIC,
                        picElement: { picUrl: "/download?fileid=fixture", originImageUrl: url },
                    },
                ]),
            ),
        ).toEqual([{ type: "image", path: url, url }]);
    });

    it("PIC Linux 形态：无 picPath/picUrl，原图走 sourcePath（originImageUrl 相对路径不冒充 url）", () => {
        const picElement = {
            fileName: "A.png",
            sourcePath: realPicPath,
            originImageUrl: "/download?appid=1407&fileid=xx&spec=0",
            md5HexStr: "a",
        };
        expect(
            toCanonicalElements(makeMsg([{ elementType: ElementType.PIC, picElement }])),
        ).toEqual([{ type: "image", path: realPicPath }]);
        // 空串字段同样视为缺失（Linux 原生对象给 "" 而非省略）；缺失路径不暴露
        expect(
            toCanonicalElements(
                makeMsg([
                    {
                        elementType: ElementType.PIC,
                        picElement: { picPath: "", picUrl: "", sourcePath: "/s.png" },
                    },
                ]),
            ),
        ).toEqual([{ type: "image", path: "" }]);
    });

    it("FACE → id 转字符串；子元素缺失 → '0'", () => {
        expect(
            toCanonicalElements(
                makeMsg([{ elementType: ElementType.FACE, faceElement: { faceIndex: 127 } }]),
            ),
        ).toEqual([{ type: "face", id: "127" }]);
        expect(toCanonicalElements(makeMsg([{ elementType: ElementType.FACE }]))).toEqual([
            { type: "face", id: "0" },
        ]);
    });

    it("PTT → voice；子元素缺失 → path 空", () => {
        expect(
            toCanonicalElements(
                makeMsg([{ elementType: ElementType.PTT, pttElement: { filePath: "/v.silk" } }]),
            ),
        ).toEqual([{ type: "voice", path: "/v.silk" }]);
        expect(toCanonicalElements(makeMsg([{ elementType: ElementType.PTT }]))).toEqual([
            { type: "voice", path: "" },
        ]);
    });

    it("VIDEO：有 url → path + url；无 → 仅 path", () => {
        expect(
            toCanonicalElements(
                makeMsg([
                    {
                        elementType: ElementType.VIDEO,
                        videoElement: { filePath: "/v.mp4", videoUrl: "https://x/v.mp4" },
                    },
                ]),
            ),
        ).toEqual([{ type: "video", path: "/v.mp4", url: "https://x/v.mp4" }]);
        expect(
            toCanonicalElements(
                makeMsg([{ elementType: ElementType.VIDEO, videoElement: { filePath: "/v.mp4" } }]),
            ),
        ).toEqual([{ type: "video", path: "/v.mp4" }]);
    });

    it("VIDEO thumbPath 三形态防御读取（Map / 序列化平面对象 / 字符串）", () => {
        // 进程内实测形态：Map<0, path>
        expect(
            toCanonicalElements(
                makeMsg([
                    {
                        elementType: ElementType.VIDEO,
                        videoElement: { filePath: "/v.mp4", thumbPath: new Map([[0, "/t.png"]]) },
                    },
                ]),
            ),
        ).toEqual([{ type: "video", path: "/v.mp4", thumbPath: "/t.png" }]);
        // IPC/JSON 序列化后形态（2026-10-24 线上报错回归：平面对象无 .get）
        expect(
            toCanonicalElements(
                makeMsg([
                    {
                        elementType: ElementType.VIDEO,
                        videoElement: { filePath: "/v.mp4", thumbPath: { "0": "/t.png" } },
                    },
                ]),
            ),
        ).toEqual([{ type: "video", path: "/v.mp4", thumbPath: "/t.png" }]);
        // 字符串路径兜底
        expect(
            toCanonicalElements(
                makeMsg([
                    {
                        elementType: ElementType.VIDEO,
                        videoElement: { filePath: "/v.mp4", thumbPath: "/t.png" },
                    },
                ]),
            ),
        ).toEqual([{ type: "video", path: "/v.mp4", thumbPath: "/t.png" }]);
    });

    it("VIDEO thumbPath 空值形态：空对象（stringify 丢内容）/ 空串 / 空值 key → 忽略", () => {
        expect(
            toCanonicalElements(
                makeMsg([
                    {
                        elementType: ElementType.VIDEO,
                        videoElement: { filePath: "/v.mp4", thumbPath: {} },
                    },
                ]),
            ),
        ).toEqual([{ type: "video", path: "/v.mp4" }]);
        expect(
            toCanonicalElements(
                makeMsg([
                    {
                        elementType: ElementType.VIDEO,
                        videoElement: { filePath: "/v.mp4", thumbPath: new Map([[0, ""]]) },
                    },
                ]),
            ),
        ).toEqual([{ type: "video", path: "/v.mp4" }]);
        expect(
            toCanonicalElements(
                makeMsg([
                    {
                        elementType: ElementType.VIDEO,
                        videoElement: { filePath: "/v.mp4", thumbPath: "" },
                    },
                ]),
            ),
        ).toEqual([{ type: "video", path: "/v.mp4" }]);
    });

    it("FILE：有 fileName → name；无 → 仅 path", () => {
        expect(
            toCanonicalElements(
                makeMsg([
                    {
                        elementType: ElementType.FILE,
                        fileElement: { filePath: "/f.bin", fileName: "文档" },
                    },
                ]),
            ),
        ).toEqual([{ type: "file", path: "/f.bin", name: "文档" }]);
        expect(
            toCanonicalElements(
                makeMsg([{ elementType: ElementType.FILE, fileElement: { filePath: "/f.bin" } }]),
            ),
        ).toEqual([{ type: "file", path: "/f.bin" }]);
    });

    it("REPLY → reply", () => {
        expect(
            toCanonicalElements(
                makeMsg([
                    {
                        elementType: ElementType.REPLY,
                        replyElement: {
                            replayMsgId: "m1",
                            senderUid: "u_reply",
                            senderUin: "90001",
                        },
                    },
                ]),
            ),
        ).toEqual([{ type: "reply", messageId: "m1", senderUid: "u_reply", senderUin: "90001" }]);
        expect(toCanonicalElements(makeMsg([{ elementType: ElementType.REPLY }]))).toEqual([
            { type: "reply", messageId: "" },
        ]);
    });

    it("REPLY：replayMsgId 为 0 时按 sourceMsgIdInRecords / records / replayMsgSeq 依次回退", () => {
        // 1. replayMsgId="0" + sourceMsgIdInRecords 优先
        expect(
            toCanonicalElements(
                makeMsg([
                    {
                        elementType: ElementType.REPLY,
                        replyElement: {
                            replayMsgId: "0",
                            sourceMsgIdInRecords: "74100001",
                            replayMsgSeq: "42",
                            senderUin: "10001",
                        },
                    },
                ]),
            ),
        ).toEqual([{ type: "reply", messageId: "74100001", msgSeq: "42", senderUin: "10001" }]);

        // 2. 无 sourceMsgIdInRecords → 按 replayMsgSeq 在 records 中精准匹配
        const withRecords = makeMsg([
            {
                elementType: ElementType.REPLY,
                replyElement: {
                    replayMsgId: "0",
                    replayMsgSeq: "88",
                },
            },
        ]);
        withRecords.records = [
            { ...makeMsg([]), msgId: "74100010", msgSeq: "87" },
            { ...makeMsg([]), msgId: "74100011", msgSeq: "88" },
        ];
        expect(toCanonicalElements(withRecords)).toEqual([
            { type: "reply", messageId: "74100011", msgSeq: "88" },
        ]);

        // 3. 无 replayMsgSeq 时单条 records 兜底，并补出 record 的 msgSeq
        const withSingleRecord = makeMsg([
            {
                elementType: ElementType.REPLY,
                replyElement: { replayMsgId: "0" },
            },
        ]);
        withSingleRecord.records = [{ ...makeMsg([]), msgId: "74100020", msgSeq: "90" }];
        expect(toCanonicalElements(withSingleRecord)).toEqual([
            { type: "reply", messageId: "74100020", msgSeq: "90" },
        ]);

        // 4. replayMsgSeq 与单条 record 的 msgSeq 明确冲突时不错配
        const mismatchRecord = makeMsg([
            {
                elementType: ElementType.REPLY,
                replyElement: { replayMsgId: "0", replayMsgSeq: "99" },
            },
        ]);
        mismatchRecord.records = [{ ...makeMsg([]), msgId: "74100021", msgSeq: "88" }];
        expect(toCanonicalElements(mismatchRecord)).toEqual([
            { type: "reply", messageId: "", msgSeq: "99" },
        ]);

        // 5. 彻底缺失有效 ID：绝不把占位 "0" 当作有效 messageId
        expect(
            toCanonicalElements(
                makeMsg([
                    {
                        elementType: ElementType.REPLY,
                        replyElement: {
                            replayMsgId: "0",
                            sourceMsgIdInRecords: "0",
                            replayMsgSeq: "0",
                            senderUin: "0",
                        },
                    },
                ]),
            ),
        ).toEqual([{ type: "reply", messageId: "" }]);
    });

    it("ARK bytesData → canonical json 原样透传（小程序卡片，2026-10-25）", () => {
        // B 站分享卡片实测形态：bytesData = 卡片 JSON 字符串
        const bytesData = JSON.stringify({
            app: "com.tencent.miniapp",
            prompt: "[小程序]猛男料理",
            meta: { detail_1: { title: "猛男料理" } },
        });
        expect(
            toCanonicalElements(
                makeMsg([{ elementType: ElementType.ARK, arkElement: { bytesData } }]),
            ),
        ).toEqual([{ type: "json", raw: bytesData }]);
    });

    it("ARK bytesData 缺失/为空 → unknown 兜底（保留 raw 供探测）", () => {
        expect(toCanonicalElements(makeMsg([{ elementType: ElementType.ARK }]))).toEqual([
            { type: "unknown", raw: { elementType: ElementType.ARK } },
        ]);
        expect(
            toCanonicalElements(
                makeMsg([{ elementType: ElementType.ARK, arkElement: { bytesData: "" } }]),
            ),
        ).toEqual([{ type: "unknown", raw: { elementType: 10, arkElement: { bytesData: "" } } }]);
    });

    it("未知 elementType → unknown（宽容不抛）", () => {
        expect(toCanonicalElements(makeMsg([{ elementType: 999 }]))).toEqual([
            { type: "unknown", raw: { elementType: 999 } },
        ]);
    });

    it("混合列表按序转换（at + text + 未知）", () => {
        const elements: RawElement[] = [
            {
                elementType: ElementType.TEXT,
                textElement: { content: "@A", atType: 2, atUid: "u1" },
            },
            { elementType: ElementType.TEXT, textElement: { content: "hi" } },
            { elementType: 999 },
        ];
        const out = toCanonicalElements(makeMsg(elements));
        expect(out[0]).toEqual({ type: "at", target: "u1", display: "A" });
        expect(out[1]).toEqual({ type: "text", text: "hi" });
        expect(out[2]).toMatchObject({ type: "unknown" });
    });
});
