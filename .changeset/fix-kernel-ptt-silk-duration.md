---
"@napuketto/kernel": patch
---

修复语音发送（`preparePttElement`）按旧 3 KB/s 字节数估算时长导致高码率 SILK 语音条秒数虚高与播放进度加快的问题：优先使用 canonical `durationMs`，缺失时在 kernel 内零依赖流式扫描 SILK v3 帧头（`帧数 × 20ms`）精确计算秒数，仅非 SILK 文件回退字节估算。
