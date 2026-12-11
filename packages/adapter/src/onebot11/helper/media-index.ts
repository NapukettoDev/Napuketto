import { basename } from "node:path";
import { type Peer, type RawElement, type RawMessage, receivedImageUrl } from "@napuketto/kernel";

export type MediaKind = "image" | "record";

interface MediaLocation {
    peer: Peer;
    msgId: string;
    elementId?: string;
}

const MAX_MEDIA_KEYS = 8192;

export class Ob11MediaIndex {
    private readonly files = new Map<string, MediaLocation>();

    record({ chatType, peerUid, msgId, elements }: RawMessage): void {
        const peer = { chatType, peerUid };
        for (const element of elements) {
            const { elementId } = element;
            const location = { peer, msgId, ...(elementId === undefined ? {} : { elementId }) };
            for (const kind of ["image", "record"] as const) {
                for (const file of mediaKeys(kind, element)) {
                    const key = `${kind}:${file}`;
                    this.files.delete(key);
                    this.files.set(key, location);
                }
            }
        }
        while (this.files.size > MAX_MEDIA_KEYS) {
            const oldest = this.files.keys().next();
            if (oldest.done) break;
            this.files.delete(oldest.value);
        }
    }

    find(kind: MediaKind, file: string): MediaLocation | undefined {
        return this.files.get(`${kind}:${mediaKey(file)}`);
    }
}

export function mediaKey(file: string): string {
    if (/^https?:\/\//i.test(file)) return file;
    const normalized = file.replaceAll("\\", "/");
    return /^[a-f0-9]{32}$/i.test(normalized) ||
        (process.platform === "win32" && normalized.includes("/"))
        ? normalized.toLowerCase()
        : normalized;
}

export function mediaKeys(kind: MediaKind, element: RawElement): string[] {
    if (kind === "image") {
        const pic = element.picElement;
        if (pic == null) return [];
        return normalizeKeys([
            pic.fileName,
            receivedImageUrl(pic),
            pic.fileUuid,
            pic.fileSubId,
            pic.md5,
            pic.md5HexStr,
            ...pathKeys(pic.sourcePath),
            ...pathKeys(pic.picPath),
        ]);
    }
    const ptt = element.pttElement;
    if (ptt == null) return [];
    return normalizeKeys([
        ptt.fileName,
        ptt.fileId?.toString(),
        ptt.fileUuid,
        ptt.fileSubId,
        ptt.md5,
        ptt.md5HexStr,
        ...pathKeys(ptt.filePath),
    ]);
}

function pathKeys(path: string | null | undefined): string[] {
    if (!path) return [];
    return [path, basename(path.replaceAll("\\", "/"))];
}

function normalizeKeys(values: readonly (string | undefined | null)[]): string[] {
    return values.filter((file): file is string => Boolean(file)).map(mediaKey);
}
