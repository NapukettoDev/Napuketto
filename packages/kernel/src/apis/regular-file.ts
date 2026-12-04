/**
 * 常规本地文件预检：在把文件路径交给原生接口之前，用 `O_NONBLOCK` 打开并校验 `isFile()`，
 * 拦截 FIFO / 设备文件 / 目录（避免原生侧阻塞挂死或误读非普通文件）。
 */
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import process from "node:process";
import { kernelError } from "../infra/index.js";

/** 预检路径必须是可读的常规文件；失败统一抛 INVALID_PARAM。 */
export async function assertRegularFile(path: string, label = "文件"): Promise<{ size: number }> {
    if (path === "" || path.includes("\0")) {
        throw kernelError(`${label}路径无效: ${path}`, "INVALID_PARAM");
    }
    const flags = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NONBLOCK);
    let handle: Awaited<ReturnType<typeof open>>;
    try {
        handle = await open(path, flags);
    } catch {
        throw kernelError(`${label}文件不可访问: ${path}`, "INVALID_PARAM");
    }
    try {
        const info = await handle.stat();
        if (!info.isFile()) {
            throw kernelError(`${label}路径必须是普通文件: ${path}`, "INVALID_PARAM");
        }
        return { size: info.size };
    } finally {
        await handle.close();
    }
}
