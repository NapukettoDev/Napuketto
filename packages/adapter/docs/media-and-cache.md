# @napuketto/adapter 媒体隔离、缓存租约与发送预算

> 本页说明三协议的媒体出站策略、本地媒体根授权、`MediaCache` 租约与回收、`base64://` 解码、OB11 发送预算及闪传文件降级。
> 面向 `@napuketto/adapter` 贡献者；底层媒体原语见 [media 文档](../../media/docs/downloader-and-limits.md)。

## 媒体出站与本地媒体授权

- **出站策略（`media.outboundPolicy`）**：OB11、Satori、Milky 各自账号协议段默认 `public-only`（调用 `downloadPublicUrl`），受信任 LAN/本机服务可显式设为 `compat`（调用 `downloadUrl`）。OB11 `download_file` 请求头遵循下载器同源规则。
- **本地媒体根授权（`media.localMediaRoots`）**：缺省或空数组拒绝调用方提供的本地路径。相对根目录以主配置文件所在目录为基准，内联配置以宿主数据目录为基准，直接嵌入时可用 `localMediaBaseDir`。裸相对路径只在所列根中查找（多份命中要求改用绝对路径）；绝对路径和 `file://` URI 须落在授权根真实目录内，拒绝重解析到根外、非普通文件、设备、Windows UNC/命名空间和备用数据流。
- **硬链接与句柄核验**：授权单位为目录项，接受 `nlink > 1` 普通文件；缺少 `protected_hardlinks` 的 POSIX 系统拒绝非服务账号属主硬链接。校验已打开文件句柄（Linux `/proc/self/fd`，Windows 真实路径及卷/文件标识）并限长复制到适配器独占目录后消费。
- **QQ 已有媒体导出**：`message.get` / `message.list` 等从当前账号 QQ 媒体根定位文件并导出到账号专属缓存，Satori 引用格式为 `internal:qq/<账号>/_tmp/<条目>/<文件>`，并通过鉴权后的 `GET /v1/proxy/*`（兼容原始与 URL 编码路径）经 `leaseInternalMedia` 校验账号归属与条目格式后流式读取，调用方不可借查询或代理输入任意本地路径或跨账号路径；不可导出的本地物理路径在 Satori 翻译时省略 `src`，仅保留 `http(s)://` 与 `internal:`。

## 媒体缓存所有权与回收

- **`base64://` 解码**（`internal/domain/base64-media.ts`，Milky 与 OB11 共用）：核验至多 `41,943,040` 个编码字符、至多 `30 MiB` 解码数据与 Base64 字符/填充，按精确解码字节数扣减预算后分块落盘（魔数识别扩展名补 `.`，失败保留 `.bin`）。载荷不来自文件系统，不受 `localMediaRoots` 约束。
- **缓存编排（`internal/infra/media-cache.ts`）**：三协议复用，落盘于 `.napuketto-media-v2-<账号协议摘要>/entry-<pid>-<uuid>/`。每个受控根目录默认总容量 `512 MiB`（写入完成时统计，先回收可删项，仍超额则拒绝新增）。
- **OB11 媒体查询**：从当前账号读到的消息索引图片与语音的路径、文件名及原生标识。按 `file` 查询时重新读取对应消息，再经 QQ 媒体根校验和快照导出。语音指定 `out_format` 时在受控缓存内转码并返回新文件元数据。
- **入站图片**：`get_image` 优先导出本地快照；缺本地文件时先检查原生提供的完整 URL，若本地文件与完整 URL 均缺失，则通过 `MsgApi.downloadImage` 触发原生原图下载并重新导出受控快照（校验图片文件头）。`get_msg` 遇到本地文件与完整 URL 均缺失的图片元素时，也会按需尝试触发原生原图下载（失败静默降级为原消息）。同账号同规则的并发 URL 下载请求共享任务，下载沿用协议出站校验、时限、字节上限和引用缓存。适配器停止时取消在途下载，HTTP 拒绝或图片不可用时返回动作错误，诊断只记录固定信息。Milky 用已有 `resource_id`、`temp_url` 表示来源，缺来源时用文字占位。Satori 优先发布本地资源，或将原生地址用于 `img.src`，缺来源时用文字占位。KuroBridge 延续图片文本占位。
- **租约与 TTL**：发送临时文件（HTTP/base64/远程头像等）持有动作级租约，成功/失败即时回收，进程崩溃遗留文件 1h 后回收；`download_file` / `get_image` / `get_record` 等查询引用保留 24h TTL（按持久化完成时间计算，重启不重置）。每个 API 实例持有每分钟扫描定时器（`unref`，stop/IPC 退订时清理）。
- **安全回收**：仅接受带有效所有权元数据的条目，不跟随符号链接，逐文件 `unlink` 与空目录 `rmdir`；存活其他进程的条目与租约保守保护。

## OB11 发送媒体预算与协议资源上限

OB11 自动首帧由 `prepareVideoThumbnail` 探测元数据，调用方通过 `cacheMediaFile` 写入缩略图并扣减剩余预算。原生发送要求有效的缩略图路径，缺失时可能只回 `sendStatus=0`。

- **OB11 `media.messageBudget`**：`send_msg`、`send_group_msg`、`send_private_msg`（HTTP/WS/IPC 共用）读取 `maxItems`（1–256，默认 16）与 `maxBytes`（1–536870912，默认 120 MiB）。每个图片、语音、视频及显式视频 `thumb` 计一项，自动首帧只计字节；累计扣除本地快照、`base64://` 解码、下载、重复引用、SILK、中间 PCM 与缩略图大小。`Ob11MessageMedia*` 类型与 `onMessageMediaPrepared` 钩子由 `@napuketto/adapter` 和 `@napuketto/adapter/onebot11` 导出。合并转发只解析现有 `node.data.id`，拒绝自定义 `node.data.content`。
- **Milky 与 Satori 发送上限**：每次发送最多准备 16 项媒体、累计 120 MiB（Milky 合并转发共用一个预算，Satori 语音中间 PCM 计入预算）。
- **动作输入上限**：OB11 与 Milky 单次发送最多 200 段，Milky 合并转发最多 200 节点（每节点最多 200 段），历史分页与 OB11 群申请每次最多 100 条；票据域名须为 `qq.com` 子域名。

## 文件投递：闪传语义降级

群文件上传由 `RichMediaApi` 执行，确认指定群目录中存在文件后才返回群文件 ID。私聊文件通过 `FlashTransferApi.sendFile` 发出 `qfile.qq.com` 分享卡片，返回闪传文件集 ID。OB11 接受本地路径与 `file://`，Milky 经 `resolveUriToPath` 落盘远程 URI。
