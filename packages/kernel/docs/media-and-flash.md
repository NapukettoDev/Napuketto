# @napuketto/kernel 富媒体收发与闪传通道

> 本页说明图片/视频/ARK 消息的原生构造、入站图片路径防御、引用消息 ID 解析，以及文件投递的闪传通道设计。
> 面向 `@napuketto/kernel` 贡献者；原生元素样本与通道实测矩阵见 [evidence/elements-and-files.md](./evidence/elements-and-files.md)。

## 视频与图片发送

- **视频发送（`MsgApi.prepareVideoElement`）**：
  1. `statFile` + `hashFile` 在已打开普通文件句柄上以固定分块计算视频 md5（读取长度以打开后句柄大小为准，变化抛 `INVALID_PARAM`；图片、语音、视频、缩略图与文件共用该逻辑）。`getRichMediaFilePathForGuild`（elementType 5、downloadType 1、needCreate）取 Ori 目标路径，`util.copyFile` 放置原文件。
  2. 有缩略图时另算缩略图内容 md5（填 `thumbMd5`），但目标路径用**视频 md5** + 缩略图扩展名（downloadType 2，落 `Thumb/<videoMd5>_0.png`）——按缩略图 md5 放置会让 native 找不到缩略图，整条消息报 `rich media transfer failed`。
  3. `thumbPath` 必须传真实 `Map<number,string>`（`new Map([[0, relPath]])`）；经 JSON/IPC 会退化成 `{}` 导致转换失败。
  4. `toSendElements` 的 `video` 分支只接受已预处理元素，直接传 canonical video 抛显式错误；接收方向 `videoToCanonical` 用 `readVideoThumbPath`（`native/message-codec.ts`）容忍 `thumbPath` 的 Map / 平面对象 / 字符串三形态，并补 `width`/`height` 与 `durationSec`。
- **图片发送（`MsgApi.prepareImageElement`）**：
  1. `picWidth` / `picHeight` 优先取 canonical `size`；任一维度或 `mime` 缺失时，`apis/msg/image-meta.ts` 零依赖读取文件头（最多前 64 KiB）解析 PNG / GIF / BMP / WebP / JPEG 补齐，仍无有效正整数写 `0`。
  2. `picType` 由 `resolvePicType` 按 MIME（优先）/ 扩展名映射：PNG `1001`、WebP `1002`、BMP `1005`、GIF `2000`、JPG/未知 `1000`。硬编码 `0/0/1000` 会让手机端 QQ 显示空白。
  3. 探测失败静默降级（`{}`）不阻断发送。adapter 发送前可用 `@napuketto/media` 预填 `size`/`mime`；kernel 不依赖 media（解耦红线）。
- **语音发送（`MsgApi.preparePttElement`）**：
  1. `duration`（秒，最小 `1`）优先取 canonical `durationMs`；缺失时由 `apis/msg/silk-meta.ts` 零依赖流式扫描 SILK v3 帧头（支持标准 `#!SILK_V3` 与腾讯 `\x02#!SILK_V3` 头，按 `帧数 × 20ms` 精确统计，单次扫描上限 32 MiB）并四舍五入取秒。
  2. 非 SILK 文件或扫描失败时静默回退 `Math.max(1, Math.floor(file.size / 1024 / 3))` 估算，不阻断发送。kernel 不依赖 media（解耦红线）。
- **ARK 卡片收发**：`elementType 10` 的 `arkElement.bytesData` 接收方向原样透传为 `canonical {type:"json", raw}`，缺失或为空落 `unknown` + raw 兜底；发送方向 `toSendElements` 的 `json` 分支写 `{elementType: ARK, arkElement:{bytesData}}`，非字符串 `raw` 做 JSON 序列化（循环引用抛 `INVALID_PARAM`）。

## 入站图片路径防御与引用解析

