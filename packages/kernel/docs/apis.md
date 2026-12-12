# @napuketto/kernel 业务 API 与消息契约

> 本页说明 `src/apis/` 业务 API 分层、`KernelError` 统一错误语义、发消息确认、表态与群请求身份约束。
> 面向 `@napuketto/kernel` 及 `@napuketto/adapter` 贡献者；源码位置 `packages/kernel/src/apis/`。

消息编解码的 canonical `at` 可同时携带 NT UID 与原生数字 UIN，供发送及协议层读取。

## 业务 API 与错误语义

`src/apis/` 按子域分组（`msg/`、`group/`、`social/`），顶层为 `index.ts`、`result.ts` 与拆平后的媒体 / Web 模块（`rich-media.ts`、`flash-transfer.ts`、`regular-file.ts`、`ticket.ts`、`web.ts`），共 11 个 Api 类（msg / group / friend / group-notify / richmedia / profile（含 `ProfileLikeApi`）/ recent-contact / ticket / web / flash-transfer）+ `stranger-info` 纯映射。

- **WebApi 资源预算**：从取得群空间 Cookie 后开始共用 10 秒 HTTP 期限，覆盖连接、响应头和正文读取；同一次精华分页或荣誉分组查询共用余下时间。每个成功响应最多读取 4 MiB 解压后的正文，支持传入 `AbortSignal`。非成功状态释放正文，精华保留已读页，荣誉继续读取其他类别。HTTP 超时映射为 `TIMEOUT`，取消、网络异常或正文超限映射为 `UNKNOWN`，非对象精华 JSON 仍为 `INVALID_PARAM`。
- **统一错误语义（ADR-009 / ADR-017）**：成功返回业务值；失败抛 `KernelError`，`code` 取 8 个枚举之一：`SEND_FAILED`、`PERMISSION_DENIED`、`NOT_FOUND`、`TIMEOUT`、`NOT_LOGIN`、`INVALID_PARAM`、`INVALID_STATE`、`UNKNOWN`。协议层只维护 `code → 协议错误码` 映射表。
- **`apis/result.ts` 唯一解包处**：`unwrap`（result 非 0 即失败）、`checkLooseResult`（原生返回形状宽松时用）、`unwrapResult`（按 `errMsg` 关键词映射语义码，未命中且为 `sendMsg` 时兜底 `SEND_FAILED`）。
- **`ConfigError extends KernelError`**：`code` 恒为 `INVALID_PARAM`，标记「配置未就绪」一族；CLI 与 self-host 以 `EXIT_CONFIG_INVALID = 78` 退出，与运行时崩溃区分，宿主免重启。
- **UIN 与 UID 解析**：运行时的 `GroupApi` 先查 `BuddyCache`，对剩余标识去重并批量查询群服务，再由 `ProfileApi` 单查补齐。`getUidByUin` 读取 `getUserDetailInfoByUin(uin).detail.uid`，`getUinByUid` 读取 `getUserDetailInfo(uid).detail.uin`。即使群服务返回 `Data Not Existed!`，也保留有效映射并继续补齐。每批最多对 64 个缺失标识发起资料查询，同时最多 4 个。单项失败或超出预算的标识从映射中省略。未注入回退依赖的 `GroupApi` 保持群服务错误传播。

## 消息发送与表态

- **戳一戳**：原生方法接受三个位置参数。会话由 `Peer` 标识，后两个参数为 UID 字符串，原生拒绝时传播错误。
- **`sendMessage` 返回 `msgId`**：`MsgApi.sendMessage` 用 `generateMsgUniqueId` 生成 id 塞进 `peer.guildId`、首参传 `"0"`，再等 `Msg/onMsgInfoListUpdate` 中 `sendStatus` 为 `2`/`3` 的确认（15s 超时）。`confirmSend` 按更新消息的 `guildId` 关联本次发送，忽略无关消息和非终态，状态 `0` 或超时均抛 `SEND_FAILED` 并清理监听与定时器。返回值取确认消息的 `msgId`，缺失才回退生成值（Linux wrapper 落库 id 与生成值不同，必须以确认消息为准，否则 `get_msg` / `recallMsg` 查不到）。
- **按原生消息 ID 表态**：`MsgApi.setMsgEmojiLikeById(peer, { msgId, emojiId, like })` 供 Loader IPC 和 Satori 共用。`msgId` 为非空原生字符串，`emojiId` 为十进制 QQ 系统表情索引，表情类型固定为 `"1"`。每次用 `fetchMsgsByMsgId` 查询并同时匹配消息 ID、会话类型和会话 UID，再用查到的正数 `msgSeq` 字符串调用 `setMsgEmojiLike`。错误码为 `INVALID_PARAM`（参数格式）、`NOT_FOUND`（会话内无匹配消息）、`INVALID_STATE`（无可用序号）。

