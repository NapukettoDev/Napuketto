---
"@napuketto/adapter": minor
"@napuketto/loader": minor
"@napuketto/cli": minor
"create-napuketto": minor
---

将 KuroBot 协议目录、导出与配置字段全量更名为 KuroBridge（`./kurobridge`、`[accounts.kurobridge]`、`NapukettoKurobridgeAdapter`），移除外部 `@kuro-bridge/protocol` 依赖并在本地维护冻结的 `kurobridge-ws` 1.0.0 协议 schema。
