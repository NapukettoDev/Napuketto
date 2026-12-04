/**
 * 媒体元素准备（canonical → NT 发送元素，NapCat 式链路）：md5 计算、QQ 内部目标路径
 * （getRichMediaFilePathForGuild）、copyFile 落盘与完整元素字段装配。
 * 固定契约值在 `media-contract.ts`，文件 IO 原语在 `media-io.ts`。
 */
import { homedir } from "node:os";
import { basename, dirname, extname, join, posix, resolve } from "node:path";
import process from "node:process";
import { hasCallableProp, kernelError, resolveDataRoot } from "../../infra/index.js";
import { isPathWithin, resolveExistingPath } from "../../infra/path-boundary.js";
import { toSendElements } from "../../native/message-codec.js";
import { extractDataRoot } from "../../native/wrapper/qq-data-path.js";
import type {
    CanonicalElement,
    NodeIKernelMsgService,
    SendMessageElement,
    VideoElement,
} from "../../types/index.js";
import { ElementType, VIDEO_THUMB_KEY } from "../../types/index.js";
import { probeImageMetaFallback, resolvePicType } from "./image-meta.js";
import {
    PIC_FALLBACK_SIZE,
    PIC_ORIGINAL,
    PIC_SUB_TYPE,
    PIC_THUMB_FILE_SIZE,
    PTT_AI_VOICE_TYPE,
    PTT_AUTO_CONVERT_TEXT,
    PTT_CAN_CONVERT_2_TEXT,
    PTT_FORMAT_TYPE,
    PTT_PLAY_STATE,
    PTT_STORE_ID,
    PTT_VOICE_CHANGE_TYPE,
    PTT_VOICE_TYPE,
    PTT_WAVE_AMPLITUDES,
    RICH_MEDIA_DOWNLOAD_TYPE_ORIGIN,
    RICH_MEDIA_DOWNLOAD_TYPE_THUMB,
    VIDEO_BUSI_TYPE,
    VIDEO_FILE_FORMAT,
    VIDEO_FROM,
    VIDEO_ORIGINAL,
    VIDEO_SOURCE_CODEC_FORMAT,
    VIDEO_STORE_ID,
    VIDEO_SUB_BUSI_TYPE,
} from "./media-contract.js";
import { hashFile, statFile } from "./media-io.js";
import { probeSilkDurationMs } from "./silk-meta.js";

/**
 * 正整数校验：`0` / 负数 / 非安全整数一律视为「未探测到」。
 * canonical `size` 可能来自外部协议层，不能直接当成有效宽高写进 picElement。
 */
function positiveInt(value: number | undefined): number | undefined {
    return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** 清洗 canonical MIME：IPC / 第三方可能传非字符串脏值，统一按缺失处理。 */
function normalizeMime(value: unknown): string | undefined {
    return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** 剔除 NUL 与 ASCII 控制字符（0x00-0x1F、0x7F）。 */
function stripControlChars(value: string): string {
    let out = "";
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code > 0x1f && code !== 0x7f) {
            out += value[i];
        }
    }
    return out;
}

/**
 * 强清洗媒体文件名：将 `\` 转为 `/` 后取 `basename`，剔除 NUL 与控制字符，
 * 拒绝空名、`.`、`..`，非法时回退安全默认名。
 */
export function sanitizeMediaFileName(raw: string, fallback = "file"): string {
    const cleaned = stripControlChars(raw).replace(/\\/g, "/");
    const base = posix.basename(cleaned).trim();
    if (base === "" || base === "." || base === ".." || base.includes("/") || base.includes("\\")) {
        return fallback;
    }
    return base;
}

