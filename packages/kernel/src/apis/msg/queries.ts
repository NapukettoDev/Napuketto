/**
 * 消息查询公共原语：MsgApi 门面、转发与语音子模块共用——原生 `{ result, msgList }`
 * 解包 → 业务消息数组。
 */
import type { NodeIKernelMsgService, Peer, RawMessage } from "../../types/index.js";
import { unwrapResult } from "../result.js";

/** 按 msgId 批量拉取消息（get_msg / 精华消息 / ptt 转文字共用）。 */
export async function fetchMsgsByMsgId(
    service: NodeIKernelMsgService,
    target: Peer,
    ids: string[],
): Promise<RawMessage[]> {
    if (ids.length === 0) {
        return [];
    }
    const raw = await service.getMsgsByMsgId(target, ids);
    unwrapResult("getMsgsByMsgId", raw);
    return raw.msgList ?? [];
}

/** 按 msgSeq 直查单条消息（超近段历史反查兜底；服务无此方法时返回 undefined）。 */
export async function fetchSingleMsg(
    service: NodeIKernelMsgService,
    target: Peer,
    msgSeq: string,
): Promise<RawMessage | undefined> {
    if (service.getSingleMsg === undefined) {
        return undefined;
    }
    const raw = await service.getSingleMsg(target, msgSeq);
    unwrapResult("getSingleMsg", raw);
    return raw.msgList?.[0];
}

/**
 * 拉取历史消息（msgId 为空从最新拉；count 条，统一归一化为新→旧降序）。
 * QQNT 9.9.37-54395 中 getMsgs 第 4 参 queryOrder=true 为向历史方向拉取且返回 msgSeq 升序。
 */
export async function fetchMessages(
    service: NodeIKernelMsgService,
    target: Peer,
    opts: { count: number; msgId?: string },
): Promise<RawMessage[]> {
    const raw = await service.getMsgs(target, opts.msgId ?? "", opts.count, true);
    unwrapResult("getMsgs", raw);
    const list = raw.msgList ?? [];
    if (list.length <= 1) {
        return list;
    }
    const firstSeq = Number(list[0]?.msgSeq);
    const lastSeq = Number(list.at(-1)?.msgSeq);
    if (Number.isFinite(firstSeq) && Number.isFinite(lastSeq) && firstSeq < lastSeq) {
        return [...list].reverse();
    }
    return list;
}
