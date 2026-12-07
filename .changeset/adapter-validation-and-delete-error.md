---
"@napuketto/adapter": patch
---

修复 Satori 与 OneBot 11 参数校验与错误映射问题：

- Satori `message.create` 拦截空 `content` 及解析后无有效元素的情况，直接返回 HTTP 400 而不再触发 `sendMsg` 超时
- Satori `message.delete` 拦截空 `message_id`（返回 HTTP 400），并在撤回不存在消息时与 `message.get` 保持一致返回 HTTP 404
- OneBot 11 群查询、群管理、好友与消息动作统一将 `group_id` / `user_id` 校验收紧为正整数，拦截 `0` 与负数返回 `retcode: 400`
