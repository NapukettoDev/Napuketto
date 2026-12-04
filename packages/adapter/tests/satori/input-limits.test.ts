import { readdir, stat, truncate, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { MsgApi } from "@napuketto/kernel";
import { expect, it, vi } from "vitest";
import { cleanupTempDir, makeTempDir } from "../../../media/tests/test-support.js";
import { MEDIA_TEMP_ROOT } from "../../src/internal/infra/media-cache.js";
import { createSatoriActionRegistry } from "../../src/satori/action/index.js";
import { SatoriApi, type SatoriApiOptions } from "../../src/satori/api/satori-api.js";
import { stub } from "../internal/stub.js";

function setup(cacheDir?: string) {
    const sendMessage = vi.fn<MsgApi["sendMessage"]>().mockResolvedValue({ msgId: "sent" });
    const api = new SatoriApi(
        stub<SatoriApiOptions>({
            self: { uin: "10001", nickname: "Bot" },
            cacheDir,
            msgApi: stub<MsgApi>({ sendMessage }),
        }),
    );
    const channelId = "10002";
    api.setChannelType(channelId, true);
    const action = createSatoriActionRegistry({ api }).get("message.create");
    if (action === undefined) throw new Error("缺少 message.create");
    return {
        api,
        sendMessage,
        send: (content: string) => action.run({ channel_id: channelId, content }),
    };
}

it("默认媒体缓存使用当前用户的媒体临时根", () => {
    expect(setup().api.cacheDir).toBe(join(MEDIA_TEMP_ROOT, "satori"));
    const uid = process.getuid?.();
    if (uid !== undefined) expect(basename(MEDIA_TEMP_ROOT)).toMatch(new RegExp(`-${uid}$`));
});

it("消息创建将解析深度超限映射为参数错误", async () => {
    const { send, sendMessage } = setup();
    const content = `${"<b>".repeat(65)}文本${"</b>".repeat(65)}`;
    await expect(send(content)).rejects.toMatchObject({ status: 400, message: /标签深度/ });
    expect(sendMessage).not.toHaveBeenCalled();
});

it.each([
    { bytes: 1, allowed: 16, rejected: /媒体项数/ },
    { bytes: 60 * 1024 * 1024, allowed: 2, rejected: /字节预算/ },
])(
    "内部媒体重复引用按次数计入项数和字节预算 ($allowed 项)",
    async ({ bytes, allowed, rejected }) => {
        const dir = makeTempDir("napuketto-satori-budget-");
        try {
            const { api, send, sendMessage } = setup(dir);
            const path = await api.mediaCache.create(
                dir,
                ".bin",
                async (path) => {
                    await writeFile(path, "x");
                    await truncate(path, bytes);
                },
                "reference",
            );
            const src = `internal:qq/${api.selfUin}/_tmp/${basename(dirname(path))}/${basename(path)}`;
            const tag = `<b><file src="${src}"/></b>`;
            await expect(send(tag.repeat(allowed + 1))).rejects.toMatchObject({
                status: 400,
                message: rejected,
            });
            expect(sendMessage).not.toHaveBeenCalled();
            expect(await readdir(dirname(path))).toHaveLength(2);

            await expect(send(tag.repeat(allowed))).resolves.toMatchObject([{ id: "sent" }]);
            expect(sendMessage.mock.calls[0]?.[1]).toHaveLength(allowed);
            expect((await stat(path)).size).toBe(bytes);
        } finally {
            cleanupTempDir(dir);
        }
    },
);
