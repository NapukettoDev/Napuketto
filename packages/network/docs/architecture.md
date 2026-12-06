# @napuketto/network 架构与模块清单

> 本页说明 `@napuketto/network` 的协议无关边界（ADR-002）、模块与导出清单、构建导出形态及测试布局。
> 面向 `@napuketto/network` 贡献者；源码入口 `packages/network/src/index.ts`。

运行时和构建统一使用 Node.js 24.11.0 及以上版本，见[运行链路](../../../docs/architecture/runtime.md#nodejs-版本契约)。

## 包职责与架构边界（ADR-002）

ADR-002 否决了「传输层直接绑定 OB11 类型」：一旦把协议语义写进传输层，Satori
的路径路由、Milky 的同端口 WS 升级、KuroBridge 的子协议握手就会各自打补丁。

| 原语 | 实现 | 典型承载场景 |
| :--- | :--- | :--- |
| 反向 HTTP server（入站） | `http-server.ts` | OneBot 11 HTTP POST、Satori RPC 路径路由 |
| 正向 HTTP client（出站上报） | `http-client.ts` | 事件 HTTP 上报（fire-and-forget） |
| 反向 WS server（入站） | `ws-server.ts` | OneBot 11 正向 WS、Satori WS |
| 正向 WS client（出站连接） | `ws-client.ts` | OneBot 11 反向 WS、Satori 反向 WS |
| SSE 事件流原语 | `sse.ts` | Milky `/event` 的 `text/event-stream` 推送 |
| 泛型广播总线 | `broadcaster.ts` | 把一条事件广播给全部已注册传输适配器 |

红线约束（与 [架构总览](../../../docs/architecture/overview.md) 一致）：

- **严禁 import 任何上层协议包**：本包不得出现 `@napuketto/adapter`、`@napuketto/kernel`、`@napuketto/media` 的导入，也不得出现任何协议目录或类型。运行时依赖只有 `hono`、`@hono/node-server`、`ws`。
- **事件类型全部泛型化**：`TransportAdapter.send<T>(payload: T)`、`EventBroadcaster.emit<T>`；入站载荷类型是 `unknown`，收窄由协议层完成。
- **协议差异用注入点表达**：`onRequest`（单入口）、`onPathRequest`（按 path/method 分发）、`onRawRequest`（短路返回 `Response`）、`onUpgrade`（同端口 WS 升级交接）、`authorize`（鉴权钩子）。`onUpgrade` 同步选择 `accept` 或 `reject`，只采纳第一次选择，无决定回 404，决策异常回 500，关停中回 503。请求构造、路由或鉴权抛错时返回固定错误响应，避免框架默认日志输出请求输入。
- **依赖方向**：`kernel` / `media` / `network` 三个底层包互不依赖；本包被 `packages/adapter` 与 `apps/cli` 消费。
- **WS 连接类型收敛**：`types.ts` 导出 `WsSocket`、`isWsOpen()` 和 `sendWsText()`，上层不需要在 `dependencies` 声明 `ws`。
- **入帧 UTF-8 强校验与零原生插件**：`WsClient`、`WsServer` 与 `HttpServer` 同端口升级显式设置 `skipUTF8Validation: false`，且刻意不安装 `bufferutil` / `utf-8-validate`。
- **ADR-021 补充边界**：KuroBridge 的子协议握手、应用层心跳、close-code 感知退避属于协议语义，在 adapter 内自建连接层，不下沉本包。
- **无全局状态**：不读配置文件、不持有进程生命周期、`host` / `port` / `timeoutMs` 全部由调用方传入。

## 核心抽象与实现清单

| 文件 | 导出 | 职责 |
| :--- | :--- | :--- |
| `src/types.ts` | `TransportAdapter`、`RequestContext`、`AuthorizeHook`、`Respond`、`HttpRouteContext`、`RawRequestHook`、`WsUpgradeHook`、`WsSocket`、`isWsOpen`、`ServerOptions`、`HttpServerOptions`、`HttpClientOptions`、`WsServerOptions`、`WsClientOptions`、`WsHeartbeatOptions`、`DEFAULT_MAX_BODY_BYTES`、`DEFAULT_MAX_PAYLOAD_BYTES` | 核心契约。`TransportAdapter` 是四类传输的统一面（`send` / `open` / `close` / 可选 `onRequest`），`EventBroadcaster` 只依赖它；`Respond(res, status?)` 的 `status` 仅 HTTP 侧使用 |
| `src/http-server.ts` | `HttpServer` | 基于 `hono` + `@hono/node-server` 的反向 server。处理链：`authorize` → `onRawRequest` → JSON 解析 → `onPathRequest` / `onRequest` → `respond`；`onUpgrade` 实现 SSE 与 WS 同端口共存 |
| `src/http/` | — | 私有实现：`ws-upgrade.ts` 负责 Upgrade 决策与握手交接，`request-dispatcher.ts` 负责 JSON 响应、请求超时、客户端断开和服务端关停的单次结算 |
| `src/server-lifecycle.ts` | — | 私有实现：服务 `open`/`close` 并发去重与状态机 |
| `src/http-client.ts` | `HttpClient` | 正向 HTTP 上报：`send` 同步提交，按实例串行 POST，失败和拒收经 `onError` 回报 |
| `src/ws-server.ts` | `WsServer` | 反向 WS server：消息经 `onRequest` 分发，`respond` 回同一客户端；升级前运行 `authorize`，失败回 HTTP 401 |
| `src/ws-client.ts` | `WsClient` | 正向 WS client：`open()` 成功 resolve / 失败 reject，断线后按 `reconnect` 策略重连，支持 `heartbeat` 与 `rejectUnauthorized: false` |
| `src/ws-flow.ts` | `sendWsText` | 对选定连接发送相同文本，逐连接执行缓冲上限；内部提供 ping/pong 判活 |
| `src/sse.ts` | `createSseResponse`、`SseClient`、`SseHandler` | 纯 HTTP 语义的 SSE 帧原语，不持有端口，由 `HttpServer.onRawRequest` 承接 |
| `src/broadcaster.ts` | `EventBroadcaster` | 泛型广播总线：`register` / `unregister` / `emit`，重复注册幂等 |
| `src/index.ts` | 上述全部 | 包门面（唯一构建入口）：只做 re-export，不含逻辑 |

## 构建与测试布局

- tsdown 从 `src/index.ts` 构建 `dist/index.mjs`，包级 `tsconfig.json` 开启 `isolatedDeclarations`，生成 `dist/index.d.mts`。
- `exports` 的 `types` 和 `default` 分别指向声明和 ESM 入口，CJS 消费方通过 Node.js 的 `require(esm)` 加载。
- `hono`、`@hono/node-server` 和 `ws` 通过 `dependencies` 安装，由 tsdown 保持 external。
- 单元测试统一放在 `packages/network/tests/`（包含 `broadcaster.test.ts`、`http-client.test.ts`、`http-server.test.ts`、`http-server-lifecycle.test.ts`、`http-server-stream.test.ts`、`sse.test.ts`、`ws-client.test.ts`、`ws-server.test.ts`），由根 `vitest.config.ts` 发现。
