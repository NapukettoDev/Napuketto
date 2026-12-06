/**
 * Satori 频道动作：channel.get / channel.list
 * （channel.create / update / delete / mute：QQ 不支持 → 501，见 registry）
 */
import { ChatType, errorMessage } from "@napuketto/kernel";
import { z } from "zod";
import type { SatoriApi } from "../api/satori-api.js";
import { toChannelById } from "../helper/index.js";
import type { Channel, List } from "../types/index.js";
import { channelIdSchema, defineSatoriAction, type SatoriActionHandler } from "./base-action.js";

/** 动作依赖（Pick<SatoriApi> 视图）。 */
export type ChannelActionDeps = Pick<SatoriApi, "resolvePeer" | "groupCache" | "logger">;

/** 频道动作工厂（channel.get / channel.list）。 */
export function createChannelActions(deps: ChannelActionDeps): SatoriActionHandler[] {
    return [
        defineSatoriAction({
            name: "channel.get",
            schema: z.object({ channel_id: channelIdSchema }),
            // 获取频道（群聊 = 群号频道；私聊 = uin 频道）
            handle: async (payload): Promise<Channel> => {
                const { channel_id: channelId } = payload;
                const peer = await deps.resolvePeer(channelId);
                if (peer.chatType !== ChatType.GROUP) {
                    return toChannelById(channelId, false);
                }
                const group = deps.groupCache
                    ?.listGroups()
                    .find(({ groupCode }) => groupCode === channelId);
                const name =
                    group?.groupName ??
                    (
                        await deps.groupCache?.getGroupDetail(channelId).catch((err) => {
                            deps.logger?.debug(
                                { error: errorMessage(err) },
                                "satori: 群频道名称不可用",
                            );
                            return undefined;
                        })
                    )?.groupName;
                return toChannelById(channelId, true, name);
            },
        }),
        defineSatoriAction({
            name: "channel.list",
            schema: z.object({
                guild_id: z.string(),
                next: z.string().optional(),
            }),
            // 获取群组频道列表（QQ：群组与群聊频道重合 → 单元素列表）
            handle: async (payload): Promise<List<Channel>> => {
                const { guild_id: guildId } = payload;
                // 校验群存在（不存在抛 NOT_FOUND）
                const detail = await deps.groupCache?.getGroupDetail(guildId);
                const name = detail?.groupName;
                return {
                    data: [toChannelById(guildId, true, name)],
                };
            },
        }),
    ];
}
