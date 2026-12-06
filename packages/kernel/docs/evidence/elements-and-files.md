# @napuketto/kernel 原生元素与文件通道实测样本

> 本页保存原生元素字段样本、枚举/错误码实测值与文件发送通道诊断矩阵，不是 API 契约。
> 对应机制见 [apis.md](../apis.md) 与 [media-and-flash.md](../media-and-flash.md)。

## 富媒体与元素样本

### downloadRichMedia 族

`NodeIKernelMsgService` 有 `downloadRichMedia` / `getRichMediaElement` / `getLatestDbMsgs` / `getMsgsByMsgId` / `getSingleMsg(peer, msgSeq)` / `getMsgsBySeqAndCount(peer, msgSeq, count, queryOrder, includeSelf)`。`getMsgs(peer, msgId, count, queryOrder)` 需 4 参：QQNT `9.9.37-54395` 实测 `queryOrder=true` 为向历史方向拉取且返回 `msgSeq` **升序**（旧→新，传入 `msgId` 时不含锚点本身），`queryOrder=false` 为向更新方向拉取（`msgId=""` 时仅返最新 1 条）。`NodeIKernelRichMediaService` 无裸 `downloadRichMedia`，只有 `downloadRichMediaInVisit` + downloadFile 族（`downloadFileForFileUuid` / `downloadFileByUrl` / `downloadFileForFileInfo` / `downloadFile` / `onlyDownloadFile`）。

- `downloadRichMedia` 是单对象参数（`downloadRichMediaInVisit` 多一个必填 `elem`，缺它抛 `Cannot convert undefined or null to object`）；参数残缺内部静默 no-op。
- `pttElement.filePath` 收向是绝对路径（`<数据根>/nt_qq/<uid>/nt_data/Ptt/<月>/Ori/<md5>.ogg`）。
- `transferStatus`：4 = 自己发送（已上传）、2 = 收到（数据库标记已下载）。`transferStatus=2` 时调 `downloadRichMedia` 不重新落盘（wrapper 以数据库状态为准）。kernel 策略（`apis/msg/ptt.ts` 的 `downloadPtt`）：调用后每 300ms 重拉 `getMsgsByMsgId`，34 次（约 10.2s）直到 `filePath` 存在且磁盘命中，超时抛 `TIMEOUT`。

### PttElement 完整字段

收向全字段（`getLatestDbMsgs` 历史消息）：`fileName`/`filePath`/`md5HexStr`/`fileSize`/`duration`/`formatType`/`voiceType`/`autoConvertText`/`voiceChangeType`/`canConvert2Text`/`fileId`/`fileUuid`/`text`/`translateStatus`/`transferStatus`/`progress`/`playState`/`waveAmplitudes`/`invalidState`/`fileSubId`/`fileBizId`/`import_rich_media_context`/`storeID`/`otherBusinessInfo{aiVoiceInfo, aiVoiceType}`/`isInApplicationDataPath`。

### TEXT 元素 at 字段

| 场景 | 原生元素形态 |
|---|---|
| 单人 at | `{ atType: 2, atUid: "<数字 QQ 号>", atNtUid: "<u_... NT UID>" }` |
| `@全体` | `{ atType: 1, atNtUid: "all", content: "@全体成员" }`（无 atUid） |

把 `u_...` 写进 `atUid` 后，`get_msg` 读回变成 `"0"` 且真实提及不生效；接收侧先读 `atNtUid`，`atUid === "0"` 视为无效。

### videoElement 字段

| 字段 | 实测值 / 来源 |
|---|---|
| `fileName` / `filePath` / `fileSize` / `fileUuid` | basename / `getRichMediaFilePathForGuild` 目标路径（Ori） / 字节数**字符串** / 发送空串 |
| `videoMd5` / `thumbMd5` / `fileTime` | 视频内容 md5 / 缩略图内容 md5 / 时长（秒） |
| `fileFormat` / `busiType` / `subBusiType` / `sourceVideoCodecFormat` | 0 / 0 / 0 / 0（均出现过 0 与 1） |
| `storeID` / `original` / `videoFrom` | 1 / true / 0（original 两值均出现） |
| `thumbSize` / `thumbWidth` / `thumbHeight` | 缩略图字节数 / 视频宽高 |
| `thumbPath` | 进程内 `Map<0, path>`，路径文件名用**视频 md5** |
| 下载态附加字段 | `transferStatus` / `progress` / `invalidState` / `fileBizId` / `originVideoMd5` / `import_rich_media_context` / `isInApplicationDataPath` |

### PIC 元素与 Linux 原生对象空值

Linux 原生宿主入站 `picElement` 无 `picPath` 与 `picUrl`，原图落 `sourcePath`（绝对路径），`originImageUrl` 为无 host 相对路径，`thumbPath` 为空对象。取值链 `picPath → picUrl → sourcePath`；Windows 侧 `picPath`/`picUrl` 均有值。

Linux 未命中的元素变体显式置 `null`（Windows 省略为 `undefined`），元素嗅探必须用 `!= null`。`msgTime` 在 Linux 为秒字符串、Windows 为毫秒，按量级归一到秒。

### 枚举与错误码

