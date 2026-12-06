# @napuketto/loader IPC 协议、软重登与装配守卫

> 本页说明 `NAPUKETTO_IPC=1` 行协议、OB11 IPC 容器桥、软重登相位机、协议装配隔离及编译期构造守卫。
> 面向 `@napuketto/loader` 与 Koishi 适配器贡献者；源码位置 `packages/loader/src/host/ipc/`、`auth/`、`protocols/`。

## IPC 模式（`NAPUKETTO_IPC=1`）

- **行协议与流控**：`stdout` 专用于 JSON 行协议 `{v, type, id?, payload}`（`v = 1`，kernel console 日志关闭），`stdin` 接收 `action` / `control` / `ping`；物理行上限 16 MiB（收齐整行再解码 UTF-8，超长行丢弃至下一 LF，EOF 未结束尾帧不调度）。最多 256 个在途动作，超限以原请求 ID 回 `IPC_BUSY`（`ping` 与 `control` 不占名额）。编码统一经 `encodeIpcMessage`（`toJsonSafe` 处理 `Map`/`Set`/环引用）。心跳 15s，`stdout` 关闭、写失败或发送队列超 32 MiB 时关停。
- **消息类型与就绪门控**：`status`（`booting` / `dlopening` / `logging` / `sessioning` / `ready` / `failed`，`ready` 携带 `selfInfo: {uin, uid, nick}`）、`login`、`qr`、`event`、`result`、`log`、`ping`/`pong`、`action`、`control`（`stop`/`restart`/`login`/`status`）。初次引导与软重登均先完成动作挂载，再写出 `status(ready)`，随后才允许发出 `event`。
- **稳定业务与诊断动作**：
  - `login.getSelf` / `login.refreshQr`、`msg.addReaction`（委托 `MsgApi.setMsgEmojiLikeById`）、`group.respondToRequest`（对应 `Group/onRequest` 的 `IpcGroupRequestSchema`）与 `friend.getFriendList`（返回 `IpcFriendSchema[]`，`uin` 可空）。
  - `diag.*`（6 个反射调用 + `diag.richMediaTmpPaths`）默认关闭，仅 `NAPUKETTO_DIAG=1`（或 `diagnostics: true`）注册，按目标方法 allowlist 与参数上限执行。
- **OB11 容器桥（`host/ipc/ob11-bridge.ts`）**：注入 `NAPUKETTO_ADAPTER_ENTRY` 与 `NAPUKETTO_NETWORK_ENTRY` 时动态 import adapter 子路径，提取当前账号 `onebot11.media`（默认 `public-only`）并校验 `media.localMediaRoots` 与 `media.messageBudget`，调 `subscribeOnly()` 挂载动作与 `sendEvent("ob11", post_type, [event])`（不启网络传输）。装配失败时撤销订阅并降级为纯 kernel 动作面。

## 软重登相位机

```text
login-race ──竞速 settle──→ assembling ──装配成功──→ ready（软重登窗口）
     └────── 任一失败路径 ──────→ aborted（进程将退出）
```

- `login-race` 阶段收到 `control login` 成功结果时经 `preemptRef` 接管初始竞速；`ready` 阶段执行软重登，重装配后发布 `status(ready, selfInfo)` 与 `login(logged_in)`；`assembling` / `aborted` 阶段忽略新指令（互斥 `claim`/`release`）。
- 清理顺序（集中于 `assembly-lifecycle.ts`）：OB11 桥 `stop` → `services.stopAdapters()` → `attachIpcServices` `stop` → `services.dispose()`（`"protocols"` 先于 `"services"`，异步装配完成时若已关停则立即回滚）。重装配失败发送 `status(failed)` 并退出 `1`。

## 协议装配与编译期守卫

- **一协议一广播器**：`host/protocols/protocols.ts`（`startProtocols`）与 `assemble-ob11.ts` 为 OB11 / Satori / Milky 各自实例化 `EventBroadcaster`；KuroBridge 无广播器。可选协议按 `PROTOCOL_KEYS` 提取配置，段为空时不 `import` 对应 adapter 子路径（兑现 ADR-014）。
- **编译期构造入参守卫（`tests/host/runtime/protocol-types.test-d.ts`）**：`runtime/protocol-types.ts` 中的 `*AdapterOptionsLike` 逐字段镜像 adapter 选项（不用 `Record<string, unknown>` 逃生舱，也不静态 `import type` 含 `private` 成员的 kernel/adapter 类型）。类型测试直接对齐 adapter 源码类型，随根 `pnpm check`（`tsc --noEmit`）四向校验导出键、选项键、必填项与原始类型兼容。