- **入站图片来源**：入站 pic 的本地路径（`picPath` / `sourcePath`）可能在事件后才落盘。关闭收图补丁时，原生可能交付 `transferStatus = 0` 且本地文件与完整 URL 均缺失的图片元素。
  1. **桥层落盘宽限与主动触发**（`native/bridge/pic-path-grace.ts`、`native/bridge/msg-bridge.ts`）：`MsgBridge` 发射 `Msg/onRecvMsg` 与 `Msg/onMsgInfoListUpdate` 前，对本批消息全部 pic 本地路径候选做有界并行等待（任一可用非空普通文件存在即放行；被动轮询缺省上限 2s / 250ms）。在 `Msg/onRecvMsg` 中若存在本地路径缺失且无完整 URL、具备 `msgId`/`elementId`/`peerUid` 的图片元素，且服务提供 `downloadRichMedia`，桥层先对未触发过的元素去重发起一次原图下载（`downloadType = 1`、`thumbSize = 0`），并将该批宽限上限放宽至 6s（同时以文件非空与稳定大小规避半写入）；超时仍原样放行，由 canonical 层裁决或交由协议层按需补取。无 pic 或路径已在时保持同步发射。
  2. **按需原图下载**（`MsgApi.downloadImage` / `MsgApi.ensureMessageImages`）：供协议层（如 OB11 `get_image`、`get_msg`）在实时事件超时或历史消息未落盘时主动拉取原图。按 `(chatType, peerUid, msgId, elementId)` 并发去重，调用 `downloadRichMedia`（`downloadType = 1`、`thumbSize = 0`、`fileModelId = "0"`、`downloadSourceType = 0`、`triggerType = 1`、`filePath = ""`），随后轮询 `getMsgsByMsgId` 观察 `transferStatus` 进入已下载态（`2` / `4`）且本地普通文件非空（若声明正整数 `fileSize` 则校验达到预期字节数）；超时或取消时按错误码返回。语音下载（`downloadPtt`）保持原有参数契约不变。
  3. **canonical 来源裁决**（`native/message-codec.ts`）：候选链取第一个普通文件（`picPath` → `sourcePath`）。完整 HTTP(S) 地址保留原始签名串，允许从 `picUrl` 或 `originImageUrl` 取得。仅有相对下载地址或资源标识时将图片保留为不可用段。URL 过期由实际消费者获取时判断。
  - 真机实测：stub 补丁状态 `applied` 后，入站图落盘 `nt_data/Pic/<月>/Ori/`，OB11 `file` 与 Milky `resource_id` 均为 `stat` 通过的绝对路径；`Thumb/` 零文件时走原图分支。
- **入站引用消息 ID 解析**：QQNT 实网入站引用消息中，`replyElement.replayMsgId` 常为占位 `"0"`，真实被引用消息 ID 位于 `replyElement.sourceMsgIdInRecords` 或 `RawMessage.records` 中。`native/message-codec.ts` 的 `replyToCanonical` 按以下优先级提取有效 `messageId`（跳过空串、纯空白、`"0"` 和数值 `0` 等非字符串值）：
  1. `replyElement.replayMsgId`；
  2. `replyElement.sourceMsgIdInRecords`；
  3. `RawMessage.records`（优先按 `replayMsgSeq` 匹配 `rec.msgSeq`，仅在无明确 seq 冲突且单条记录时兜底取 `records[0].msgId`）；
  4. 以上均缺失时置空串 `""`，严禁把占位 `"0"` 当作有效 `messageId`。同时按需保留有效 `msgSeq` 供协议层反查。

## 文件发送：闪传通道

群文件列表请求返回同步请求 ID，结果由消息服务的 `onGroupFileInfoUpdate` 按请求 ID 返回。查询根目录使用 `/`，查询子目录直接传文件夹 ID。空间查询组合根目录回调的总文件数和 `getGroupSpace` 的字节数。

群文件上传使用目标群的 `Peer`，并按群号与文件模型 ID 匹配传输回调。传输完成只能确认文件数据已传输，必须在目标群目录查到回执的文件 ID 才返回成功。指定子目录时，仅在根目录条目确认后执行移动，并回查子目录。

私聊文件投递使用**闪传**（`FlashTransferApi`，`apis/flash-transfer.ts`）：

- `uploadFileSet(paths, opts)` → `{fileSetId, shareLink, fileCount}`；完成判定靠事件计数（每个文件 `onFileDidFinishUpload` 按 `cliFileId` 去重 + 取到 `fileSetId`），默认 10 分钟超时抛 `TIMEOUT`，监听器在 `finally` 注销且卸载失败只吞掉。
- `sendCard(peer, fileSetId)` 把卡片发到群 / 私聊；`sendFile(peer, paths, opts)` 一步完成。
- **语义降级必须显式**：发出的是分享链接卡片（`qfile.qq.com`），不是 `fileElement` 文件消息，也不进群文件列表；`file_id` 等于 `fileSetId`，不能用于群文件动作；不得引入「回查 fileUuid / 缺省 msgId」的假成功路径。
