---
"@napuketto/kernel": patch
"@napuketto/adapter": patch
---

修复 QQNT 入站引用消息 `replayMsgId` 为占位 `"0"` 导致 OB11 `reply` 段 `id` 恒为 `"0"` 及 `get_msg(0)` 失败的问题：kernel 按 `replayMsgId` → `sourceMsgIdInRecords` → `records` 顺序提取真实 `msgId` 并保留 `msgSeq`；OB11 边界对有效引用幂等分配 `MessageUnique` ID 并支持按 `msgSeq` 近段历史兜底反查，彻底无法解析时跳过 `reply` 段而不再下发 `"0"`。
