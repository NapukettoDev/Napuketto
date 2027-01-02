---
"@napuketto/adapter": patch
---

OneBot 11 入站引用消息优先复用同会话 `msgSeq` 索引并在未命中时按近段历史精确校准真实 `msgId`，修复引用 `replayMsgId` 漂移导致 `get_msg` 返回 `102` 的问题；同时统一放宽 `positiveIdSchema` 兼容可安全转换为正整数的纯十进制字符串 ID，修复字符串形态 `group_id` / `user_id` 触发 `1400` 的问题。
