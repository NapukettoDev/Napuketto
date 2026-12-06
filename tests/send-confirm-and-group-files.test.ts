import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ChatType, type GroupFileItemInfo, type RawMessage } from "@napuketto/kernel";
import { expect, test, vi } from "vitest";
import { z } from "zod";
import type { FakeNativeDriver } from "./harness/fake-native.js";
import { attachFailureDump } from "./harness/flight-recorder.js";
import { createIntegrationHarness } from "./harness/runtime-harness.js";

const groupId = 20010;
const groupCode = String(groupId);
const groupPeer = { chatType: ChatType.GROUP, peerUid: groupCode };

type Harness = Awaited<ReturnType<typeof createIntegrationHarness>>;
type Request = Awaited<ReturnType<Harness["startOneBot11"]>>["request"];

async function post(request: Request, path: string, payload: unknown): Promise<unknown> {
    const response = await request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(3_000),
    });
    expect(response.status).toBe(200);
    return response.json();
}

function ok(data: unknown) {
    return { status: "ok", retcode: 0, data };
}

function failed(retcode: number, message: string) {
    return { status: "failed", retcode, data: null, message };
}

function sendConfirmations(driver: FakeNativeDriver, count: number, sendStatus: 0 | 2) {
    const pending: RawMessage[] = [];
    driver.intercept("msg.sendMsg", async (id, peer, elements) => {
        expect(id).toBe("0");
        expect(peer).toMatchObject(groupPeer);
        assert.ok(peer.guildId);
        const seq = pending.length + 1;
        pending.push({
            ...groupPeer,
            guildId: peer.guildId,
            msgId: String(7_461_422_130_530_123_700n + BigInt(seq)),
            msgSeq: String(seq),
            msgTime: String(Math.floor(Date.now() / 1000)),
            msgType: 2,
            peerUin: groupCode,
            peerName: "Group for asynchronous confirmations",
            senderUid: driver.login.uid,
            senderUin: driver.login.uin,
            sendNickName: driver.login.nick,
            sendType: 2,
            sendStatus,
            elements,
        });
        if (pending.length === count) {
            setImmediate(() => driver.emitMsgInfoListUpdate(pending.toReversed()));
        }
        return { result: 5, errMsg: "async" };
    });
    return pending;
}

const sendResponse = z.object({
    status: z.literal("ok"),
    retcode: z.literal(0),
    data: z.object({ message_id: z.number().int().positive() }),
});

test("OB11 routes simultaneous sends, get_msg and delete_msg through confirmed snowflake IDs", async () => {
    await using harness = await createIntegrationHarness();
    attachFailureDump(harness.recorder);
    const { driver } = harness;
    const { request } = await harness.startOneBot11();
    const messages = ["first", "second", "third", "fourth", "fifth"];
    const confirmed = sendConfirmations(driver, messages.length, 2);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    let ids: number[];
    try {
        const replies = await Promise.all(
            messages.map((message) =>
                post(request, "/send_group_msg", { group_id: groupId, message }),
            ),
        );
        ids = replies.map((reply) => sendResponse.parse(reply).data.message_id);
    } finally {
        clock.mockRestore();
    }
    expect(new Set(ids).size).toBe(messages.length);
    expect(
        driver.calls
            .filter(({ method }) => method === "msg.generateMsgUniqueId")
            .map(({ args }) => args),
    ).toEqual(messages.map((_, index) => [ChatType.GROUP, String(now + index)]));
    expect(confirmed.map(({ guildId }) => guildId)).toEqual(
        messages.map((_, index) => `${ChatType.GROUP}:${now + index}`),
    );

    for (const [index, message_id] of ids.entries()) {
        const message = messages[index];
        const expected = confirmed.find(
            ({ elements }) => elements[0]?.textElement?.content === message,
        );
        assert.ok(expected);
        const start = driver.calls.length;
        expect(await post(request, "/get_msg", { message_id })).toMatchObject(
            ok({ message_id, message_seq: Number(expected.msgSeq), raw_message: message }),
        );
        expect(await post(request, "/delete_msg", { message_id })).toMatchObject(ok({}));
        const calls = driver.calls.slice(start);
        for (const method of ["msg.getMsgsByMsgId", "msg.recallMsg"]) {
            expect(calls.filter((call) => call.method === method).map(({ args }) => args)).toEqual([
                [expect.objectContaining(groupPeer), [expected.msgId]],
            ]);
        }
        expect(driver.messages.has(expected.msgId)).toBe(false);
    }
});

test("OB11 returns the sendStatus=0 rejection within the HTTP request deadline", async () => {
    await using harness = await createIntegrationHarness();
    attachFailureDump(harness.recorder);
    sendConfirmations(harness.driver, 1, 0);
    const { request } = await harness.startOneBot11();
    expect(
        await post(request, "/send_group_msg", { group_id: groupId, message: "rejected" }),
    ).toMatchObject(failed(100, "sendMsg 失败: sendStatus=0"));
});

const contents = "group file receipt\n";
const file = {
    fileId: "group-file-202",
    fileName: "group-report.txt",
    fileSize: String(Buffer.byteLength(contents)),
    parent: "/",
    uploaderUin: "10000",
    uploadTime: 1_800_000_000,
    modifyTime: 1_800_000_001,
} satisfies GroupFileItemInfo;

