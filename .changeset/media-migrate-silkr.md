---
"@napuketto/media": minor
---

将 SILK 音频编解码依赖从 `silk-wasm` 迁移至纯 Rust N-API 原生包 `silkr@^1.0.0`，默认目标码率提升至 48 kbps（complexity 2、关闭 DTX、腾讯头）以改善语音消息发送音乐时的音质，并在 `SilkEncodeOptions` 中新增可选的 `bitRate` 配置项与 `SILK_DEFAULT_BIT_RATE` 常量导出。
