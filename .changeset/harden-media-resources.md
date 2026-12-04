---
"@napuketto/media": patch
---

限制 FFmpeg、FFprobe 和 SILK Worker 的并发与排队数量，支持立即取消排队任务。FFmpeg 与 FFprobe 仅接收必要的环境变量。SILK 在 Worker 内检查实际解码输出的大小和时长，通过后才传回主线程。

下载校验 IPv6 中嵌入的 IPv4、下载大小上限和超时，收紧临时文件权限。`downloadUrl` 继续允许本机和私有网段。音频发布检查真实路径，防止通过符号链接覆盖输入。
