# @napuketto/media 架构与模块边界

> 本页说明 `@napuketto/media` 的职责边界（ADR-011）、源码模块清单、构建导出形态与测试布局。
> 面向 `@napuketto/media` 贡献者；源码入口 `packages/media/src/index.ts`。

运行时和构建统一使用 Node.js 24.11.0 及以上版本，见[运行链路](../../../docs/architecture/runtime.md#nodejs-版本契约)。

## 包职责与架构边界（ADR-011）

ADR-011 否决了「媒体工具放进 kernel 或 common utils」：`ffmpeg`（外部进程）与
`silkr`（纯 Rust N-API 原生 SILK 编解码器）只有协议层的语音/视频收发需要，放进 kernel 会让所有宿主
（包括只用登录 + 事件订阅的场景）被动加载媒体依赖，也让 kernel 的依赖面从
「pino + smol-toml」膨胀成「编解码 + 子进程」。

| 职责 | 实现主体 | 运行时依赖 |
| :--- | :--- | :--- |
| 音频 SILK 编解码（语音消息） | `audio.ts` | `silkr`、`ffmpeg`（PATH） |
| 视频探测 / 转码 / 抽帧（视频消息与缩略图） | `video.ts` | `execa` + `ffmpeg` / `ffprobe`（PATH） |
| 图片尺寸、文件类型（魔数）识别 | `image.ts` | `image-size`、`file-type` |
| HTTP(S) 媒体下载 | `downloader.ts` / `public-download.ts` | Node 内建 `fetch`、HTTP(S)、DNS |

硬性边界（与 [架构总览](../../../docs/architecture/overview.md) 的依赖方向一致）：

- **无内部依赖**：`@napuketto/media` 不 import 任何 `@napuketto/*` 包。
- **只被 adapter 消费**：adapter 消费媒体原语（见[adapter 媒体与缓存](../../adapter/docs/media-and-cache.md)）。
  协议语义留在 adapter，本包只提供与协议无关的媒体原语。
- **kernel 严禁依赖**：kernel 的 `package.json` 不得出现本包；反向 import 视为架构违规。
- **外部二进制**：`ffmpeg` / `ffprobe` 由 `execa` 以子进程调用，依赖系统 `PATH`；本包不内置、不下载、不打包二进制。
- **错误语义**：可预期的媒体失败统一抛 `MediaError`（或其子类 `MediaSizeLimitError`，均在 `types.ts`），
  不静默回落，便于协议层映射为错误码。

## 模块清单

| 文件 | 导出 | 职责 |
| :--- | :--- | :--- |
| `src/audio.ts` | `encodePcmToSilk`、`decodeSilkToPcm`、`decodeSilkToWav`、`getSilkInfo`、`transcodeAudio`、`AUDIO_FORMATS`、`AudioFormat`、`SILK_SAMPLE_RATE`、`SILK_DEFAULT_BIT_RATE`、`MAX_AUDIO_INPUT_BYTES`、`MAX_AUDIO_SECONDS`、`DecodedWav`、`SilkEncodeOptions`、`DecodeSilkToWavOptions` | SILK 编解码。QQ 语音 silk v3 固定 24000Hz 单声道：单声道 16-bit PCM WAV / 原始 `pcm_s16le` 直接交 `silkr`（默认 48 kbps、complexity 2、关闭 DTX、腾讯头，可通过 `bitRate` 覆盖）；立体声、非 16-bit 或压缩编码先经 `ffmpeg` 归一化为 24000Hz 单声道 `pcm_s16le` 再编码 |
| `src/video.ts` | `transcodeVideo`、`getVideoInfo`、`extractVideoFrame` | 视频转码/缩放/帧率、解析 `ffprobe` JSON 取宽高与时长、抽首帧作缩略图（QQ 视频消息发送必需） |
| `src/image.ts` | `getImageSize`、`detectFileType` | `image-size` 读缓冲区算宽高；`file-type` 按魔数识别类型（返回 `undefined` → `MediaError`） |
| `src/downloader.ts` | `downloadUrl`、`downloadPublicUrl`、`inferExtension`、`DEFAULT_DOWNLOAD_MAX_BYTES`、`DownloadUrlOptions`、`MediaOutboundPolicy` | 共享逐跳校验、流式落盘、超时（缺省 15s）、大小上限（缺省 30 MiB）和失败清理。创建目标目录，成功文件由调用方管理 |
| `src/public-download.ts` | 包内传输 | 绑定公网 DNS 校验与实际连接，逐跳直连并保留 TLS 主机认证 |
| `src/process.ts` | — | 私有实现：FFmpeg/FFprobe 进程执行、管道限额写出与白名单环境构造 |
| `src/media-semaphore.ts` | — | 私有实现：FFmpeg（2 并发 / 16 等待）与 SILK Worker（2 并发 / 4 等待）信号量调度 |
| `src/types.ts` | `ImageSize`、`FileTypeResult`、`AudioInfo`、`VideoInfo`、`DecodedAudio`、`MediaOperationOptions`、`MediaOutputOptions`、`TranscodeOptions`、`MediaError`、`MediaSizeLimitError` | 跨模块公共类型与统一错误类 |
| `src/index.ts` | 上述全部 | 公开包门面，只做 re-export |
| `src/audio/` | — | 私有实现：SILK 帧扫描与限额、Worker 取消与退出等待、WAV 头与 PCM 块定位、PCM 归一化与安全写出 |
| `src/silk-worker.mts` | — | 随包构建的私有 Worker 入口，执行同步 `silkr` 编解码以支持超时与取消强杀 |

## 构建与测试布局

- tsdown 从 `src/index.ts` 构建 `dist/index.mjs`，并构建独立的 SILK Worker 入口。包级 `tsconfig.json` 开启
  `isolatedDeclarations`，tsdown 使用 Oxc 生成 `dist/index.d.mts`。
- `exports` 的 `types` 和 `default` 分别指向声明和 ESM 入口。CJS 消费方通过 Node.js 的 `require(esm)` 加载同一个 ESM 入口。
- `execa`、`file-type`、`image-size` 和 `silkr` 通过 `dependencies` 安装，由 tsdown 保持 external（门禁校验 `dist` 小于 50 KB）。
- 单元测试统一放在 `packages/media/tests/`（包含 `audio-decode.test.ts`、`downloader.test.ts`、`image.test.ts`、`process.test.ts`、`public-download.test.ts`、`silk-worker.test.ts`、`video.test.ts`），
  由根 `vitest.config.ts` 的 `packages/*/tests/**/*.test.ts` 发现，相对导入保留 NodeNext 的 `.js` 后缀。