function groupFileReceipts(driver: FakeNativeDriver, resources: AsyncDisposableStack) {
    let requestId = 0;
    const directory = new Map<string, GroupFileItemInfo>();
    let listError = false;
    driver.intercept("richMedia.getGroupFileList", (code, { folderId }) => {
        expect(code).toBe(groupCode);
        expect(folderId).toBe("/");
        const reqId = ++requestId;
        const item = [...directory.values()].map((fileInfo) => ({ fileInfo, folderInfo: null }));
        const receipt = {
            reqId,
            clientWording: "",
            item,
            allFileCount: item.length,
            isEnd: true,
            nextIndex: 0,
        };
        setImmediate(() => {
            driver.emitGroupFileInfoUpdate({
                ...receipt,
                reqId: 0,
                retCode: 8,
                retMsg: "other request",
            });
            driver.emitGroupFileInfoUpdate({
                ...receipt,
                retCode: listError ? 8 : 0,
                retMsg: listError ? "directory unavailable" : "",
            });
        });
        return reqId;
    });
    driver.intercept("msg.sendMsg", async (msgId, peer, elements) => {
        expect(msgId).toBe("0");
        expect(peer).toMatchObject(groupPeer);
        expect(elements).toHaveLength(1);
        const upload = elements[0]?.fileElement;
        assert.ok(upload?.filePath);
        assert.ok(upload?.fileName);
        expect(upload.fileBizId).toBe(102);
        expect(upload.fileMd5).toMatch(/^[a-f0-9]{32}$/);
        const uploadPath = upload.filePath;
        const uploadName = upload.fileName;
        resources.defer(() => rm(uploadPath, { force: true }));
        expect(readFileSync(uploadPath, "utf8")).toBe(contents);
        const receipt = { ...groupPeer, fileModelId: "7716053698957107992", fileId: file.fileId };
        setImmediate(() => {
            if (uploadName === file.fileName) directory.set(file.fileId, file);
            driver.emitRichMediaUploadComplete({
                ...receipt,
                fileModelId: "0",
                fileId: "unrelated-file",
                trasferStatus: 4,
                fileErrCode: "0",
                fileErrMsg: "",
                commonFileInfo: { fileName: "other.txt", peerUid: groupPeer.peerUid, chatType: 2 },
            });
            const rejected = uploadName === "rejected.txt";
            driver.emitRichMediaUploadComplete({
                ...receipt,
                fileId: uploadName === "missing.txt" ? "missing-file" : receipt.fileId,
                trasferStatus: rejected ? 5 : 4,
                fileErrCode: rejected ? "2006020" : "0",
                fileErrMsg: rejected ? "upload rejected" : "",
                filePath: uploadPath,
                commonFileInfo: { fileName: uploadName, peerUid: groupPeer.peerUid, chatType: 2 },
            });
        });
        return { result: 0, errMsg: "" };
    });
    return {
        listQueries: () => requestId,
        rejectList: () => {
            listError = true;
        },
    };
}

test.each([
    {
        protocol: "OB11",
        start: (harness: Harness) =>
            harness.startOneBot11({ media: { localMediaRoots: [harness.tmpDir] } }),
        uploadPath: "/upload_group_file",
        uploadParams: (path: string, name: string) => ({ file: path, name }),
        listPath: "/get_group_root_files",
        entry: {
            file_id: file.fileId,
            file_name: file.fileName,
            file_size: file.fileSize,
            uploader: Number(file.uploaderUin),
            upload_time: file.uploadTime,
            modify_time: file.modifyTime,
        },
        uploadError: 100,
        listError: 999,
    },
    {
        protocol: "Milky",
        start: (harness: Harness) =>
            harness.startMilky({ media: { localMediaRoots: [harness.tmpDir] } }),
        uploadPath: "/api/upload_group_file",
        uploadParams: (path: string, name: string) => ({
            file_uri: pathToFileURL(path).href,
            file_name: name,
        }),
        listPath: "/api/get_group_files",
        entry: {
            group_id: groupId,
            file_id: file.fileId,
            file_name: file.fileName,
            parent_folder_id: "/",
            file_size: Number(file.fileSize),
            uploaded_time: file.uploadTime,
            expire_time: null,
            uploader_id: Number(file.uploaderUin),
            downloaded_times: 0,
        },
        uploadError: -500,
        listError: -500,
    },
])(
    "$protocol confirms uploads against asynchronous group directory receipts and propagates native errors",
    async (scenario) => {
        await using harness = await createIntegrationHarness();
        await using resources = new AsyncDisposableStack();
        attachFailureDump(harness.recorder);
        const path = join(harness.tmpDir, "source.txt");
        await writeFile(path, contents);
        const receipts = groupFileReceipts(harness.driver, resources);
        const { request } = await scenario.start(harness);
        const list = () => post(request, scenario.listPath, { group_id: groupId });
        const upload = (name: string) =>
            post(request, scenario.uploadPath, {
                group_id: groupId,
                ...scenario.uploadParams(path, name),
            });

        expect(await list()).toMatchObject(ok({ files: [], folders: [] }));
        expect(await upload(file.fileName)).toMatchObject(ok({ file_id: file.fileId }));
        expect(receipts.listQueries()).toBe(2);
        expect(await list()).toMatchObject(ok({ files: [scenario.entry], folders: [] }));
        expect(await upload("missing.txt")).toMatchObject(
            failed(scenario.uploadError, "群文件已传输，但目标群目录未返回该文件"),
        );
        const queries = receipts.listQueries();
        expect(await upload("rejected.txt")).toMatchObject(
            failed(scenario.uploadError, "群文件上传失败: upload rejected"),
        );
        expect(receipts.listQueries()).toBe(queries);
        receipts.rejectList();
        expect(await list()).toMatchObject(
            failed(scenario.listError, "getGroupFileList 失败: directory unavailable"),
        );
    },
);
