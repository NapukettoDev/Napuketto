---
"@napuketto/kernel": patch
---

修复 `TicketApi` 解析单跳 `Set-Cookie` 头时末尾同名空值清空占位覆盖同跳非空票据（`p_uin`、`p_skey`、`pt4_token`）的问题。
