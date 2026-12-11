import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { QqReleaseArch, QqReleasePlatform } from "./manifests/releases.js";

const ELF_HEADER = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);

function elfArch(head: Buffer): QqReleaseArch | undefined {
    if (!head.subarray(0, ELF_HEADER.length).equals(ELF_HEADER)) {
        return undefined;
    }
    switch (head.readUInt16LE(18)) {
        case 0x3e:
            return "x64";
        case 0xb7:
            return "arm64";
        default:
            return undefined;
    }
}

function pecoffArch(fd: number, head: Buffer, size: number): QqReleaseArch | undefined {
    if (head.readUInt16LE(0) !== 0x5a4d) {
        return undefined;
    }
    const headerOffset = head.readUInt32LE(0x3c);
    const header = Buffer.alloc(6);
    if (
        headerOffset < head.length ||
        headerOffset + header.length > size ||
        readSync(fd, header, 0, header.length, headerOffset) !== header.length ||
        header.readUInt32LE(0) !== 0x00004550
    ) {
        return undefined;
    }
    switch (header.readUInt16LE(4)) {
        case 0x8664:
            return "x64";
        case 0xaa64:
            return "arm64";
        default:
            return undefined;
    }
}

export function requireNativeFile(
    path: string,
    platform: QqReleasePlatform,
    arch: NodeJS.Architecture,
): void {
    const file = statSync(path, { throwIfNoEntry: false });
    if (file?.isFile() !== true) {
        throw new Error(`QQ 原生构件组缺少文件：${path}`);
    }
    const head = Buffer.alloc(64);
    const fd = openSync(path, "r");
    try {
        const count = readSync(fd, head, 0, head.length, 0);
        if (count === head.length) {
            const actual = platform === "linux" ? elfArch(head) : pecoffArch(fd, head, file.size);
            if (actual === arch) {
                return;
            }
        }
    } finally {
        closeSync(fd);
    }
    throw new Error(`QQ 原生构件平台或架构不匹配（预期 ${platform}/${arch}）：${path}`);
}
