---
"@napuketto/loader": patch
"@napuketto/cli": patch
---

CLI 校验配置时仅加载非空协议段对应的模块。普通宿主在账号未配置 OneBot 11 或仅配置空表时跳过加载，避免无用的事件订阅、媒体缓存和心跳。IPC 动作桥仍可在没有 OneBot 11 配置时使用。
