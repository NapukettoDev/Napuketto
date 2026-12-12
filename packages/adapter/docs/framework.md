# @napuketto/adapter 框架层与跨包契约

> 本页说明 `@napuketto/adapter` 的目录可见性分层、`BaseProtocolAdapter`、`ActionRegistry`、`runAction`、Token 鉴权与跨包契约。
> 面向 `@napuketto/adapter` 及消费方贡献者；公开入口 `packages/adapter/src/framework/index.ts`（导出为 `./core`）。

运行时和构建统一使用 Node.js 24.11.0 及以上版本，见[运行链路](../../../docs/architecture/runtime.md#nodejs-版本契约)。

## 目录分层与可见性

| 目录 | 可见性 | 职责 | 依赖约束 |
|---|---|---|---|
| `src/framework/` | **公开**：`exports["./core"]` | `BaseProtocolAdapter` / `ActionRegistry` / `runAction` / `ConfigBase`（及兼容别名 `ProtocolConfig`） / `resolveProtocolConfig` / `createTokenAuthorize` / `matchTokenCredential` / `BEARER_PREFIX` / `createServerSchema` | 只依赖 kernel / network；禁止依赖 `internal/` 与任何协议目录 |
| `src/<protocol>/` | 公开：各自子路径 | 协议信封、事件翻译、动作声明、传输装配 | 可依赖 `framework/` + `internal/`；协议之间互不依赖 |
| `src/internal/domain/` | 包内私有 | NTQQ 数据语义与边界桥接：sysmsg 解码、uid↔uin、grayTip、essence 字段提取、raw-message 归一、发送侧媒体准备 | 可依赖 `internal/infra/` 与 `@napuketto/media`；无 barrel |
| `src/internal/infra/` | 包内私有 | 运行期横切件：日志截断、校准 logger 面、`outbound-open`、本地媒体授权与 `MediaCache` | 叶子层，不依赖 `domain/` 与 `framework/` |

- **可见性轴优先**：公开契约（`framework/`）与包内实现（`internal/`）物理分开，`internal/` 下不放任何 `index.ts`。Fallow `boundaries`（`.fallowrc.jsonc`）禁止 `framework/**` import `internal/**`。
- **源码名与产物名对应**：`src/framework/index.ts` 构建为 `dist/core/index.mjs`（公开子路径 `@napuketto/adapter/core`）；协议目录内不设单模块转发 barrel。

## 统一模型与生命周期

- **内部模型**：消息以 kernel `CanonicalElement` 为内部模型，动作统一为 `{ name, schema, handle }` 声明式对象；事件保留各协议原生结构，不引入第二套内部事件抽象。
- **`BaseProtocolAdapter<TConfig>`**（`src/framework/base-protocol-adapter.ts`）按调用顺序串行执行 `start()`、`reload()`、`stop()`，包含读取配置所花的时间。相邻并发启动或停止共享结果，每次重载单独读配置。仅运行中可重载，读取失败保留旧服务。随后入队的停止会等重载结束并关闭当前资源。
- **失败回收**：启动或重建钩子失败时，在所有并行打开完成后调用幂等的 `onStop`，退订、取消重连与计时器、注销广播并等待所有传输关闭。调用者收到原始错误。回收成功回到已停止，可再次启动。回收失败保留资源句柄并进入待清理状态，后续停止或启动先重试清理，禁止直接重载。各协议只注销自己注册到 `EventBroadcaster` 的传输。
- **装配边界**：在传输集合交给适配器之前，注册失败由装配函数撤销本批注册。每次订阅返回的退订函数立即保存，后续订阅失败时也能回收已取得的订阅。
- **配置边界**：复用 kernel `ConfigBase`（TOML/JSON 读写 + `seed` 内存初值），协议 schema 归各协议目录（ADR-012）。`ProtocolConfigInput` 只接受 `ConfigBase<T>` / `Partial<T>` / `undefined`，不设 `Record<string, unknown>` 逃生舱。
- **动作执行内核 `runAction`**（`src/framework/action-kernel.ts`）：`safeParse` → 执行 → `isKernelError` 统一判别映射（ADR-017），校验失败码（OB11 `400/1400`、Milky `-400`、Satori `400`）、结果包装与 `passthrough` 全部参数化；非 `KernelError` 一律落映射表 `UNKNOWN` 兜底。`ActionRegistry` 按名分发，未知动作 `404`。
- OB11、Satori 的 HTTP / WS 与 Milky 的监听端口必须为 0 到 65535 的整数。0 交给系统分配，配置校验和运行期使用同一 schema。
- **Token 鉴权原语**（`src/framework/auth.ts`）：`matchTokenCredential` 参数化 Bearer 头、可选裸 `authorization` 头（OB11 兼容）与可选 `?access_token=` 查询参数；`createTokenAuthorize` 在 token 为空时返回 `undefined`。凭据统一经 `tokenEquals`（UTF-16LE SHA-256 摘要后 `timingSafeEqual`）。非回环监听拒绝缺失、空白和占位 token。
- **协调层分层**：协议协调拆为 `adapter.ts`（装配/启停）、`event-pipeline.ts`（纯订阅接线）、`inbound/`（事件域处理）与 `enrichment.ts`（边界异步查询），保证翻译函数为纯函数（ADR-008）。

## 跨包契约与不变量

- **kernel（只消费）**：调用 `MsgApi` / `GroupApi` / `WebApi` / `RichMediaApi` / `RecentContactApi` / `FlashTransferApi` 等语义 API，订阅类型化事件通道，读取 `GroupCache` / `BuddyCache` 及 `EssenceListSync`（ADR-028）。严禁 `dlopen`、触碰 `wrapper.node` 或注册原生 listener。
- **network（只消费）**：`EventBroadcaster`、`TransportAdapter`、`HttpServer`、`WsServer`、`HttpClient`、`WsClient`、`createSseResponse`、`isWsOpen`。
- **media（只消费）**：`encodePcmToSilk` / `transcodeVideo` / `extractVideoFrame` / `getVideoInfo` / `downloadPublicUrl` / `downloadUrl` / `inferExtension` / `detectFileType`。
- **协议隔离与历史拦截**：一协议一 `EventBroadcaster`，互不串台；`subscribeRawMessages` 统一按订阅时刻（−`STARTUP_GRACE_SEC` 5s 容差）拦截登录/重连全量重放的历史消息，`msgTime` 缺失或非法（归一为 0）时放行。
- **fail-soft 留痕**：kernel API 调用失败（uid↔uin、群缓存、媒体下载）记 `warn`，纯解析兜底记 `debug`；测试桩统一经 `tests/internal/stub.ts` 强类型工厂构造。
