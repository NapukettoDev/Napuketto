# @napuketto/adapter

Napuketto 协议适配器容器（ADR-013）：`framework` 骨架 + OneBot 11 / Satori / KuroBridge / Milky 四个协议目录。

## 导出入口

- `@napuketto/adapter` — 根入口（汇总导出 framework 原语、`ProtocolMediaConfig`、各协议 Adapter/Config/Schema 与 OB11 `Ob11MessageMedia*` 类型）
- `@napuketto/adapter/core` — 框架层（`BaseProtocolAdapter`、`ActionRegistry`、`runAction`、`ConfigBase`、鉴权原语）
- `@napuketto/adapter/onebot11` — OneBot 11 实现
- `@napuketto/adapter/satori` — Satori 实现
- `@napuketto/adapter/kurobridge` — KuroBridge 实现
- `@napuketto/adapter/milky` — Milky 实现

## 约束

- 只认识 `@napuketto/kernel` 的语义化 API / 事件通道 / 缓存，不认识原生层（`wrapper.node`）。
- 传输原语复用 `@napuketto/network`，媒体处理与下载复用 `@napuketto/media`；各协议目录彼此隔离。

## 文档索引

- [framework.md](./docs/framework.md) — 目录可见性分层、适配器骨架、动作执行内核、鉴权与跨包契约
- [media-and-cache.md](./docs/media-and-cache.md) — 媒体出站策略、本地媒体根授权、`MediaCache` 租约回收、OB11 预算与闪传降级
- [message-pipeline.md](./docs/message-pipeline.md) — 消息段双向转换管线、`sysmsg` 解码识别与跨协议共享域原语
- [protocols-impl.md](./docs/protocols-impl.md) — 四协议内部实现机制（OB11 / Satori / KuroBridge / Milky）
- [evidence/probes.md](./docs/evidence/probes.md) — `sysmsg` 与协议对照探针命令、实机字段校准样本
- [evidence/media-and-requests.md](./docs/evidence/media-and-requests.md) — 媒体隔离、缓存生命周期与群请求/分页实测边界
