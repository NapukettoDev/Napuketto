---
"@napuketto/adapter": patch
"@napuketto/network": patch
---

媒体清理失败保留已确认的消息结果并重试回收。分传输报告广播和 WebSocket 请求失败，OneBot 11 保留错误回执的 echo。KuroBridge 出站积压超限后断开重连。
