import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FlashTransferApi } from "../../src/apis/flash-transfer.js";
import { publishGroupAnnouncement } from "../../src/apis/group/group-bulletin.js";
import { assertRegularFile } from "../../src/apis/regular-file.js";
import { ProfileApi } from "../../src/apis/social/profile.js";
import type { NodeIKernelGroupService, NodeIQQNTWrapperSession } from "../../src/types/index.js";

const dirs: string[] = [];

function createTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
}

afterAll(() => {
    for (const dir of dirs) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("assertRegularFile 与本地文件 API 预检", () => {
    it("普通文件通过预检，目录与不存在文件被拒绝", async () => {
        const dir = createTempDir("napuketto-regfile-");
        const file = join(dir, "sample.txt");
        writeFileSync(file, "12345");

        expect(await assertRegularFile(file)).toEqual({ size: 5 });
        await expect(assertRegularFile(dir)).rejects.toMatchObject({ code: "INVALID_PARAM" });
        await expect(assertRegularFile(join(dir, "missing.txt"))).rejects.toMatchObject({
            code: "INVALID_PARAM",
        });
        await expect(assertRegularFile("bad\u0000path")).rejects.toMatchObject({
            code: "INVALID_PARAM",
        });
    });

    it("FlashTransferApi / ProfileApi / publishGroupAnnouncement 传入目录时在调用原生前拦截", async () => {
        const dir = createTempDir("napuketto-regfile-apis-");
        let nativeCalls = 0;

        const session = {
            getFlashTransferService: () => ({
                createFlashTransferUploadTask() {
                    nativeCalls += 1;
                },
                addFileSetUploadListener() {
                    nativeCalls += 1;
                },
                removeFileSetUploadListener() {
                    nativeCalls += 1;
                },
                sendFlashTransferMsg: async () => {
                    nativeCalls += 1;
                    return { result: 0 };
                },
            }),
            getProfileService: () => ({
                getUserDetailInfo: async () => ({}),
                getUserDetailInfoByUin: async () => ({}),
                setHeader: async () => {
                    nativeCalls += 1;
                    return { result: 0, errMsg: "" };
                },
            }),
        } as unknown as NodeIQQNTWrapperSession;

        const flash = new FlashTransferApi(session);
        await expect(flash.uploadFileSet([dir])).rejects.toMatchObject({ code: "INVALID_PARAM" });

        const profile = new ProfileApi(session);
        await expect(profile.setHeader(dir)).rejects.toMatchObject({ code: "INVALID_PARAM" });

        const groupService = {
            uploadGroupBulletinPic: async () => {
                nativeCalls += 1;
                return { result: 0, picId: "1" };
            },
            publishGroupBulletin: async () => {
                nativeCalls += 1;
                return { result: 0 };
            },
        } as unknown as NodeIKernelGroupService;
        await expect(
            publishGroupAnnouncement(groupService, "123456", "hi", dir),
        ).rejects.toMatchObject({
            code: "INVALID_PARAM",
        });

        expect(nativeCalls).toBe(0);
    });
});