/** 收集默认的 QQ 媒体/数据允许根目录（仅在未显式指定 allowedRoots 时使用）。 */
function resolveDefaultMediaRoots(util: unknown): string[] {
    const roots: string[] = [];
    const addRoot = (candidate: string | undefined): void => {
        if (candidate !== undefined && candidate !== "") {
            roots.push(resolve(candidate));
        }
    };
    addRoot(resolveDataRoot());
    const cfgDir = process.env["NAPUKETTO_CFG_DIR"];
    if (cfgDir !== undefined && cfgDir !== "") {
        addRoot(cfgDir);
        addRoot(dirname(resolve(cfgDir)));
    }
    if (!process.env["NAPUKETTO_SANDBOX_ROOT"]) {
        const instance = hasCallableProp(util, "get") ? util.get() : util;
        if (hasCallableProp(instance, "getNTUserDataInfoConfig")) {
            try {
                const rawConfig: unknown = instance.getNTUserDataInfoConfig();
                if (typeof rawConfig === "string" && rawConfig !== "") {
                    const qqRoot = extractDataRoot(rawConfig);
                    if (qqRoot !== null && qqRoot !== "") {
                        addRoot(qqRoot);
                    }
                }
            } catch {
                // 原生探测失败不阻断，继续使用其余已知边界根
            }
        }
        if (process.platform === "win32") {
            addRoot(join(homedir(), "Documents", "Tencent Files"));
        }
    }
    return [...new Set(roots)];
}

/** 校验富媒体目标路径落在预期 QQ 媒体/数据目录边界内，防止路径穿越或符号链接逃逸。 */
function assertRichMediaTargetPath(targetPath: string, allowedRoots: readonly string[]): void {
    if (targetPath === "" || targetPath.includes("\0")) {
        throw kernelError("富媒体目标路径无效", "INVALID_PARAM");
    }
    const resolvedTarget = resolve(targetPath);
    let realTarget: string;
    try {
        realTarget = resolveExistingPath(resolvedTarget);
    } catch (err) {
        throw kernelError(`无法解析富媒体目标路径: ${targetPath}`, "INVALID_PARAM", { cause: err });
    }
    for (const root of allowedRoots) {
        const resolvedRoot = resolve(root);
        let realRoot: string;
        try {
            realRoot = resolveExistingPath(resolvedRoot);
        } catch {
            continue;
        }
        if (isPathWithin(resolvedRoot, resolvedTarget) && isPathWithin(realRoot, realTarget)) {
            return;
        }
    }
    throw kernelError(`富媒体目标路径越出允许目录边界: ${resolvedTarget}`, "INVALID_PARAM");
}

/**
 * 媒体元素准备器：持有 msg service 与 NodeQQNTWrapperUtil（copyFile 用）。
 *
 * 一次构造、多次发送——service / util 在 MsgApi 生命周期内不变。
 */
export class MediaPreparer {
    private readonly service: NodeIKernelMsgService;
    private readonly util: unknown;
    private readonly allowedRoots: readonly string[] | undefined;

    constructor(service: NodeIKernelMsgService, util: unknown, allowedRoots?: readonly string[]) {
        this.service = service;
        // util 传入形态：构造器（NodeQQNTWrapperUtil，含 get()）或实例，宽松兼容
        this.util = util ?? null;
        this.allowedRoots = allowedRoots;
    }

    /**
     * canonical 元素 → 发送元素，富媒体（PIC/PTT/VIDEO/FILE）做 NapCat 式预处理。
     * ⚠️ 图片必须 elementType=2（PIC）+ 完整 picElement（md5HexStr/fileSize/fileName/sourcePath），
     * 文件须经 getRichMediaFilePathForGuild 算目标路径 + util.copyFile 放置：缺任一环节
     * sendMsg 返回 rich media transfer failed。PTT 只给 filePath 则 wrapper 内部抛
     * "Cannot convert undefined or null to object"（缺字段转换失败）。
     */
    async prepareSendElements(elements: CanonicalElement[]): Promise<SendMessageElement[]> {
        const out: SendMessageElement[] = [];
        for (const el of elements) {
            switch (el.type) {
                case "image":
                    out.push(await this.prepareImageElement(el));
                    break;
                case "voice":
                    out.push(await this.preparePttElement(el));
                    break;
                case "video":
                    out.push(await this.prepareVideoElement(el));
                    break;
                case "file":
                    out.push(await this.prepareFileElement(el));
                    break;
                default:
                    out.push(...toSendElements([el]));
                    break;
            }
        }
        return out;
    }

