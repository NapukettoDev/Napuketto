---
"@napuketto/kernel": patch
"@napuketto/adapter": patch
---

校准 QQNT 9.9.37-54395 五项原生行为与协议适配：
- 修复 `fetchMessages` 历史查询方向（`queryOrder=true` 并归一化为新→旧降序）并补充 `fetchSingleMsg` 作为 Milky 按 `msgSeq` 反查兜底
- 适配 `getGroupRemainAtTimes` 原生 `atInfo` 大写计数键（`RemainAtAllCountForUin` / `RemainAtAllCountForGroup`）
- 按实测签名修正群聊/私聊 `sendNudge` 参数契约，并在 `unwrap`/`unwrapResult` 缺失 `errMsg` 时保留 `result` 错误码
- 合并转发改用 `multiForwardMsgWithComment` 发送与 `getMultiMsg(peer, msgId, msgId)` 回查，支持 `MULTI_FORWARD` 与 `com.tencent.multimsg` ARK 解码为 canonical `forward`，OB11 `get_forward_msg` 同时支持 `resId` 与 `message_id`
- 群文件上传改走 `sendMsg(ElementType.FILE)` 实际落入群根目录，并记录 `RichMediaService` 未暴露群文件下载直链的原生边界
