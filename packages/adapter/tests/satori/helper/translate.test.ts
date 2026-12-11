/**
 * satori/helper/translate.test.ts：Satori 收方向消息翻译媒体路径安全单测。
 *
 * 锁定不可导出的本地物理路径不会透传到外发 content，同时保留有效远程 URL 与 internal 引用。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatType, ElementType, type MsgApi, type RawMessage } from "@napuketto/kernel";
import { describe, expect, it, vi } from "vitest";
import { createSatoriActionRegistry } from "../../../src/satori/action/index.js";
import { SatoriApi, type SatoriApiOptions } from "../../../src/satori/api/satori-api.js";
import { toSatoriMessage } from "../../../src/satori/helper/translate.js";
import type { Message } from "../../../src/satori/types/index.js";
import { stub } from "../../internal/stub.js";
import { stubSatoriApi } from "../test-support.js";

const SELF_UIN = "10001";

function isMessage(value: unknown): value is Message {
    return typeof value === "object" && value !== null && "id" in value;
}

function makeMsg(elements: RawMessage["elements"]): RawMessage {
    return {
        msgId: "7612345678901234567",
        msgSeq: "42",
        msgTime: "1760000000",
        msgType: 2,
        chatType: ChatType.GROUP,
        peerUid: "900010001",
        peerUin: "900010001",
        peerName: "测试群",
        senderUid: "u_sender",
        senderUin: "20001",
        sendNickName: "测试成员",
        elements,
    };
}

describe("toSatoriMessage 本地媒体与文件物理路径降级", () => {
    it.each([
        { label: "Windows 盘符路径", path: "C:\\Users\\alice\\Documents\\secret.pdf" },
        { label: "Windows 正斜杠路径", path: "D:/QQ/Nt_123/secret.pdf" },
        { label: "POSIX 绝对路径", path: "/home/alice/.config/QQ/secret.pdf" },
        { label: "UNC 路径", path: "\\\\fileserver\\private\\secret.pdf" },
        { label: "Windows 设备命名空间路径", path: "\\\\?\\C:\\Users\\alice\\secret.pdf" },
        { label: "Windows file:// URI", path: "file:///C:/Users/alice/secret.pdf" },
        { label: "POSIX file:// URI", path: "file:///home/alice/secret.pdf" },
        { label: "相对本地路径", path: "Nt_123/FileRecv/secret.pdf" },
    ])(
        "不可导出的 $label 不泄露到 file/audio/video 元素（有/无 publishLocalAsset）",
        async ({ path }) => {
            const raw = makeMsg([
                {
                    elementType: ElementType.FILE,
                    fileElement: { filePath: path, fileName: "secret.pdf" },
                },
                { elementType: ElementType.PTT, pttElement: { filePath: path } },
                { elementType: ElementType.VIDEO, videoElement: { filePath: path } },
            ]);

            const withPublisher = await toSatoriMessage(raw, {
                selfUin: SELF_UIN,
                publishLocalAsset: async () => undefined,
            });
            expect(withPublisher.content).toBe('<file title="secret.pdf"/><audio/><video/>');
            expect(withPublisher.content).not.toContain(path);

            const withoutPublisher = await toSatoriMessage(raw, {
                selfUin: SELF_UIN,
            });
            expect(withoutPublisher.content).toBe('<file title="secret.pdf"/><audio/><video/>');
            expect(withoutPublisher.content).not.toContain(path);
        },
    );

    it("不可导出的真实本地图片（位于 mediaBaseDir 之外）使用占位，不泄露物理路径", async () => {
        const base = mkdtempSync(join(tmpdir(), "napuketto-satori-translate-"));
        const mediaDir = join(base, "qq-media");
        const cacheDir = join(base, "cache");
        const outsideDir = join(base, "outside");
        try {
            mkdirSync(mediaDir, { recursive: true });
            const outsidePic = join(base, "secret-outside.png");
            writeFileSync(outsidePic, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

            const baseStub = stubSatoriApi();
            const raw = makeMsg([
                {
                    elementType: ElementType.PIC,
                    picElement: { sourcePath: outsidePic },
                },
                {
                    elementType: ElementType.FILE,
                    fileElement: { filePath: join(outsideDir, "doc.txt"), fileName: "doc.txt" },
                },
            ]);
            const api = new SatoriApi(
                stub<SatoriApiOptions>({
                    msgApi: stub<MsgApi>({
                        ...baseStub.msgApi,
                        fetchMsgsByMsgId: async () => [raw],
                    }),
                    groupApi: baseStub.groupApi,
                    groupNotifyApi: baseStub.groupNotifyApi,
                    friendApi: baseStub.friendApi,
                    profileApi: baseStub.profileApi,
                    self: { uin: SELF_UIN, nickname: "机器人" },
                    cacheDir,
                    mediaBaseDir: mediaDir,
                }),
            );
            api.setChannelType("900010001", true);
            const getMsg = createSatoriActionRegistry({ api }).get("message.get");
            if (getMsg === undefined) throw new Error("缺少 message.get");

            const result: unknown = await getMsg.run({
                channel_id: "900010001",
                message_id: raw.msgId,
            });
            if (!isMessage(result)) throw new Error("预期返回 Satori Message");
            expect(result).toMatchObject({
                id: raw.msgId,
                content: '[图片不可用]<file title="doc.txt"/>',
            });
            expect(result.content).not.toContain(outsidePic);
            expect(result.content).not.toContain(outsideDir);
        } finally {
            rmSync(base, { recursive: true, force: true });
        }
    });

    it("位于 mediaBaseDir 内的本地图片、语音、视频、文件均导出为 internal:qq 引用", async () => {
        const base = mkdtempSync(join(tmpdir(), "napuketto-satori-export-"));
        const mediaDir = join(base, "qq-media");
        const cacheDir = join(base, "cache");
        try {
            mkdirSync(mediaDir, { recursive: true });
            const picPath = join(mediaDir, "pic.png");
            const pttPath = join(mediaDir, "voice.silk");
            const videoPath = join(mediaDir, "clip.mp4");
            const filePath = join(mediaDir, "report.pdf");
            writeFileSync(picPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
            writeFileSync(pttPath, Buffer.from("#!SILK_V3"));
            writeFileSync(videoPath, Buffer.from("mp4data"));
            writeFileSync(filePath, Buffer.from("%PDF-1.4"));

            const baseStub = stubSatoriApi();
            const raw = makeMsg([
                {
                    elementType: ElementType.PIC,
                    picElement: { sourcePath: picPath, picUrl: "https://example.invalid/a.png" },
                },
                { elementType: ElementType.PTT, pttElement: { filePath: pttPath } },
                { elementType: ElementType.VIDEO, videoElement: { filePath: videoPath } },
                {
                    elementType: ElementType.FILE,
                    fileElement: { filePath, fileName: "report.pdf" },
                },
            ]);
            const api = new SatoriApi(
                stub<SatoriApiOptions>({
                    msgApi: stub<MsgApi>({
                        ...baseStub.msgApi,
                        fetchMsgsByMsgId: async () => [raw],
                    }),
                    groupApi: baseStub.groupApi,
                    groupNotifyApi: baseStub.groupNotifyApi,
                    friendApi: baseStub.friendApi,
                    profileApi: baseStub.profileApi,
                    self: { uin: SELF_UIN, nickname: "机器人" },
                    cacheDir,
                    mediaBaseDir: mediaDir,
                }),
            );
            api.setChannelType("900010001", true);
            const getMsg = createSatoriActionRegistry({ api }).get("message.get");
            if (getMsg === undefined) throw new Error("缺少 message.get");

            const result: unknown = await getMsg.run({
                channel_id: "900010001",
                message_id: raw.msgId,
            });
            if (!isMessage(result)) throw new Error("预期返回 Satori Message");

            const expectedPrefix = `internal:qq/${SELF_UIN}/_tmp/`;
            expect(result.content).toMatch(
                new RegExp(
                    `^<img src="${expectedPrefix}[^"]+"/>` +
                        `<audio src="${expectedPrefix}[^"]+"/>` +
                        `<video src="${expectedPrefix}[^"]+"/>` +
                        `<file src="${expectedPrefix}[^"]+" title="report\\.pdf"/>$`,
                ),
            );
            expect(result.content).not.toContain(mediaDir);
        } finally {
            rmSync(base, { recursive: true, force: true });
        }
    });

    it("远程 http(s):// URL 与已有 internal: 引用原样保留，不调用 publishLocalAsset", async () => {
        const publishLocalAsset = vi.fn(async (_path: string) => undefined);
        const raw = makeMsg([
            {
                elementType: ElementType.PIC,
                picElement: { picUrl: "https://cdn.example.com/a.png?size=100&fmt=webp" },
            },
            {
                elementType: ElementType.PIC,
                picElement: { originImageUrl: "/download?fileid=fixture" },
            },
            {
                elementType: ElementType.VIDEO,
                videoElement: { videoUrl: "http://cdn.example.com/v.mp4" },
            },
            {
                elementType: ElementType.FILE,
                fileElement: {
                    filePath: `internal:qq/${SELF_UIN}/_tmp/entry-1-00000000-0000-0000-0000-000000000000/a.bin`,
                    fileName: "a.bin",
                },
            },
        ]);

        const msg = await toSatoriMessage(raw, {
            selfUin: SELF_UIN,
            publishLocalAsset,
        });
        expect(publishLocalAsset).not.toHaveBeenCalled();
        expect(msg.content).toBe(
            `<img src="https://cdn.example.com/a.png?size=100&amp;fmt=webp"/>[图片不可用]` +
                `<video src="http://cdn.example.com/v.mp4"/>` +
                `<file src="internal:qq/${SELF_UIN}/_tmp/entry-1-00000000-0000-0000-0000-000000000000/a.bin" title="a.bin"/>`,
        );
    });

    it("publishLocalAsset 抛错或返回非法本地路径时降级省略 src，不泄露路径", async () => {
        const throwing = await toSatoriMessage(
            makeMsg([
                { elementType: ElementType.PTT, pttElement: { filePath: "/home/alice/a.amr" } },
            ]),
            {
                selfUin: SELF_UIN,
                publishLocalAsset: async () => {
                    throw new Error("boom");
                },
            },
        );
        expect(throwing.content).toBe("<audio/>");

        const unsafeReturn = await toSatoriMessage(
            makeMsg([
                {
                    elementType: ElementType.FILE,
                    fileElement: { filePath: "/home/alice/a.txt", fileName: "a.txt" },
                },
            ]),
            {
                selfUin: SELF_UIN,
                publishLocalAsset: async () => "C:\\leaked\\path.txt",
            },
        );
        expect(unsafeReturn.content).toBe('<file title="a.txt"/>');
    });
});
