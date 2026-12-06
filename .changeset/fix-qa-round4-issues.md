---
"@napuketto/kernel": patch
"@napuketto/adapter": patch
---

修复私聊戳一戳目标参数、Satori 灰条过滤与撤回 ID 一致性、OB11 私聊昵称回填并同步 Satori 媒体代理构建产物：

- `@napuketto/kernel`：修正 `MsgApi.sendNudge` 私聊参数映射为 `(peer, nudgeTargetUin, peerUin)`，默认戳好友（`isSelf` 时才传 `callerUin`）。
- `@napuketto/adapter`：
  - Milky `send_friend_nudge` 透传 `is_self` 参数至 `MsgApi.sendNudge`。
  - Satori 入站灰条拦截覆盖全部 `grayTip` 子类型（含 `subElementType=17` 戳一戳与其余系统灰条），仅将可翻译事件交由灰条管线处理，避免广播畸形 `message-created`。
  - Satori 维护有界 `msgSeq ↔ msgId` 索引并支持历史/单条兜底反查，使 `message-deleted.message.id` 与 `message-created` / `message.get` 的 64 位 `msgId` 空间一致。
  - OB11 入站私聊消息在原生 `sendNickName` / `sendMemberName` 为空时，通过好友列表 TTL 缓存与 `peerName` 兜底回填 `sender.nickname`。
  - 重新构建 `@napuketto/adapter` 产物以同步 Satori 媒体代理 `GET /v1/proxy/*` 与 `/v1/meta` `proxy_urls` 支持。
