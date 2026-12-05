/**
 * RecentContactApi：会话列表语义化 API（get_peer_pins 的数据源）。
 */
import { errorMessage, isKernelError, kernelError } from "../../infra/index.js";
import { requireKernelService } from "../../infra/type-guards.js";
import type {
    NodeIKernelRecentContactService,
    NodeIQQNTWrapperSession,
    RecentContact,
} from "../../types/index.js";
import { ChatType } from "../../types/index.js";
import { unwrap } from "../result.js";

/** 置顶会话（get_peer_pins 数据项）：peerUid 按 chatType 归 friend/group。 */
export interface PinnedContact {
    /** 会话 id（好友 = uid，群 = 群号）。 */
    peerUid: string;
    /** 对端 uin（peer_pin_change 播种键；录制实证条目携带，可能缺省）。 */
    peerUin?: string;
    /** 场景：friend（C2C）/ group（GROUP）；temp 不产出。 */
    scene: "friend" | "group";
}

/** 会话列表 API：从 session 拿 recent contact service，包装成语义化方法。 */
export class RecentContactApi {
    private readonly service: NodeIKernelRecentContactService;

    constructor(session: NodeIQQNTWrapperSession) {
        this.service = requireKernelService(
            session.getRecentContactService(),
            "getRecentContactService",
            ["getRecentContactList", "getRecentContactInfos"],
        );
    }

    /** 置顶会话列表（get_peer_pins）。 */
    async getPinnedContacts(): Promise<PinnedContact[]> {
        try {
            const refresh = await this.service.getRecentContactList();
            unwrap("getRecentContactList", refresh.result, refresh.errMsg);
            const info = await this.service.getRecentContactInfos();
            unwrap("getRecentContactInfos", info.result, info.errMsg);
            if (!Array.isArray(info.relation)) {
                throw kernelError("getRecentContactInfos 缺少会话列表", "INVALID_STATE");
            }
            return info.relation.flatMap(pinnedContactOf);
        } catch (e) {
            if (isKernelError(e)) {
                throw e;
            }
            throw kernelError(`查询置顶会话失败: ${errorMessage(e)}`, "UNKNOWN");
        }
    }
}

/** 置顶判据（topFlag 实测字段名 + isTop 兼容形态）且 peerUid 可用才产出。 */
function pinnedContactOf(contact: RecentContact): PinnedContact[] {
    if (!isPinned(contact) || typeof contact.peerUid !== "string" || contact.peerUid === "") {
        return [];
    }
    if (contact.chatType === ChatType.GROUP) {
        return pinnedItem(contact, "group");
    }
    if (contact.chatType === ChatType.C2C) {
        return pinnedItem(contact, "friend");
    }
    return [];
}

/** 置顶字段实测为 topFlag（1 = 置顶，listener 载荷实录）；isTop 为兼容形态。 */
function isPinned(contact: RecentContact): boolean {
    return contact.isTop === true || contact.topFlag === 1;
}

/** 单条置顶项组装（peerUin 为 peer_pin_change 播种键，可能缺省）。 */
function pinnedItem(contact: RecentContact, scene: "friend" | "group"): PinnedContact[] {
    const peerUin =
        typeof contact.peerUin === "string" && contact.peerUin !== ""
            ? { peerUin: contact.peerUin }
            : {};
    return [{ peerUid: contact.peerUid, ...peerUin, scene }];
}
