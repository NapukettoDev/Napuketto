---
"@napuketto/kernel": patch
---

修复 `TicketApi.getCookies` 跳转重定向未累积 `p_skey`/`p_uin` 以及 `WebApi.getEssenceMsgList` 首屏失败静默返回空列表的问题：

- `TicketApi.fetchJumpCookies`：支持跟随最多 5 跳的 3xx `Location` 重定向（仅限 `https://*.qq.com` 白名单），跨跳携带前序 Cookie 并累积合并 `set-cookie`（避免尾部清空占位覆盖已获取的 `p_skey`/`p_uin`）。
- `WebApi.getEssenceMsgList`：保留 `page > 0` 分页降级返回已拉取项的既有契约，当首页（`page === 0`）出现非 2xx HTTP 或非 0 `retcode` 时抛出携带状态码或 `retcode`/`retmsg` 的 `KernelError`，并在缺少 `skey` 时回退使用 `p_skey` 计算 `bkn`。
