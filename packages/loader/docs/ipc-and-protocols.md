# @napuketto/loader IPC 协议、登录控制与装配守卫

> 本页说明 `NAPUKETTO_IPC=1` 行协议、OB11 IPC 容器桥、登录控制、协议装配隔离及编译期构造守卫。
> 面向 `@napuketto/loader` 与 Koishi 适配器贡献者；源码位置 `packages/loader/src/host/ipc/`、`auth/`、`protocols/`。

## IPC 模式（`NAPUKETTO_IPC=1`）

- **行协议与流控**：`stdout` 专用于 JSON 行协议 `{v, type, id?, payload}`（`v = 1`，kernel console 日志关闭），`stdin` 接收 `action` / `control` / `ping`；物理行上限 16 MiB（收齐整行再解码 UTF-8，超长行丢弃至下一 LF，EOF 未结束尾帧不调度）。最多 256 个在途动作，超限以原请求 ID 回 `IPC_BUSY`（`ping` 与 `control` 不占名额）。编码统一经 `encodeIpcMessage`（`toJsonSafe` 处理 `Map`/`Set`/环引用）。心跳 15s，`stdout` 关闭、写失败或发送队列超 32 MiB 时关停。
- **消息类型与就绪门控**：`status`（`booting` / `dlopening` / `logging` / `sessioning` / `ready` / `failed`，`ready` 携带 `selfInfo: {uin, uid, nick}`）、`login`、`qr`、`event`、`result`、`log`、`ping`/`pong`、`action`、`control`（`stop`/`restart`/`login`/`status`）。宿主先完成动作挂载、写出 `status(ready)`，随后才允许发出 `event`。
- **稳定业务与诊断动作**：
  - `login.getSelf` / `login.refreshQr`、`msg.addReaction`（委托 `MsgApi.setMsgEmojiLikeById`）、`group.respondToRequest`（对应 `Group/onRequest` 的 `IpcGroupRequestSchema`）与 `friend.getFriendList`（返回 `IpcFriendSchema[]`，`uin` 可空）。
  - `diag.*`（6 个反射调用 + `diag.richMediaTmpPaths`）默认关闭，仅 `NAPUKETTO_DIAG=1`（或 `diagnostics: true`）注册，按目标方法 allowlist 与参数上限执行。
- **OB11 容器桥（`host/ipc/ob11-bridge.ts`）**：注入 `NAPUKETTO_ADAPTER_ENTRY` 与 `NAPUKETTO_NETWORK_ENTRY` 时动态 import adapter 子路径，提取当前账号 `onebot11.media`（默认 `public-only`）并校验 `media.localMediaRoots` 与 `media.messageBudget`，调 `subscribeOnly()` 挂载动作与 `sendEvent("ob11", post_type, [event])`（不启网络传输）。配置错误按 78 退出，其余装配失败时撤销订阅并降级为纯 kernel 动作面。

## 登录控制

```text
logging ──采纳登录──→ assembling ──装配成功──→ ready
     └────── 任一失败路径 ──────→ aborted（进程将退出）
```

- `control login` 通过 `status(failed)` 的 `LOGIN_RESTART_REQUIRED` 请求父进程重启。父进程须等待旧宿主退出，再应用请求里的账号或扫码选项，避免并发使用原生会话。已有扫码页面可通过 `login.refreshQr` 刷新当前二维码。
- 清理顺序（集中于 `assembly-lifecycle.ts`）：OB11 桥 `stop` → `services.stopAdapters()` → `attachIpcServices` `stop` → `services.dispose()`（`"protocols"` 先于 `"services"`，异步装配完成时若已关停则立即回滚）。重装配失败发送 `status(failed)` 并退出 `1`。

## 协议装配与编译期守卫

- **首批事件**：装配缓存订阅、协议适配器与 IPC 转发后再注册原生桥。IPC 在 `sessioning` 期间最多暂存 128 帧、合计 16 MiB，成功写出 `ready` 后顺序发布；失败清空暂存，超限丢弃余下装配期事件。每代装配在消费者就绪后上报一次在线状态，触发的实时消息经已挂载的消费者接收。
- **按账号加载网络协议**：非 IPC 宿主只导入当前账号下非空协议段对应的 adapter 子路径。缺少 `onebot11` 或段为空时，跳过 OB11 的动作注册、媒体缓存、事件订阅和心跳。只要段中有字段，即使传输数组为空，也要加载并校验。所有协议段均为空时，跳过 network 和 adapter 的导入。
- **一协议一广播器**：OB11 / Satori / Milky 各自实例化 `EventBroadcaster`，KuroBridge 无广播器。所有所需模块导入成功后才启动适配器，启动失败时回收已装配的实例。
- **编译期构造入参守卫（`tests/host/runtime/protocol-types.test-d.ts`）**：`runtime/protocol-types.ts` 中的 `*AdapterOptionsLike` 逐字段镜像 adapter 选项（不用 `Record<string, unknown>` 逃生舱，也不静态 `import type` 含 `private` 成员的 kernel/adapter 类型）。类型测试直接对齐 adapter 源码类型，随根 `pnpm check`（`tsc --noEmit`）四向校验导出键、选项键、必填项与原始类型兼容。

## 配置快照与兼容性

宿主在登录前读取一次配置，日志和两种协议入口共用。按实际登录 UIN 精确匹配账号。配置中找不到该账号、段类型错误、解析或显式读取失败均为配置错误。IPC 动作桥独立于网络协议段，账号缺少 OB11 段或独立 IPC 宿主未指定配置且没有默认文件时，仍可使用默认媒体策略挂载动作和事件。公开 IPC schema 和解码器保留 log 帧供下游消费，宿主无需专用日志发送入口。
