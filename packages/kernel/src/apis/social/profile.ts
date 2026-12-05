/**
 * 资料语义化 API（ADR-009 统一错误语义）：ProfileApi 覆盖签名 / 昵称 / 头像 /
 * 陌生人信息 / uid→uin，ProfileLikeApi 覆盖 send_like（sourceId=71，doLikeCount 次数）。
 */
import { kernelError } from "../../infra/index.js";
import { requireKernelService } from "../../infra/type-guards.js";
import type {
    NodeIKernelProfileLikeService,
    NodeIKernelProfileService,
    NodeIQQNTWrapperSession,
} from "../../types/index.js";
import { assertRegularFile } from "../regular-file.js";
import { checkLooseResult } from "../result.js";
import type { StrangerInfo } from "./stranger-info.js";
import { flattenStrangerInfo } from "./stranger-info.js";

/** 资料 API：从 session 拿 profile service，包装成语义化方法。 */
export class ProfileApi {
    private readonly service: NodeIKernelProfileService;

    constructor(session: NodeIQQNTWrapperSession) {
        this.service = requireKernelService(session.getProfileService(), "getProfileService", [
            "getUserDetailInfo",
            "getUserDetailInfoByUin",
        ]);
    }

    /** 设置个性签名（set_self_longnick）。 */
    async setLongNick(longNick: string): Promise<void> {
        const res = await this.service.setLongNick(longNick);
        checkLooseResult("setLongNick", res);
    }

    /** 设置昵称（set_qq_profile）。 */
    async setNickName(nickName: string): Promise<void> {
        const res = await this.service.setNickName(nickName);
        checkLooseResult("setNickName", res);
    }

    /** 设置头像（set_qq_avatar；filePath 为本地路径）。 */
    async setHeader(filePath: string): Promise<void> {
        await assertRegularFile(filePath, "头像");
        const raw = await this.service.setHeader(filePath);
        if (raw.result !== 0) {
            throw kernelError(`setHeader 失败: ${raw.errMsg}`, "UNKNOWN");
        }
    }

    /** 获取陌生人信息（get_stranger_info；uin 为用户 QQ 号）。 */
    async getStrangerInfo(uin: string): Promise<StrangerInfo> {
        const byUin = await this.service.getUserDetailInfoByUin(uin);
        const detailUid = byUin.detail?.uid;
        let uid = uin;
        if (detailUid !== undefined && detailUid !== "") {
            uid = detailUid;
        }
        const info = await this.service.getUserDetailInfo(uid);
        return flattenStrangerInfo(uin, uid, byUin, info);
    }

    /** 按 QQ 号查资料，详情缺少 UID 时返回 null。 */
    async getUidByUin(uin: string): Promise<string | null> {
        const info = await this.service.getUserDetailInfoByUin(uin);
        const uid = info.detail?.uid;
        return typeof uid === "string" && uid !== "" ? uid : null;
    }

    /** 按 UID 查资料，详情缺少 QQ 号时返回 null。 */
    async getUinByUid(uid: string): Promise<string | null> {
        const info = await this.service.getUserDetailInfo(uid);
        const uin = info.detail?.uin;
        return typeof uin === "string" && uin !== "" ? uin : null;
    }
}

/** 点赞 API：从 session 拿 profile like service，包装成语义化方法。 */
export class ProfileLikeApi {
    private readonly service: NodeIKernelProfileLikeService;

    constructor(session: NodeIQQNTWrapperSession) {
        this.service = requireKernelService(
            session.getProfileLikeService(),
            "getProfileLikeService",
            ["setBuddyProfileLike"],
        );
    }

    /** 点赞（send_like；uid 为目标 uid，count 次数）。 */
    async sendLike(uid: string, count = 1): Promise<void> {
        const raw = await this.service.setBuddyProfileLike({
            friendUid: uid,
            sourceId: 71,
            doLikeCount: count,
            doLikeTollCount: 0,
        });
        if (raw.result !== 0) {
            throw kernelError(`点赞失败: ${raw.errMsg}`, "UNKNOWN");
        }
    }
}
