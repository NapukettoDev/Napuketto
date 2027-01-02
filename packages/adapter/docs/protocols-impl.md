# @napuketto/adapter 四协议内部实现机制

> 本页说明 OneBot 11、Satori、KuroBridge、Milky 在 `@napuketto/adapter` 内的事件管线、连接管理与传输装配实现细节。
> 面向 `@napuketto/adapter` 贡献者；对外配置、动作与事件规格见根 [docs/protocols/](../../../docs/protocols/)。

OneBot 11 和 Satori 的传输用例在回环地址请求系统分配端口，客户端读取已启动监听器的实际地址。

## OneBot 11 内部实现

用户规格见 [onebot11.md](../../../docs/protocols/onebot11.md)；源码在 `src/onebot11/`（`action/` 按 message / group / friend / system 拆领域，错误码映射与 `resolveTargetPeer` / `fetchMsgById` 收在 `action/base-action.ts`）。

- **HTTP 动作路由**：`POST /{action}` 读取 JSON 参数，空正文等同空对象。`GET /{action}` 根据动作 schema 解析查询参数。根路径 `POST /` 继续接收 `action`、`params` 与 `echo`。
- **发送纯文本**：`send_group_msg`、`send_private_msg` 和 `send_msg` 在 `auto_escape: true` 时将字符串作为单个文本段原样发送。默认按 CQ 码解析字符串及其实体。
- **ID 参数校验**：`positiveIdSchema` 接受正安全整数与纯十进制正整数字符串并统一归一为 `number`，拒绝空串、空白、前导零、`0`、负数、小数、科学计数法、布尔值及超出安全整数范围的值，覆盖全部复用 `group_id` / `user_id` 的 OB11 动作。
- **群历史游标**：省略或传 0 时从最新消息开始。指定游标时优先查同会话的 QQ 消息序号，兼容已登记的 OB11 消息 ID。查询包含锚点，原生单页不足时继续向前读取。
- **事件与引用解析**：入站 `reply` 同时提取有效的 `msgId` 与 `msgSeq`，优先复用同会话已登记的 `msgSeq` 映射或已知同会话 `msgId`；未命中且含有效 `msgSeq` 时 fail-soft 拉取近段 60 条历史按同会话 `msgSeq` 精确匹配真实消息并登记，仍未命中再回退到 `msgId` 幂等分配；彻底无有效 ID 时 `canonicalToSegment` 返回 `null` 跳过（绝不下发 `id: "0"`）。`get_msg` 读回时校验会话与目标 `msgId`，`get_msg` / 历史查询同步应用上述引用解析。
- **请求与去重**：群请求通过 `flag` 回传通知 `seq` 并附带 `doubt`，审批按指定队列查询（旧调用在两队列查找唯一待审项）。好友申请按 `processInboundBuddyReqs` 过滤已读/自己发起/历史积压，并用 `${friendUid}:${reqTime}` 去重（上限 512，跨 `reloadTransports` 保留）；`comment` 取 `extWords ?? words`。
- **撤回与精华**：撤回保留灰条原生 ID 与 `seq`，仅同会话已登记原生 ID 复用 OB11 ID（否则 `message_id = 0`）。精华事件由 kernel `EssenceListSync` 列表 diff 发射，反查 `message_id` 后再次校验任务有效性。`get_essence_msg_list` 通过群号及消息序号查询本地已登记的 OB11 `message_id`，未登记的列表项保留 `0`。
- **出站连接容错**：反向 WS 首连失败 via `internal/infra/outbound-open.ts` 仅 warn 并后台退避重连，不阻塞宿主启动；Webhook 由独立 `HttpClient` 按配置序号串行投递。

## Satori 内部实现

用户规格见 [satori.md](../../../docs/protocols/satori.md)；源码在 `src/satori/`。

