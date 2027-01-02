# @napuketto/adapter 消息段管线与 sysmsg 解码

> 本页说明四协议消息段双向转换管线、`sysmsg` protobuf 解码识别管线，以及 `src/internal/domain/` 跨协议共享原语。
> 面向 `@napuketto/adapter` 贡献者；`sysmsg` 实测样本见 [evidence/probes.md](./evidence/probes.md)。

OB11 接收方向优先使用原生数字 UIN 或 UID 反查结果。无法还原 QQ 号的单人 `@` 保留为文本。

## 消息段双向转换管线

| 协议 | 收向（canonical → 协议） | 发向（协议 → canonical） |
|---|---|---|
| OB11 | `canonicalToSegments` / `canonicalToCqMessage` | `segmentsToCanonical` / `cqMessageToCanonical` |
| Satori | `canonical.ts` → XML | `element-convert.ts` XML → canonical |
| KuroBridge | `degradeElements` 单行文本 | 无（纯出向） |
| Milky | `canonicalToIncomingSegments` | `outgoingSegmentsToCanonical` |

- **OB11**：无法表达的 canonical 元素静默跳过；未知 segment 按 `xml` 兜底；未知 CQ 类型保留原文为 `text` 段（往返不丢数据），CQ 转义/解析为纯函数（`helper/codec/`）。发送 `at` 时纯数字 `qq` 批量 uin→uid，`u_...` NT UID 直通；群聊缺 `name` 按成员缓存补显示名（fail-soft）。`send_group_forward_msg` / `send_private_forward_msg` 除 `node.data.id` 引用外，支持纯自定义 `node.data.content`（消息段数组或 CQ 字符串，禁止嵌套 `forward` 或与 `id` 节点混用）：复用普通发送准备管线逐条发送临时消息（优先经机器人自聊 C2C 中转以减少目标会话刷屏，失败时回退目标会话）→ `sendForwardMessage`（透传 `nickname`/`name` 作 `senderShowName`）→ best-effort 撤回临时消息；兼容接收 `user_id`/`uin`/`time` 但不伪造底层发件人与时间戳。
- **Satori**：`parseElements` / `renderElements` 解析渲染 XML（限制最多 64 层标签、2048 节点、每标签 128 属性、全文 4096 属性）；媒体元素在 `helper/element/media-convert.ts` 本地化与转码（`audio` 走 `ensureSilk`，`video` 非 mp4 走 `transcodeVideo` 并在 `finally` 清理独占临时目录）。
- **KuroBridge**：仅保留 `text` 原文、`at`、`@全体`、`image`/`face`/`reply` 占位，其余跳过，结果空白不发。
- **Milky**：收向 12 种（未知跳过），发向 10 种；`forward` 顶层段由组装链分流，混发或嵌套显式拒绝；`json` → `light_app`，`xml` → `xml`。

## sysmsg 解码与识别

`Msg/onRecvSysMsg` 是群名片/精华/表情回应等系统事件的总闸，payload 为带符号 `int8` protobuf 字节数组。共享层位于 `src/internal/domain/sysmsg.ts` 及同名子目录（`proto-wire.ts`、`envelope.ts`、`pipeline.ts`）：

1. **解码（`decodeProtoTree`）**：手写 wire-format（支持 varint 0 与 length-delimited 2，BigInt 保 64 位；定长 wire 1/5 跳过；深度限 16、每层限 256 字段、单 varint ≤ 10 字节；wire 3/4、截断或 field 0 整块失败）。
2. **收窄（`narrowSysMsgBlobs`）**：接受批数组 / 单块裸数组 / TypedArray，逐项 `& 0xFF`。
3. **识别（`recognizeSysMsg`）**：按 `msgType:subType` 查各协议识别表，产出三态——`notice`（命中且提取成功）/ `observed_unnamed` / `unknown`；后两者只打结构化校准日志，不广播半成品。
   - OB11 识别表：`732:21`（群名片 `group_card`）。
   - Milky 识别表：`732:16`（表情回应 `group_message_reaction`）、`732:1`（精华设置快路径 `group_essence_message_change`）。
   - 已观测未命名：`528:349`、`528:381`、`528:382`（多端同步族）。
4. **通用管线（`processSysMsgBlob`）**：OB11 与 Milky 共用（解码失败日志级别差异：OB11 `warn` / Milky `debug`）。`732:1` 的 protobuf 字段提取（`extractEssenceSetSysMsg`）留在 `src/internal/domain/essence.ts`，其上的列表 diff 由 kernel `EssenceListSync` 承担（ADR-028）。

## 跨协议共享域原语（`src/internal/domain/`）

- **`uid-uin.ts`**：`toUin`/`toUinString`/`numericUin`、带 `self.uin ↔ self.uid` 快捷路径的批量转换 `resolveUinToUidBatch`/`resolveUidToUinBatch`、`collectGroupNotifyUids`，以及 `resolveUidToUinWithFallback`（批量 `uidToUin` 后对未命中前 `MAX_PROFILE_LOOKUPS` 条调资料兜底，OB11/Milky 共用）。
- **`group-member.ts`**：`resolveGroupMemberByUin`（自身快捷路径 → `uinToUid` 查缓存/API → 回退成员列表精确匹配，OB11/Milky/Satori 共用）。
- **`raw-message.ts` / `text.ts` / `gray-tip.ts`**：数组规范化与 `toUnixSeconds`（Windows 毫秒 / Linux 秒归一）、`subscribeRawMessages`（支持 `includeRevokeUpdates` 订阅 `Msg/onMsgInfoListUpdate` 中含 `revokeElement` 的撤回更新并按会话+`msgId`/`msgSeq` 有界去重，过滤普通 `sendStatus` 更新）、NT 原生字段空串与省略择一取值、`hasGrayTip`/`findRevokeElement`/`parseJsonGrayTipNudge`（`busiId="1061"` 戳一戳结构解析与 UID 收集）。
- **`startup-cutoff.ts` / `buddy-req.ts`**：`STARTUP_GRACE_SEC`（5s）与 `startupBaselineSec`（四协议共用拦截重连历史消息）；`processInboundBuddyReqs` 与 `BuddyReqDedup`（好友申请过滤去重）。
