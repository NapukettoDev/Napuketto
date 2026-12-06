/**
 * kurobridge inbound 服务端帧域：服务端帧 → 模板渲染回群文本、status 快照缓存、
 * 绑定集维护（bindings_updated / query_result）、command_result 关联回发群。
 * 共享状态在 session.ts。
 */
import { ChatType, errorMessage } from "@napuketto/kernel";
import type { KurobridgeConfig } from "../config.js";
import type { KurobridgeConnectionOptions, ServerEventMessage } from "../connection.js";
import type { KurobridgeSession } from "../session.js";
import {
    renderCommandResult,
    renderDeathText,
    renderPunishmentText,
    renderTemplate,
    truncateForGroup,
} from "../translate.js";
import type { KurobridgeMsgApi } from "../types.js";

export interface KurobridgeServerFrameDeps {
    msgApi: KurobridgeMsgApi;
    requireConfig: () => KurobridgeConfig;
    session: KurobridgeSession;
    logger?: KurobridgeConnectionOptions["logger"] | undefined;
}

export class KurobridgeServerFrameHandler {
    private readonly msgApi: KurobridgeMsgApi;
    private readonly requireConfig: () => KurobridgeConfig;
    private readonly session: KurobridgeSession;
    private readonly log: KurobridgeConnectionOptions["logger"];

    constructor(deps: KurobridgeServerFrameDeps) {
        this.msgApi = deps.msgApi;
        this.requireConfig = deps.requireConfig;
        this.session = deps.session;
        this.log = deps.logger;
    }

    /** 服务端帧分发（未知事件帧忽略，连接层已滤）。 */
    handle(msg: ServerEventMessage): void {
        switch (msg.type) {
            case "pong": // 心跳响应不需要处理（收不到就等服务端 1001 关闭走重连）
                return;
            case "chat":
                this.sendToGroup(
                    msg.body.channel,
                    truncateForGroup(
                        renderTemplate(this.requireConfig().chatTemplate, {
                            player: msg.body.playerName,
                            content: msg.body.content,
                            serverId: msg.body.serverId,
                            serverName: msg.body.serverName,
                        }),
                    ),
                );
                return;
            case "join":
            case "leave": {
                const config = this.requireConfig();
                const template = msg.type === "join" ? config.joinTemplate : config.leaveTemplate;
                this.sendToGroup(
                    msg.body.channel,
                    truncateForGroup(
                        renderTemplate(template, {
                            player: msg.body.playerName,
                            serverId: msg.body.serverId,
                            serverName: msg.body.serverName,
                        }),
                    ),
                );
                return;
            }
            case "death":
                this.sendToGroup(
                    msg.body.channel,
                    truncateForGroup(
                        renderDeathText(
                            this.requireConfig().deathTemplate,
                            msg.body.playerName,
                            msg.body.message,
                            { serverId: msg.body.serverId, serverName: msg.body.serverName },
                        ),
                    ),
                );
                return;
            case "advancement":
                this.sendToGroup(
                    msg.body.channel,
                    truncateForGroup(
                        renderTemplate(this.requireConfig().advancementTemplate, {
                            player: msg.body.playerName,
                            title: msg.body.title,
                            serverId: msg.body.serverId,
                            serverName: msg.body.serverName,
                        }),
                    ),
                );
                return;
            case "kick":
            case "ban": {
                const config = this.requireConfig();
                const template = msg.type === "kick" ? config.kickTemplate : config.banTemplate;
                this.sendToGroup(
                    msg.body.channel,
                    truncateForGroup(
                        renderPunishmentText(template, msg.body.playerName, msg.body.reason, {
                            operator: msg.body.operator,
                            serverId: msg.body.serverId,
                            serverName: msg.body.serverName,
                        }),
                    ),
                );
                return;
            }
            case "broadcast":
                this.sendToGroup(
                    msg.body.channel,
                    truncateForGroup(
                        renderTemplate(this.requireConfig().broadcastTemplate, {
                            content: msg.body.content,
                            source: msg.body.source,
                            level: msg.body.level,
                            serverId: msg.body.serverId,
                            serverName: msg.body.serverName,
                        }),
                    ),
                );
                return;
            case "server_switch":
                this.sendToGroup(
                    msg.body.channel,
                    truncateForGroup(
                        renderTemplate(this.requireConfig().serverSwitchTemplate, {
                            player: msg.body.playerName,
                            fromServer: msg.body.fromServer,
                            toServer: msg.body.toServer,
                            serverId: msg.body.serverId,
                            serverName: msg.body.serverName,
                        }),
                    ),
                );
                return;
            case "server_start":
            case "server_stop":
                this.handleServerLifecycle(msg.type, msg.body);
                return;
            case "status":
                this.session.applyStatus(msg.body); // 仅缓存不发群（防刷屏）
                return;
            case "bindings_updated":
                this.session.applyBindings(msg.body.channelBindings);
                this.log?.info({ bindings: msg.body.channelBindings }, "kurobridge: 绑定表已更新");
                return;
            case "command_result": {
                const resolved = this.session.consumeCommandResult(msg.id, msg.body);
                if (resolved.status === "missing") {
                    this.log?.warn({ id: msg.id }, "kurobridge: command_result 无对应请求，丢弃");
                    return;
                }
                if (resolved.status === "buffering") {
                    this.log?.debug({ id: msg.id }, "kurobridge: command_result 分片已缓冲");
                    return;
                }
                this.sendToGroup(
                    resolved.channel,
                    truncateForGroup(renderCommandResult(resolved.body)),
                );
                return;
            }
            case "query_result":
                this.session.applyQueryResult(msg.id, msg.body);
                return;
        }
    }

    /** 全服生命周期事件：记 info 日志；配置了非空模板时向所有已绑定群广播。 */
    private handleServerLifecycle(
        type: "server_start" | "server_stop",
        body: { serverId?: string | undefined; serverName?: string | undefined },
    ): void {
        this.log?.info(
            { type, serverId: body.serverId, serverName: body.serverName },
            `kurobridge: 收到服务器生命周期事件 ${type}`,
        );
        const config = this.requireConfig();
        const template =
            type === "server_start" ? config.serverStartTemplate : config.serverStopTemplate;
        if (template === "") {
            return;
        }
        const text = truncateForGroup(
            renderTemplate(template, {
                serverId: body.serverId,
                serverName: body.serverName,
            }),
        );
        for (const channel of this.session.getBindings()) {
            this.sendToGroup(channel, text);
        }
    }

    /** 群文本发送（失败 error 日志不抛出——不影响连接与收链路）。 */
    private sendToGroup(channel: string, text: string): void {
        this.msgApi
            .sendMessage({ chatType: ChatType.GROUP, peerUid: channel }, [{ type: "text", text }])
            .then(() => {
                this.log?.debug({ channel }, "kurobridge: 群消息已发送");
            })
            .catch((err: unknown) => {
                this.log?.error({ channel, err: errorMessage(err) }, "kurobridge: 群消息发送失败");
            });
    }
}
