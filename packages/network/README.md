# @napuketto/network

Napuketto 协议无关传输层（ADR-002）：提供 HTTP server/client、WebSocket server/client、SSE 与泛型广播总线。

## 导出概览

- 服务端与客户端：`HttpServer`、`HttpClient`、`WsServer`、`WsClient`、`EventBroadcaster`
- SSE 与 WS 工具：`createSseResponse`、`SseClient`、`SseHandler`、`isWsOpen`、`sendWsText`、`WsSocket`
- 契约与常量：`TransportAdapter`、`RequestContext`、`AuthorizeHook`、`Respond`、`HttpRouteContext`、`RawRequestHook`、`WsUpgradeHook`、`ServerOptions`、`HttpServerOptions`、`HttpClientOptions`、`WsServerOptions`、`WsClientOptions`、`WsHeartbeatOptions`、`DEFAULT_MAX_BODY_BYTES`、`DEFAULT_MAX_PAYLOAD_BYTES`

## 约束

- 严禁 import 任何上层协议包或业务包（`adapter` / `kernel` / `media`）。
- 入站载荷类型为 `unknown`，事件发送保持泛型化，不处理任何协议语义。

## 文档索引

- [architecture.md](./docs/architecture.md) — ADR-002 协议无关边界、模块与导出清单、构建形态及测试布局
- [transports.md](./docs/transports.md) — HTTP 服务与出站队列、WebSocket 可靠性及 SSE 流生命周期
