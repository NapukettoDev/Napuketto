---
"@napuketto/kernel": patch
"@napuketto/adapter": patch
---

修复关闭收图补丁时群聊未缓存新图被降级为 `[图片不可用]` 的问题：

- `@napuketto/kernel`：补齐 `PicElement.transferStatus` 与图片原图 `downloadRichMedia` 契约，新增 `MsgApi.downloadImage` / `MsgApi.ensureMessageImages`（含并发去重与文件完整度校验），并在 `MsgBridge` 收到缺失本地文件且无完整 URL 的入站图片时主动触发原图下载并将主动宽限上限放宽至 6 秒。
- `@napuketto/adapter`：为 OneBot 11 的 `get_image` 与 `get_msg` 增加原生图片按需下载兜底，并在导出后校验图片类型。
