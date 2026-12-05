---
"@napuketto/adapter": patch
"@napuketto/kernel": patch
"@napuketto/media": patch
"@napuketto/network": patch
---

修复 OneBot 11 HTTP 动作路由、群消息历史游标、空消息校验、提及 QQ 号和 Cookies 响应，兼容常见消息表情参数。媒体查询支持消息段文件标识和语音转码，无后缀的 HTTP 媒体可根据响应类型和文件头命名。传输层允许调用方按需接收空正文和查询参数，消息编解码保留原生提及的数字 QQ 号。
