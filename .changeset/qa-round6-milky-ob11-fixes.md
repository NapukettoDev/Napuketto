---
"@napuketto/adapter": patch
---

修复 Milky 合并转发段解析与索引登记、Milky 私聊己方消息好友昵称回退以及 OneBot 11 `get_credentials` Cookie 序列化问题：

- Milky：统一兼容 `multiForwardMsgElement` 与 `arkElement`（`com.tencent.multimsg`，`meta.detail.resid`），在收方向解码与 `MessageSeqIndex.record` 中提取并去重 `forward` 段与 `resId` 映射（保留 `fileName` 标题），修复 `get_message`、`get_history_messages` 返回空段及 `get_forwarded_messages` 返回 `-404` 的问题。
- Milky：为 `get_message` 与 `get_history_messages` 的好友会话补充 `friendCache` 实体回填，并在 `toMessageReceiveEvent` 兜底分支中禁止己方发出的私聊消息回退使用 `senderNickname` 作为 `friend.nickname`。
- OneBot 11：让 `get_credentials` 复用 `serializeCookies` 将 `cookies` 序列化为 `"k=v; ..."` 字符串返回，同时保持基于原始 `skey` 计算 `csrf_token`。