    /**
     * PIC 元素 NapCat 式预处理：md5 → 目标路径 → copyFile → 完整 picElement。
     *
     * 图片尺寸/MIME 优先取 canonical（adapter 已用 `@napuketto/media` 探测并写入
     * `size` / `mime`）；缺任一项时（IPC 直发、第三方直接调 kernel）用本包的
     * 零依赖文件头解析兜底补齐，`picType` 按真实类型映射。硬编码 0/0/1000
     * 会让手机端 QQ 收到的图片消息显示空白（上传本身成功）。
     */
    private async prepareImageElement(
        el: Extract<CanonicalElement, { type: "image" }>,
    ): Promise<SendMessageElement> {
        const file = await statFile(el.path);
        const md5 = await hashFile(el.path);
        const fileName = basename(el.path);
        const relPath = await this.placeMediaFile(el.path, ElementType.PIC, md5, fileName);
        const width = positiveInt(el.size?.width);
        const height = positiveInt(el.size?.height);
        const mime = normalizeMime(el.mime);
        // 任一维度或 MIME 缺失 → 读文件头补齐（探测失败静默返回空，不阻断发送）。
        let picWidth = width;
        let picHeight = height;
        let picMime = mime;
        if (width === undefined || height === undefined || mime === undefined) {
            const probed = await probeImageMetaFallback(el.path);
            picWidth = width ?? probed.width;
            picHeight = height ?? probed.height;
            picMime = mime ?? probed.mime;
        }
        return {
            elementType: ElementType.PIC,
            elementId: "",
            picElement: {
                md5HexStr: md5,
                fileSize: String(file.size),
                picWidth: picWidth ?? PIC_FALLBACK_SIZE,
                picHeight: picHeight ?? PIC_FALLBACK_SIZE,
                fileName,
                sourcePath: relPath,
                original: PIC_ORIGINAL,
                picType: resolvePicType(picMime, el.path),
                picSubType: PIC_SUB_TYPE,
                fileUuid: "",
                fileSubId: "",
                thumbFileSize: PIC_THUMB_FILE_SIZE,
                summary: "",
            },
        };
    }

    /**
     * PTT 元素预处理：md5 → 目标路径 → copyFile → 完整 pttElement。
     *
     * ⚠️ 只给 filePath 时 wrapper 内部抛 "Cannot convert undefined or null to object"
     * （缺 md5HexStr/fileSize 等字段），且发送后进程崩溃重启（supervisor 自动拉起）；
     * 补齐 formatType/voiceType/canConvert2Text/waveAmplitudes 等 NapCat 同款字段消除该错误。
     *
     * ⚠️ silk 格式：QQ 语音协议为 silk v3。非 silk → silk 的转码在协议层
     * （adapter，@napuketto/media 的 encodePcmToSilk）完成，此处接收的已是 silk 路径，
     * 仅做放置。kernel 不 import media（解耦红线）。
     */
    private async preparePttElement(
        el: Extract<CanonicalElement, { type: "voice" }>,
    ): Promise<SendMessageElement> {
        const file = await statFile(el.path);
        const md5 = await hashFile(el.path);
        const fileName = basename(el.path);
        const relPath = await this.placeMediaFile(el.path, ElementType.PTT, md5, fileName);
        const durationMs =
            typeof el.durationMs === "number" && Number.isFinite(el.durationMs) && el.durationMs > 0
                ? el.durationMs
                : await probeSilkDurationMs(el.path);
        const duration =
            durationMs !== undefined
                ? Math.max(1, Math.round(durationMs / 1000))
                : Math.max(1, Math.floor(file.size / 1024 / 3));
        return {
            elementType: ElementType.PTT,
            elementId: "",
            pttElement: {
                fileName,
                filePath: relPath,
                md5HexStr: md5,
                fileSize: String(file.size),
                duration,
                formatType: PTT_FORMAT_TYPE,
                voiceType: PTT_VOICE_TYPE,
                voiceChangeType: PTT_VOICE_CHANGE_TYPE,
                canConvert2Text: PTT_CAN_CONVERT_2_TEXT,
                waveAmplitudes: PTT_WAVE_AMPLITUDES,
                fileSubId: "",
                playState: PTT_PLAY_STATE,
                autoConvertText: PTT_AUTO_CONVERT_TEXT,
                storeID: PTT_STORE_ID,
                otherBusinessInfo: { aiVoiceType: PTT_AI_VOICE_TYPE },
            },
        };
    }

