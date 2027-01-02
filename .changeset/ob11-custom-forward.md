---
"@napuketto/kernel": minor
"@napuketto/adapter": minor
---

支持 OneBot 11 通过 `node.data.content` 发送自定义合并转发：

- `@napuketto/kernel`：`MsgApi.sendForwardMessage` 新增可选 `SendForwardMessageOptions`（`senderShowNames`），按源消息下标透传至 `multiForwardMsgWithComment`。
- `@napuketto/adapter`：OneBot 11 `send_group_forward_msg` 与 `send_private_forward_msg` 在保留 `node.data.id` 引用方式的同时，支持纯自定义 `node.data.content`（消息段数组或 CQ 字符串，兼容 `user_id`/`nickname`/`uin`/`name`/`time` 字段）；通过官方 NAPI 临时消息法组装（优先经机器人自聊 C2C 中转，失败回退目标会话）并 best-effort 撤回临时消息。
