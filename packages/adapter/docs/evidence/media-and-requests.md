# @napuketto/adapter 媒体隔离、缓存与请求分页验证

> 本页汇总协议媒体出站隔离、本地媒体根授权、`MediaCache` 生命周期及群请求/分页的测试验证范围与已知边界。
> 对应机制见 [media-and-cache.md](../media-and-cache.md) 与 [protocols-impl.md](../protocols-impl.md)。

## 协议媒体出站与本地隔离验证

- **出站策略验证**：`downloadPublicUrl` 与 `downloadUrl` 覆盖逐跳 IPv4/IPv6 校验、同源保留请求头、跨源丢弃请求头、15s 超时、30 MiB 响应上限与 5 次跳转限制；IPC 动作桥验证动态加载的 OB11 schema 对 `outboundPolicy = "compat"` 的放行与非法值拒绝（退出码 `78`）。
- **各协议动作覆盖**：
  - OB11：`download_file`、`set_qq_avatar` URL、`get_image` 缓存回源均受 `outboundPolicy` 约束（`get_image` 拒绝下载时保留原 URL）。
  - Satori：`message.create` 的 `img`/`audio`/`video`/`file` 经统一资源解析执行出站策略；`message.get` 导出的 `internal:qq/<账号>/_tmp/<条目>/<文件>` 可被 `message.create` 复用，跨账号/过期引用拒绝。
  - Milky：`send_private_message`、`send_group_message`、合并转发、头像、群公告图、群文件与私聊文件的 HTTP(S) URI 均执行策略。
- **本地媒体授权与句柄核验**：`src/internal/infra/local-media.ts` 覆盖缺省拒绝、授权裸路径与 `file://` URI、相邻目录歧义、junction/符号链接与硬链接策略；Linux 通过 `/proc/self/fd`、Windows 通过真实路径与卷/文件标识防止打开后替换源文件。
- **`MediaCache` 生命周期**（`tests/internal/infra/media-cache.test.ts`）：真实文件系统与可控时钟覆盖 24h 引用 TTL、512 MiB 根容量上限、并发引用计数、存活进程租约保护、部分下载/转码失败清理、重启遗留 `.part`/`.napuketto-video-*` 回收，以及协议 `stop`/IPC 退订时 `unref` 定时器的释放。

## 群请求、消息身份与 Satori 分页验证

- **群请求与队列隔离**：OB11、Milky 与 Satori 群审批动作在正常/可疑两队列下覆盖邀请与申请、旧 `seq` 重名歧义报错及原生错误传播。
- **Satori `message.list` 分页**：排除游标锚点并独立处理页内顺序与续页方向；仅当确认还有更早或更晚消息时才返回 `prev` / `next`，末页省略对应令牌，不支持的方向返回 HTTP 400。
- **禁言时长与好友身份**：kernel 群管理接口接收非负整数秒（`0` 解除），OB11 省略默认 1800 秒，Milky 为非负 int32 秒（省略解除），Satori 毫秒输入正时长向上转为至少 1 秒；好友列表在部分 UID→UIN 未命中时保留 UID 与资料，UIN 为 `null`。

## 剩余真机待验条件

- 真实 QQ 测试账号下的多进程并发目录替换压测、原生头像/闪传/端到端富媒体消费、群普通/可疑队列真机回调与最大禁言时长边界仍需在授权双平台环境复核。