| 枚举 / 错误码 | 实测值 / 含义 |
|---|---|
| 发送状态 `sendStatus` | `0`=失败、`1`=发送中、`2`=成功、`3`=成功无 seq |
| 富媒体 `downloadType` | `1`=原文件（Ori）、`2`=缩略图（Thumb） |
| `170019002` | Service Failure（BatchUpload、BatchTransfer、fileElement 传输被拒） |
| `170019001` | illegal params（BatchTransfer `cmdType != 0`） |
| `result:-1` + `rich media transfer failed` | `sendMsg` 带 `fileElement` |
| `retCode=-102` | 非群成员（`transGroupFile` 参数错误） |
| BDH `status=199` | 未完成，url 为空 |

```text
ElementType: 0 UNKNOWN, 1 TEXT, 2 PIC, 3 FILE, 4 PTT, 5 VIDEO, 6 FACE, 7 REPLY,
8 GRAY_TIP, 9 WALLET, 10 ARK, 11 MFACE, 12 LIVE_GIFT, 13 STRUCT_LONG_MSG,
14 MARKDOWN, 15 GIPHY, 16 MULTI_FORWARD, 17 INLINE_KEYBOARD, 18 INTEXT_GIFT, 19 CALENDAR
```

## 文件发送通道诊断矩阵

四族本地文件发送入口实测状态：

| 族 | 入口 | 状态 |
|---|---|---|
| BDH | `getBdhUploadService().uploadFile` | 拿到命令 id，但 `status=199` + 空 url |
| BatchUpload | `getBatchUploadService()` | 管线跑通，服务端回 `170019002`（`stepErr=4`） |
| BatchTransfer | `getBatchTransferService().batchTransferUpload` | 命令命中，同样 `170019002`（`errStep=203`） |
| FlashTransfer | `getFlashTransferService()` | 上传 + 发卡片全通 |

- **群文件列表与下载链接，QQNT 9.9.37-54395**：`getGroupFileList(groupCode, params)` 同步返回数字 `reqId`。根目录使用 `folderId: "/"`；空字符串在同一群返回空条目。两个并发查询的回调观察到逆序。消息服务回调 `onGroupFileInfoUpdate` 包含 `reqId`、`retCode`、`item`、`allFileCount`、`nextIndex` 和 `isEnd`。文件条目中的 `folderInfo` 为 `null`；`fileInfo` 实测 22 字段（`fileModelId`/`fileId`/`fileName`/`fileSize`/`busId`/`uploadedSize`/`uploadTime`/`deadTime`/`modifyTime`/`downloadTimes`/`sha`/`sha3`/`md5`/`uploaderLocalPath`/`uploaderName`/`uploaderUin`/`parentFolderId`/`localPath`/`transStatus`/`transType`/`elementId`/`isFolder`），**无 `url` 字段**。全量反射 `NodeIKernelRichMediaService`（50 个方法）与 `NodeIKernelMsgService` 均无群文件直链 URL 查询接口，`getGroupFileInfo(groupCode, fileId)` 在自建宿主下调用后不返回（超时）。`getGroupSpace` 独立返回字符串字节数。
- **群文件上传入库，QQNT 9.9.37-54395**：`onlyUploadFile` 虽触发 `onRichMediaUploadComplete`（`trasferStatus: 4`），但不会将文件提交进群目录；改用 `msgService.sendMsg("0", groupPeer, [fileElem], new Map())`（补齐 `elementType: 3`、`fileName`、`filePath`、`fileSize`、`fileMd5`、`fileBizId: 102` 等字段）后，实测 `sendMsg` 返回 `result: 0`、`onRichMediaUploadComplete` 回传 `fileId: "/<UUID>"`、`onMsgInfoListUpdate` 推进至 `sendStatus: 3 / transferStatus: 4`，且后续 `getGroupFileList` 根目录立即可查到该文件。
- **BDH**：`uploadFile(req)` 只读 8 个属性（`commandId, filePath, bizInfo, priority, uploadTimeout, uuid, extInfo, upKey`），回调名为 `onBdhComplete`。
- **BatchUpload**：19 个 service 方法，`getBatchUploadManager(config, delegate)` 返回管理器对象；缺嵌套对象抛 `Cannot convert undefined or null to object`。
- **BatchTransfer**：`batchTransferUpload(req)` 逐字段读取 35 个字段（`fileInfo` 内 4 个字段为蛇形 `file_name` / `file_path` / `is_original` / `cumulate_sha1s`）；遍历 `cmdType`、`appType`、`agentType`、`klass`、`businessType`、`strategy` 与群号变体均返回 `170019002`。
- **FlashTransfer**：`createFlashTransferUploadTask(delegate, taskInfo)` 调用即开始上传，`taskInfo` 读取 20 个字段；`onFileSetUploadStatusChanged` 产出 `fileSetId` 与 `shareLink`；`sendFlashTransferMsg({targets, fileSetId})` 的 `targets` 只读 `destType`（2=群、1=私聊）与 `destUid`（群号 / 用户 uid）。测试群 `getMsgs` 回读确认 `sendStatus=2`，收到 `[ 对方通过QQ闪传发送文件给你，请打开链接查看：https://qfile.qq.com/q/… ]`。