- **带内 WS 鉴权（`SatoriEventHub`）**：Satori 握手期无凭据，hub 接管 `wsServers` 的 `send`/`open`/`close`，仅向完成 `IDENTIFY` 且 `tokenEquals` 匹配的连接推送 `EVENT`（10s 未认证或失败关闭 `4004`，空 token 视为直接认证）。已认证连接使用 `sendWsText` 发送，超限终止该连接不重放；非登录事件 `login.sn` 固定 `0`。
- **频道归属**：事件和群缓存提供已知频道类型。群详情异常时可用群列表或已知好友确认归属，未知频道返回错误并保留后续重试机会。群名可由群列表补齐。
- **消息实体与 ID 校验**：先识别消息标签，再对文本节点和属性值解码实体，序列化时统一转义。群、用户动作与频道动作共用数字 ID 校验，非法 ID 返回 HTTP 400。
- **分页与游标**：`message.list` 沿已接线方向读取较早消息，排除锚点，默认 50 条、上限 100 条；仅当存在下一条不同消息时才返回 `prev` / `next`；不支持的方向返回参数错误。
- **表态与媒体**：`reaction.create` / `reaction.delete` 委托 `MsgApi.setMsgEmojiLikeById` 精确查询 `msgSeq` 并写入表态（删除仅支持自己的表态）。挂载 `mediaProxy` 时，`HttpServer.onRawRequest` 承接鉴权后的 `GET /v1/proxy/*`（复用 `internal:qq/<账号>/_tmp/<条目>/<文件>` 校验与 `leaseInternalMedia` 租约打开只读流，按魔数/扩展名返回 `Content-Type`），且 `READY` 与 `POST /v1/meta` 声明 `proxy_urls: ["internal:"]`。

## KuroBridge 自建连接层

用户规格见 [kurobridge.md](../../../docs/protocols/kurobridge.md)；源码在 `src/kurobridge/`。

- **独立连接（`KurobridgeConnection`）**：使用 Node 内置 `WebSocket`（不复用 `network.WsClient`，ADR-021），实现 `kurobridge-ws.v1` 子协议握手、每次 open 重发 `hello`、15s 应用层 ping 与 close-code（`1002`/`1008` 或 `hello_ack ok:false` 永久停止，其余 1s–60s 退避）重连。只向服务端发送 token，本地不新增校验路径。
- **会话与 pending 映射**：命令与查询分别最多保留 256 个待回执请求（60s 失效，满表淘汰最早项），收到 `command_result` 按 UUID 找回群号渲染回群（支持 `chunkIndex` / `totalChunks` / `isFinal` 分段缓冲至末片合并；超过 1500 UTF-16 码元截断）。纯出向协议不建 `EventBroadcaster`，收向订阅共用 `subscribeRawMessages`。协议 schema 在 `schema.ts` 内本地维护（1.0.0 冻结）。

## Milky 单端口传输

用户规格见 [milky.md](../../../docs/protocols/milky.md)；源码在 `src/milky/`。

- **单端口复用与优雅关停**：`HttpServer` 通过 `onRawRequest` 承接 `GET /event` SSE，通过 `onUpgrade` 承接同端口 WS 升级（非 `/event` 或禁用 WS 返回 `404`，鉴权失败 `401`，非法目标 `400`）。关停时先注销广播、取消 Webhook 并结束 `MilkyEventHub` 的 SSE/WS，再关闭 `HttpServer`（并发 `close` 去重幂等）。
- **群查询和消息历史**：群详情和成员列表的 `no_cache` 走即时查询并回填群缓存。历史请求继续读取原生短页，跳过 `hasGrayTip` 灰条占位消息并继续推进游标，使用下一条未返回有效消息作为 `next_message_seq`。群消息优先读取群详情，详情不可用时使用群列表中已有的名称和人数；私聊 `message_receive` 经 `MilkyEnrichment.fillFriendEntity` 缓存回填好友实体，私聊 `get_message` / `get_history_messages` 同样从好友缓存按对端 `peerUid` 回填 `friendEntity`（失败仅退回 `peerName`，仅对端消息可退回 `senderNickname`，避免己方消息把 `friend.nickname` 错填为 Bot 自身昵称）。
- **版本和错误响应**：`get_impl_info` 默认使用 adapter 包的构建版本，装配时可显式指定。未知 API 返回 HTTP 404 与 Milky JSON 错误信封。
- **资源链接与上传错误**：`get_resource_temp_url` 对非链接形态的资源返回 `-404`，错误文案省略调用方提供的资源标识。`upload_private_file` 的媒体解析和闪传错误保留错误码，对外文案省略文件路径。
- **索引与空转**：接收链路维护双向 `seq ↔ msgId` 索引（FIFO 4096，未命中扫近段历史 60 条）与转发索引 `resId → 位置`。`enabled = false` 时完全空转，热更新停止后按新配置重建；WebHook 按配置序号记录失败，不打凭据与正文。
## 群列表查询

OneBot 11、Satori 与 Milky 的群列表动作从同一会话的群缓存读取。冷缓存与 IPC 共用在途刷新，已知空列表可直接返回。OneBot 11 的 `no_cache` 显式请求刷新，Satori 的 `guild.get` 复用群详情缓存。
嵌入式调用方未注入群缓存时，三协议列表和 Milky 置顶群查询使用 `GroupApi.getGroupListSnapshot()` 读取真实快照。未收到快照按查询失败处理，收到空快照按空列表返回。
