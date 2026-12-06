/**
 * kurobridge 协议适配器（kurobridge-ws 1.0.0）
 * 公共面：协议 schema + 配置 schema + 连接层 + 适配器。
 */

export type {
    KurobridgeAdapterOptions,
    KurobridgeConnFace,
    KurobridgeMsgApi,
    ReceiveLogFilterHolder,
} from "./adapter.js";
export { NapukettoKurobridgeAdapter } from "./adapter.js";
export type { KurobridgeConfig } from "./config.js";
export { kurobridgeConfigDefaults, kurobridgeConfigSchema } from "./config.js";
export type {
    ConnectionEndedReason,
    KurobridgeConnectionOptions,
    KurobridgeHello,
    KurobridgeLogger,
    ServerEventMessage,
} from "./connection.js";
export { KurobridgeConnection } from "./connection.js";
export type {
    AdvancementBody,
    BanBody,
    BindingsUpdatedBody,
    CommandBody,
    CommandFrame,
    CommandResultBody,
    DeathBody,
    GameChatBody,
    HelloAckBody,
    HelloBody,
    JoinBody,
    KickBody,
    LeaveBody,
    PlatformChatBody,
    QueryResultBody,
    ServerStartBody,
    ServerStopBody,
    ServerSwitchBody,
    StatusBody,
    SystemBroadcastBody,
    WsCommandResultBody,
} from "./schema.js";
export {
    advancementFrame,
    banFrame,
    bindingsUpdatedFrame,
    broadcastFrame,
    commandFrame,
    commandResultFrame,
    deathFrame,
    encodeFrame,
    gameChatFrame,
    helloAckFrame,
    helloFrame,
    isProtocolVersionCompatible,
    joinFrame,
    kickFrame,
    leaveFrame,
    PROTOCOL_NAME,
    PROTOCOL_VERSION,
    pingFrame,
    platformChatFrame,
    pongFrame,
    queryFrame,
    queryResultFrame,
    serverStartFrame,
    serverStopFrame,
    serverSwitchFrame,
    statusFrame,
    WS_SUBPROTOCOL,
    wireFrameSchema,
} from "./schema.js";
export {
    degradeElements,
    degradeMessage,
    MAX_GROUP_TEXT_LENGTH,
    renderCommandResult,
    renderDeathText,
    renderPunishmentText,
    renderTemplate,
    resolveSenderName,
    truncateForGroup,
} from "./translate.js";
