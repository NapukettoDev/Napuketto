---
"@napuketto/adapter": patch
"@napuketto/cli": patch
---

- KuroBot 协议切换为直接依赖 `@kuro-bridge/protocol@^0.5.0`，移除本地手写镜像 schema。
- 支持 0.5.0 协议新增的 `command_result` 长输出流式分段回传、在线玩家列表缓存（`status.players` / `query("players")`）、`advancement` / `kick` / `ban` / `broadcast` / `server_switch` / `server_start` / `server_stop` 事件与多服标识模板占位符，并同步更新 CLI 配置模板。
