# @napuketto/kernel

Napuketto 核心运行时内核——**全仓唯一原生交互层**。

直接 `process.dlopen` 加载 `wrapper.node`，把 QQ NT 内部 C++ 服务封装成语义化 API、类型化事件通道与只读缓存。

## 能力概览

- **加载与引导**：wrapper 探测、版本解析、`prepareSelfHost`、session 激活（`initAndStartSession` / `waitSessionReady`）
- **登录**：快速登录（历史账号）/ 二维码扫码，含超时与网络重试
- **业务 API**：消息 / 群 / 群通知 / 好友 / 票据 / 富媒体 / 资料 / 资料卡点赞 / Web API / 闪传
- **事件与缓存**：类型化事件总线（`NTEventChannel`）、`GroupCache`、`BuddyCache`、`EssenceListSync`
- **基础设施**：类型化错误（`KernelError` / `ConfigError`）、路径装配、`pino` 日志脱敏、TOML/JSON 配置（`ConfigBase`）

## 约束

- 全仓唯一允许触碰 `wrapper.node`、`process.dlopen` 与注册原生 listener 的包；无任何内部 `@napuketto/*` 依赖。
- 无全局单例——logger / cache / event-channel 等实例均由 `CoreContext` 与装配层持有。

## 文档索引

- [architecture.md](./docs/architecture.md) — Flat 5-Tier 分层、Fallow 边界、装配数据流、跨包契约与不变量
- [native-and-bridge.md](./docs/native-and-bridge.md) — 原生加载、平台参数、事件桥、`NTEventChannel`、运行时探测与跨平台空值契约
- [apis.md](./docs/apis.md) — 业务 API、`KernelError` 语义、`sendMessage` 确认、表态与群请求身份
- [media-and-flash.md](./docs/media-and-flash.md) — 图片/视频/ARK 收发、入站图路径防御、引用解析与闪传文件通道
- [session-lifecycle.md](./docs/session-lifecycle.md) — 登录超时兜底、二维码交付生命周期与 session 启动序
- [cache-and-config.md](./docs/cache-and-config.md) — 群/好友/精华缓存同步、`ConfigBase` 原子保存与日志凭据脱敏
- [evidence/probes.md](./docs/evidence/probes.md) — 进程内探针、IPC 诊断与 listener 录制器命令
- [evidence/elements-and-files.md](./docs/evidence/elements-and-files.md) — 原生元素字段样本、枚举错误码与文件通道实测矩阵