    /**
     * VIDEO 元素预处理：md5 → 目标路径 → copyFile → 完整 videoElement。
     *
     * 字段依据：收向实测（历史视频消息 videoElement 全字段快照）+ 发送实测
     * （自建宿主发送成功，群内可播放）：
     *  1. `thumbPath` 必须是真实 `Map<number, string>`（收向实测 `Map<0, path>`）——
     *     经 JSON/IPC 传参会退化成 `{}`，wrapper 转换失败；
     *  2. **缩略图目标路径用视频 md5**（`Video/<YYYY-MM>/Thumb/<videoMd5>_0.png`）：
     *     真实消息实测 videoMd5=`3d27…`、thumbMd5=`46da…`，落盘文件名却是
     *     `3d27…_0.png`；此前按 thumbMd5 放置 → native 传输按视频 md5 找不到缩略图
     *     → `rich media transfer failed`（20+ 组字段变体都无效的真正原因）；
     *  3. `thumbMd5` 是缩略图**内容**的 md5，与文件名无关；`fileTime` 为秒。
     */
    private async prepareVideoElement(
        el: Extract<CanonicalElement, { type: "video" }>,
    ): Promise<SendMessageElement> {
        const file = await statFile(el.path, "视频");
        const md5 = await hashFile(el.path, "视频");
        const fileName = basename(el.path);
        const relPath = await this.placeMediaFile(
            el.path,
            ElementType.VIDEO,
            md5,
            fileName,
            RICH_MEDIA_DOWNLOAD_TYPE_ORIGIN,
        );
        const videoElement: VideoElement = {
            fileName,
            filePath: relPath,
            fileSize: String(file.size),
            videoMd5: md5,
            fileTime: el.durationSec ?? 0,
            fileFormat: VIDEO_FILE_FORMAT,
            busiType: VIDEO_BUSI_TYPE,
            subBusiType: VIDEO_SUB_BUSI_TYPE,
            fileUuid: "",
            fileSubId: "",
            storeID: VIDEO_STORE_ID,
            original: VIDEO_ORIGINAL,
            videoFrom: VIDEO_FROM,
            sourceVideoCodecFormat: VIDEO_SOURCE_CODEC_FORMAT,
        };
        if (el.thumbPath !== undefined && el.thumbPath !== "") {
            const thumbSize = await statFile(el.thumbPath, "视频缩略图");
            const thumbMd5 = await hashFile(el.thumbPath, "视频缩略图");
            // ⚠️ 目标路径必须用**视频 md5**（不是缩略图内容 md5）：实测真实视频消息的
            // 缩略图文件名为 `Thumb/<videoMd5>_0.png`，而 `thumbMd5` 只是缩略图内容的
            // md5（例：videoMd5=3d27…、thumbMd5=46da…，实际落盘 `3d27…_0.png`）。
            // 用 thumbMd5 算路径 → native 传输按视频 md5 找不到缩略图 → `rich media transfer failed`。
            const thumbRelPath = await this.placeMediaFile(
                el.thumbPath,
                ElementType.VIDEO,
                md5,
                `${md5}${extname(el.thumbPath)}`,
                RICH_MEDIA_DOWNLOAD_TYPE_THUMB,
            );
            videoElement.thumbMd5 = thumbMd5;
            videoElement.thumbSize = thumbSize.size;
            videoElement.thumbWidth = el.width ?? 0;
            videoElement.thumbHeight = el.height ?? 0;
            videoElement.thumbPath = new Map([[VIDEO_THUMB_KEY, thumbRelPath]]);
        }
        return { elementType: ElementType.VIDEO, elementId: "", videoElement };
    }

