# @napuketto/network 传输生命周期与可靠性

> 本页说明 HTTP 服务生命周期、HTTP 出站上报队列、WebSocket 可靠性机制以及 SSE 帧与流生命周期。
> 面向 `@napuketto/network` 贡献者；模块边界与导出清单见 [architecture.md](./architecture.md)。

## HTTP 请求与服务生命周期

- `open()` 仅在监听成功后完成；监听错误（如端口占用）reject，回收尚未监听的 HTTP/WS 资源后允许重试。并发 open/close 去重，close 等待正在进行的启动。
- `close()` 先停止接受连接，等待 respond 的普通请求以 HTTP 503 结束；同端口 WS 发送 1001 关闭帧。最多等待 250ms 后强断剩余连接（含流式响应、未完成请求体、未完成升级、未配合 WS），释放监听器和 WebSocketServer；重复关闭安全，可再次启动。
- `timeoutMs > 0` 从普通 JSON 请求进入分发开始计时，超时回 HTTP 504；缺省或非正数不启用。`onRawRequest` 在 `authorize` 之后、JSON 解析之前运行（支持同步或异步返回 `Response` 短路），已返回的 `Response`（含合法 SSE）不适用此超时。
- 请求体缺省上限为 16 MiB。`bodyLimitBytes` 接受 1 到 67108864 字节范围内的整数，非法值回退到缺省值。普通请求的非空正文声明媒体类型时须使用 `application/json`（允许 `charset=utf-8` 等参数），其他媒体类型回 HTTP 415。缺少该头的请求仍尝试解析 JSON，无正文仍回 HTTP 400。
- 服务可显式允许空正文透传为 `undefined`，路径路由上下文可读取解析后的查询参数。
- Node HTTP server 缺省同时允许 128 条连接，收齐请求头限时 10 秒、收齐整个请求限时 60 秒、空闲 keep-alive 限时 5 秒。分别用 `maxConnections`、`headersTimeout`、`requestTimeout`、`keepAliveTimeout` 覆盖（超时单位毫秒，接受 1 到 2147483647 整数，请求头限时最多等于整个请求限时），非法值回退到缺省值。
- respond 首次有效响应生效；超时、断开、关停或首次响应之后的迟到/重复调用均忽略，不再序列化载荷。同步 handler 异常或响应序列化异常回 HTTP 500；已响应时保持首个结果。超时/关停不取消协议层已开始的业务操作。

## HTTP 出站上报

- 每个实例同时处理 1 条，最多保留 64 条等待事件。活跃与等待事件的序列化 UTF-8 正文合计最多 32 MiB。超出任一预算时同步回报拒收，保留已接纳的 FIFO 顺序。每条事件最多尝试一次投递，各目的地址独立。成功与失败响应均取消未使用的正文。
- `timeoutMs` 从事件提交开始计时，包含排队、请求和响应清理，默认 5 秒。正整数可配置，非法值使用默认值。超时事件出队后经 `onError` 回报。
- 构造时校验目标 URL，仅允许 HTTP 和 HTTPS。重定向作为投递失败经 `onError` 回报。
- 新建实例可立即使用。显式 `close()` 拒绝新事件、丢弃队列并取消活跃请求，等待本地清理完成。关闭主动丢弃的已接纳事件静默结束；调用方可用 `open()` 重开。

## WebSocket 连接可靠性

- WsClient、独立 WsServer 和同端口升级的入站单消息缺省上限同为 32 MiB。独立客户端和服务端用各自的 `maxPayloadBytes`，同端口用 `wsMaxPayloadBytes`（仅接受 1 到 2147483647 整数，否则用默认上限）。客户端每次连接和重连均执行上限，握手限时 15 秒；客户端和两个服务端默认禁用消息压缩。
- 独立 WsServer 的 `path` 沿用 ws 的精确路径匹配（忽略查询串）；路径不符回 HTTP 400。WsClient 和独立 WsServer 忽略请求分发异常及无法序列化的响应，保留连接供后续消息使用。
- 独立 WsServer 关停时停止接入和判活，向现有连接发送 1001，共用 250ms 宽限期，到期终止未完成关闭的 WS 并断开剩余 TCP。
- `WsServer` 和 `WsClient` 可配置 `heartbeat`。连接建立或收到匹配 pong 后等待 `intervalMs` 再发 ping，每条连接只等一个 pong，接受内容与当前 ping 相同的回应。两项定时值按整数毫秒钳制在 1 到 2147483647（`intervalMs` 缺省回退为 1ms，`pongTimeoutMs` 缺省取 `max(intervalMs, 1000)` 毫秒）。超时立即断开；连接关闭或主动停止时清理定时器。省略 `heartbeat` 时不发起探测。
- `sendWsText()` 只尝试向 OPEN 连接写入文本。逐连接按 `bufferedAmount`、新帧 UTF-8 字节数及 14 字节帧头余量检查，缺省上限为 32 MiB（正整数 `maxBufferedBytes` 可覆盖）。超限立即终止该连接，不写入新帧也不等待关闭握手排队；对端通常观察到 1006，缓冲中尚未发出的事件可能丢失且不重放。
- 客户端首次自动重连仍等 `delayMs`。后续连续失败的目标等待时间每次翻倍，上限 `maxDelayMs` 缺省 30 秒且至少容纳一次 `delayMs`；从第二次尝试起在目标值的 `1 - jitterRatio` 到 `1` 倍之间均匀取样（缺省抖动比例 0.2，0 可关闭）。`maxAttempts` 限制连续自动重连次数，成功后重置。显式 `close()` 取消待重连与正在连接的 socket；调用方可再次显式 `open()` 并重新开始计数。

## SSE 帧与流生命周期

- 含 CR 或 LF 的事件名会导致该帧被丢弃。正文按 CRLF、CR 或 LF 分行，每行加 `data: ` 前缀，空行也保留。
- 每条流最多缓存 1 MiB UTF-8 帧。缓冲剩余空间不足时丢弃新帧、关闭流并立即退订，已排队的帧仍可读完。主动关闭、消费端取消或写入失败均只调用一次退订函数，包括接入回调返回前已同步关闭的情况。

## 分发失败

- 广播按注册项回报 `broadcast`，同步异常或异步拒绝都不阻断其他传输。
- WS 客户端与服务端共享 `onDispatchError`，区分 JSON 解析、处理、编码和写入错误。回调只接收固定类别，便于上层分传输限频，诊断自身的错误与业务隔离。
- 已解析请求在处理失败或响应不可编码时，可由协议层 `failureResponse` 生成一次失败响应。已发送响应或套接字异常时不重发，避免重复回执。
