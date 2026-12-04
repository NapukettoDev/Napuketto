import { stat } from "node:fs/promises";
import { kernelError } from "@napuketto/kernel";
import { DEFAULT_DOWNLOAD_MAX_BYTES } from "@napuketto/media";
import { resolveLocalMedia } from "../infra/local-media.js";

const MAX_ITEMS = 16;
const MAX_BYTES = 120 * 1024 * 1024;

export class MessageMediaBudget {
    private items = 0;
    private bytes = 0;

    get remainingBytes(): number {
        return MAX_BYTES - this.bytes;
    }

    get downloadMaxBytes(): number {
        if (this.remainingBytes === 0) {
            throw kernelError("媒体超过消息字节预算", "INVALID_PARAM");
        }
        return Math.min(DEFAULT_DOWNLOAD_MAX_BYTES, this.remainingBytes);
    }

    reserveItems(count: number): void {
        if (count > MAX_ITEMS - this.items) {
            throw kernelError(`消息媒体项数超过 ${MAX_ITEMS}`, "INVALID_PARAM");
        }
        this.items += count;
    }

    addBytes(bytes: number): void {
        if (bytes > this.remainingBytes) throw kernelError("媒体超过消息字节预算", "INVALID_PARAM");
        this.bytes += bytes;
    }

    async addFile(path: string): Promise<string> {
        this.addBytes((await stat(path)).size);
        return path;
    }

    async resolveLocal(input: string, roots: readonly string[] | undefined): Promise<string> {
        return await resolveLocalMedia(input, roots, {
            maxBytes: this.remainingBytes,
            onPrepared: (_kind, bytes) => this.addBytes(bytes),
        });
    }
}
