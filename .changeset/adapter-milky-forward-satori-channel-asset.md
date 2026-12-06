---
"@napuketto/adapter": patch
---

修复 Milky 合并转发查询与转发索引登记、Satori 非法 `channel_id` HTTP 状态码映射以及不可导出本地物理路径泄露问题：

- Milky：`get_message` 与 `get_history_messages` 统一从 `RawMessage.multiForwardMsgElement` 提取 `forward` 段并同步向 `seqIndex` 登记转发定位信息，使查询或历史获得的 `forward_id` 可直接被 `get_forwarded_messages` 解析。
- Satori：校验 `channel_id` 为正整数 QQ 群号/UIN 并在 `resolvePeer` 保留底层 `INVALID_PARAM` 语义，确保 `message.create`、`message.get`、`message.list`、`message.delete`、`channel.get` 与 `reaction.*` 在非法频道 ID 下返回 `HTTP 400`，同时保留运行期异常 `HTTP 500`。
- Satori：在消息收方向翻译中，对不可发布为 `internal:` 且非 `http(s)://` 的本地物理路径省略 `src` 属性，避免向外部客户端泄露宿主机真实路径。
