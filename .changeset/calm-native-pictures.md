---
"@napuketto/cli": minor
"@napuketto/loader": minor
"@napuketto/kernel": patch
"@napuketto/adapter": minor
"@napuketto/media": patch
---

Windows 默认关闭原生收图补丁，仍兼容显式启用的旧配置。入站图片可使用原生提供的本地文件或完整链接，OneBot 11 按需下载并合并并发查询。图片不可用时保留消息并返回明确提示。
