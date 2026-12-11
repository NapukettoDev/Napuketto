# @napuketto/media 下载策略、资源预算与实测边界

> 本页说明 HTTP(S) 下载地址归一化与出站策略、外部媒体进程与 SILK Worker 的资源边界，以及复现验证样本。
> 面向 `@napuketto/media` 贡献者；模块清单见 [architecture.md](./architecture.md)。

## 下载地址的归一化与兼容性

地址策略在 WHATWG `URL` 解析之后执行：IPv4 的整数、缩写、十六进制与八进制写法
统一按归一化后的 IPv4 判段；IPv4-mapped IPv6 的点分尾部、十六进制尾部、大小写与
压缩/展开写法统一后提取嵌入的 IPv4。IPv4-mapped、IPv4-compatible（`::` 与 `::1` 除外）、
IPv4-translated、标准 NAT64 和 6to4 复用同一 IPv4 拒绝表。
原生 IPv6 继续拒绝未指定地址、`fe80::/10` 链路本地与 `ff00::/8` 多播，判断不依赖输入的压缩方式。
拒绝表中基准测试段为 `198.18.0.0/15`，文档示例段 `198.51.100.0/24` 独立列出，
避免错误掩码漏拦基准测试地址或扩大到相邻公网段。
每次重定向在发起下一跳请求前执行相同校验；环回、RFC1918、IPv6 ULA 与合法公网维持放行。

`downloadPublicUrl` 为只允许公网出站的调用方提供独立入口。每跳拒绝 URL 凭据和非公网字面地址，
并在 Node socket 的 lookup 中检查系统解析返回的全部地址。通过校验的地址交回同一次连接，
保留 URL 的 HTTP Host 和 HTTPS SNI/证书验证，逐跳直连，禁用连接复用和全局代理。
IPv4 含 mapped 地址复用兼容拒绝表后再拒绝环回和私网等特殊地址；IPv6 仅接受常规全局单播。
`downloadUrl` 保留 LAN 兼容语义，`downloadPublicUrl` 执行公网策略；公开类型 `MediaOutboundPolicy` 定义 `public-only` 和 `compat`。

两个入口共用重定向、流式写盘、全程超时和失败清理：

- 下载大小上限和超时必须是正安全整数，超时最多 `2,147,483,647` 毫秒；临时文件以独占模式创建，POSIX 权限最多为 `0600`。
- 最终响应同时校验声明长度和实际写入量，跳转响应直接关闭，最多跟随 5 次。公网入口请求 identity 编码，2xx 响应显式指定其他编码时主动销毁响应，保留原目标且不留下临时文件。
- 初始源允许调用者设置普通 GET 请求头（鉴权、自定义 API 头、Origin、Referer）；传输和路由头（`Host`、连接与分帧头、`Proxy-*`、`Sec-*`、`Accept-Encoding`、`Forwarded`、`X-Forwarded-*`）由传输层管理并忽略调用者设置。同源跳转保留已接受的头，跨源时清空，之后即使跳回初始源也不恢复。
- `inferExtension` 只从显式的媒体 MIME 类型表推断扩展名；未知或畸形类型回退到 URL 最后一个路径段的 1–5 位 ASCII 字母数字扩展名，再回退到 `.bin`。

请求下载扩展名的调用方可从最终响应的媒体类型、URL 路径与有限文件头得到后缀，包括无后缀的图片。语音查询转码复用受限的 SILK 解码和 FFmpeg 音频输出，产物使用调用方指定的目标。

下载沿用内部时限，并接受调用方的取消信号。取消和超时均清理中间文件。

## 外部媒体进程与资源边界

`MediaOutputOptions.maxOutputBytes` 可收紧视频转码和抽帧的硬上限，写入 FFmpeg 输出时逐块校验。
`SilkEncodeOptions` 使用同一字段限制归一化 PCM 与 SILK 的累计写入量，各自仍受固有硬上限。
PCM 读入后先清除再写 SILK；调用方可指定独占的 `outputPath`，并通过 `onPcmWritten` 获取中间 PCM 字节数。
实际输出超额抛 `MediaSizeLimitError`，中止 FFmpeg 并清理部分产物；下载使用同一错误类型报告声明或流式字节超限。