    /**
     * FILE 元素预处理（upload_private/group_file 发送）：pic/ptt/video 同款 NapCat 式
     * 链路——md5 → getRichMediaFilePathForGuild(FILE) → copyFile → 完整 fileElement。
     * 链路模式已验证（三类媒体同构）；fileElement 字段值（fileSize 字符串形态、
     * fileUuid 空串等）待探测校准。
     */
    private async prepareFileElement(
        el: Extract<CanonicalElement, { type: "file" }>,
    ): Promise<SendMessageElement> {
        const file = await statFile(el.path, "文件");
        const md5 = await hashFile(el.path, "文件");
        const rawName = el.name !== undefined && el.name !== "" ? el.name : basename(el.path);
        const fileName = sanitizeMediaFileName(rawName, "file");
        const relPath = await this.placeMediaFile(el.path, ElementType.FILE, md5, fileName);
        return {
            elementType: ElementType.FILE,
            elementId: "",
            fileElement: {
                fileName,
                filePath: relPath,
                fileSize: String(file.size),
                fileUuid: "",
            },
        };
    }

    /**
     * 富媒体文件放置（PIC/PTT/VIDEO 共用）：md5 + 文件名 → QQ 内部目标路径
     * （getRichMediaFilePathForGuild）→ 边界校验 → util.copyFile 放置 → 返回目标路径。
     *
     * `downloadType`：1 = 原文件（Ori），2 = 缩略图（Thumb，视频缩略图必须）。
     */
    private async placeMediaFile(
        path: string,
        elementType: ElementType,
        md5: string,
        fileName: string,
        downloadType = RICH_MEDIA_DOWNLOAD_TYPE_ORIGIN,
    ): Promise<string> {
        const service = this.service;
        const util = this.util;
        const safeFileName = sanitizeMediaFileName(fileName, "file");
        // getRichMediaFilePathForGuild：QQ 内部目标路径（纯文件名，相对数据根）。
        // 固定入参 elementSubType / thumbSize / downloadType 为 NapCat 同款发送契约值
        // （未逐字段校准），发送方向固定，改值会破坏富媒体路径计算。
        const relPath = service.getRichMediaFilePathForGuild({
            md5HexStr: md5,
            fileName: safeFileName,
            elementType,
            elementSubType: 0, // 元素子类型（发送固定 0）
            thumbSize: 0, // 缩略图尺寸（发送固定 0，不预生成缩略图）
            needCreate: true,
            downloadType, // 下载类型：1 = 原文件，2 = 缩略图（视频缩略图必须）
            file_uuid: "",
        });
        const roots = this.allowedRoots ?? resolveDefaultMediaRoots(util);
        assertRichMediaTargetPath(relPath, roots);
        if (util !== null && util !== undefined) {
            const instance = hasCallableProp(util, "get") ? util.get() : util;
            if (hasCallableProp(instance, "copyFile")) {
                try {
                    await instance.copyFile(path, relPath);
                } catch {
                    // 原生 copyFile 失败不阻断发送：后续走 wrapper 自身下载路径
                }
            }
        }
        return relPath;
    }
}
