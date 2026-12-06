---
"@napuketto/network": patch
"@napuketto/adapter": patch
---

修复 Satori 媒体代理、三协议撤回事件订阅、入站戳一戳翻译与 Milky 私聊好友实体回填：

- `@napuketto/network`：`HttpServer.onRawRequest` 支持返回 `Promise<Response | undefined>`（保持鉴权在前、协议无关）。
- `@napuketto/adapter`：
  - 实现 Satori `GET /v1/proxy/*`（兼容原始与 URL 编码路径、租约校验与跨账号隔离）并开通 `POST /v1/meta` 与 `READY.proxy_urls` 中的 `"internal:"` 前缀。
  - 接入 `Msg/onMsgInfoListUpdate` 含 `revokeElement` 的撤回更新至 OB11 / Milky / Satori 事件管线，补齐有界幂等去重并校准 Satori/Milky 撤回群/私聊标识与操作者解析。
  - 支持 `grayTip` `subElementType=17`（`jsonGrayTipElement.busiId="1061"`）入站戳一戳翻译为 OB11 `notice.notify.poke` 与 Milky `friend_nudge` / `group_nudge`。
  - 为 Milky 入站私聊 `message_receive` 补充 TTL 缓存好友实体回填与 `peerName` / `senderNickname` 兜底，并过滤 `get_history_messages` 中的灰条占位消息避免翻页边界重复。