- **进程选项与并发槽**：探测 15s、抽帧 30s、音频归一化 120s、视频转码 300s；超时先 SIGTERM，1s 后强杀并等待进程退出后清理。FFprobe stdout 与进程 stderr 各限 1 MiB。FFmpeg 与 FFprobe 共用 2 个并发槽和 16 个 FIFO 等待槽，子进程环境仅传入白名单变量。SILK Worker 独立使用 2 个并发槽和 4 个 FIFO 等待槽，队列满抛 `MediaError`，排队取消立即释放等待槽。
- **输入与 FFmpeg 白名单**：输入只接受当前平台可解析的本地普通文件，拒绝 URL/协议表达式、UNC/设备路径、目录与管道。每个输入前设置 `protocol_whitelist=file`，demuxer 白名单限定常见独立容器/音频，禁用 HLS/DASH、concat、SDP 或图片序列。`file` 白名单不是操作系统沙箱，部署需以受限账号运行。
- **产物所有权与清理**：`transcodeVideo` 返回输入同目录独占临时目录内的真实非空 `.mp4`；失败删除整个目录，成功后调用方通过 `onVideoTranscoded` 或消费结束后的显式删除回收文件与父临时目录。抽帧先写独占目录再原子 rename 到给定路径，失败保留旧目标。
- **图片探测上限**：图片尺寸最多读取 512 KiB（只解析头部元数据），魔数检测最多读取 1 MiB；超出探测窗口无法识别时抛 `MediaError`。
- **音频 SILK 边界**：公开常量 `MAX_AUDIO_INPUT_BYTES`（32 MiB）、`MAX_AUDIO_SECONDS`（600s）与 `SILK_SAMPLE_RATE`（24 kHz）。解码支持 8/12/16/24/48 kHz，输出最多 600s 单声道 16-bit PCM（WAV 额外写 44 字节头）。压缩音频及非单声道 16-bit PCM WAV 由 FFmpeg 归一化成 24 kHz 单声道 PCM，逐块限制 28,800,000 字节。SILK Worker 最长执行 30s（V8 老生代限 64 MiB、新生代限 16 MiB），超时/取消等待 Worker 退出后再清理。
- **视频转码边界**：FFprobe 核验主视频流，输入至多 128 MiB、600s、60 fps、单边 4096、8,294,400 像素；整段转码限 18,662,400,000 像素帧。转码宽高须为偶整数 `[2, 4096]`，帧率 `[1, 60]`。H.264/AAC 分片 MP4 经管道逐块写入上限 128 MiB，PNG 抽帧上限 16 MiB。

## 复现命令与边界表现

```sh
pnpm --filter @napuketto/media build
pnpm test:quiet packages/media
```

以下 `ffmpeg` 命令可生成边界验证所需的合成输入样本：

```sh
ffmpeg -hide_banner -v error -f lavfi -i "testsrc2=s=320x240:r=30:d=2" -f lavfi -i "sine=d=2" -c:v libx264 -c:a aac input.mp4
ffmpeg -hide_banner -v error -f lavfi -i "sine=d=1" input.mp3
ffmpeg -hide_banner -v error -f lavfi -i "sine=sample_rate=24000:d=600" limit.flac
ffmpeg -hide_banner -v error -f lavfi -i "sine=sample_rate=24000:d=600.05" above.flac
ffmpeg -hide_banner -v error -f lavfi -i "testsrc2=s=640x360:r=30:d=12" -c:v libx264 -preset ultrafast cancel.mp4
```

- **视频与抽帧实测**：从 `dist/index.mjs` 调用 `transcodeVideo`，`320x240` 缩放至 `160x120`，在 `1`/`23.976`/`24`/`60` fps 下输出均为 `2,023 ms`；`0.2s` 输入在 `1 fps` 下含 1 帧且可探测。分片 MP4、首帧 PNG 与解码 WAV 可由 `ffmpeg -xerror -i <输出> -f null -` 解码验证。因 FFmpeg 文件大小参数允许超出设定值，运行时必须通过管道在每次实际写入前检查预算。
- **音频 SILK 实测**：`encodePcmToSilk` 接受 600s FLAC；600.05s 在 `28,800,000` 字节输出边界拒绝并清理临时 PCM。1s MP3 生成 `1,000 ms` SILK，解码 WAV 含 `40 ms` 编解码器填充。依赖实现为 `silkr`（`^1.0.0`）与 `image-size`（`^2.2.0`）。
- **取消与进程清理**：真实 FFmpeg 开始写出后触发 `AbortSignal`，调用拒绝且独占临时目录清空；SILK Worker 解码取消后无部分文件残留。`PATH` 缺失 FFmpeg 或无法解析的 MOV 均保留原目标并清理临时目录。
- **关联验证**：kernel PTT 下载策略见 [kernel 媒体与闪传](../../kernel/docs/media-and-flash.md)，Milky Base64 媒体 URI 见 [adapter 媒体与缓存](../../adapter/docs/media-and-cache.md)。
