# @napuketto/media

Napuketto 独立媒体处理层（ADR-011）：提供 SILK 语音编解码、视频探测/转码/抽帧、图片尺寸与魔数识别，以及 HTTP(S) 媒体下载原语。

## 导出概览

- 音频：`encodePcmToSilk`、`decodeSilkToPcm`、`decodeSilkToWav`、`getSilkInfo`、`transcodeAudio`、`AUDIO_FORMATS`、`AudioFormat`、`SILK_SAMPLE_RATE`、`SILK_DEFAULT_BIT_RATE`、`MAX_AUDIO_INPUT_BYTES`、`MAX_AUDIO_SECONDS`、`DecodedWav`、`SilkEncodeOptions`、`DecodeSilkToWavOptions`
- 视频与图像：`transcodeVideo`、`getVideoInfo`、`extractVideoFrame`、`getImageSize`、`detectFileType`
- 下载与策略：`downloadUrl`、`downloadPublicUrl`、`inferExtension`、`DEFAULT_DOWNLOAD_MAX_BYTES`、`DownloadUrlOptions`、`MediaOutboundPolicy`
- 错误与公共类型：`MediaError`、`MediaSizeLimitError`、`ImageSize`、`FileTypeResult`、`AudioInfo`、`VideoInfo`、`DecodedAudio`、`MediaOperationOptions`、`MediaOutputOptions`、`TranscodeOptions`

## 约束

- 无任何内部 `@napuketto/*` 依赖；仅被 `@napuketto/adapter` 消费，`@napuketto/kernel` 严禁依赖本包。
- `ffmpeg` / `ffprobe` 依赖系统 `PATH`，本包不内置、不下载二进制。

## 文档索引

- [architecture.md](./docs/architecture.md) — ADR-011 边界、模块与导出清单、构建形态及测试布局
- [downloader-and-limits.md](./docs/downloader-and-limits.md) — 下载地址策略、外部进程并发与资源预算、复现验证样本