## 群请求、好友与元素身份

- **群列表**：`GroupApi.getGroupList(force)` 兼容只触发刷新并返回空数组的旧契约。`getGroupListSnapshot()` 复用群缓存的快照查询逻辑，先监听全量或空列表事件，再触发原生刷新；共享同一实例上的并发查询。无注入通道时注册临时群事件桥，结束即释放。5 秒内未收到成功回执和完整快照时抛出 `TIMEOUT`。

- **待审批群请求**：引用由 `seq`、`groupCode`、`kind` 与 `doubt` 组成，区分机器人收到的邀请、管理员待审的邀请入群和主动申请。同一账号的请求事件、查询和审批保留队列来源；兼容按 `seq` 查找的调用方对多重匹配报错。审批只提交同意或拒绝，并传播原生调用失败。
- **群踢人**：`src/apis/group/group.ts` 组装 `kickFlag=0`，同时传 `kickList` 和 `kickListUids`，`refuseForever=false/true` 分别映射为 `optFlag=1/0`。
- **群详情**：刷新时以原生调用回执检查失败，等待同一群号的 `onGroupDetailInfoChange` 获取详情。先注册等待，覆盖原生回执之前到达的回调。
- **群成员列表**：`getAllMemberList` 返回 `result.infos` 的 Map，成员加入时间和最后发言时间可为数字或字符串。若原生标记未完成，按成员场景的 `{ uid, index }` 游标续拉，完成或失败后销毁场景。单查回填不代表成员列表已加载，强制拉取直接查询原生服务。
- **Canonical 提及与引用**：提及保留已知目标标识，缺目标时按文本保留显示内容；引用消息独立保留已知的 `senderUid` 和 `senderUin`。禁言采用非负整数秒，`0` 解除。
- **`TextElement` 的 at 字段分工**：`atNtUid` 是 `u_...` NT UID，QQNT 解析真实提及依赖它；`atUid` 只是数字 UIN 的冗余镜像，写入非数字会被 wrapper 归零成 `"0"`。发送方向单人 at 一律把目标写进 `atNtUid`（纯数字目标才写 `atUid`），`content` 归一为带 `@` 前缀的显示文本；接收方向优先读 `atNtUid`，缺失时才回退到非空且非 `"0"` 的 `atUid`，两者都无效则降级为普通文本（不把 `"0"` 传给下游 uid→uin）。`@全体` 是 `atType=1` + `atNtUid="all"`。
- **好友列表**：按明细、好友快照、批量 UIN 解析的顺序补齐 QQ 号。平铺列表与分类列表共用同一条路径。昵称或备注缺失时按 UID 批量读取好友服务的 Map，兼容同步或异步回填。批量解析失败或缺少个别映射时，仍保留好友的 UID、昵称和备注，未知 UIN 为 `null`。
- **置顶会话**：通过无参 `getRecentContactList` 请求刷新，再从无参 `getRecentContactInfos` 的 `relation` 读取当前会话，按会话类型和置顶标记筛选。

## 已知边界

- `downloadRichMedia` 对 `transferStatus != 2`（尚未下载）样本的下载行为未实测，实现按轮询策略防御。
- `onRecvOfflineFileMsg`、`onGroupEssenceListChange`、`Buddy/onBuddyReqChange` 的 payload 形状仍在 adapter 侧校准，未实证字段保持 `unknown`。
- `msg_emoji_like` 没有推送回调；读取面是否经 `onMsgInfoListUpdate` 携带或需轮询 `getMsgEmojiLikesList` 尚未观测。
- QQNT `9.9.37-54395` 的 `getUserDetailInfoByUin` 可在详情及内嵌资料中直接返回含星号的 UID。陌生人资料保留该原生值。按 UID 查询未返回详情时，UIN 解析返回 `null`，adapter 侧退化为 `0`。
