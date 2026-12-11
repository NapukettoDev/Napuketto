# @napuketto/kernel 缓存同步、配置原子保存与日志脱敏

> 本页说明 `GroupCache`/`BuddyCache`/`EssenceListSync` 缓存同步语义、`ConfigBase` 原子保存并发边界及 `pino` 凭据脱敏契约。
> 面向 `@napuketto/kernel` 贡献者；源码位置 `packages/kernel/src/runtime/cache/` 与 `packages/kernel/src/infra/`。

## 缓存层与群精华同步（ADR-008 / ADR-028）

- **只读消费原则**：`GroupCache`、`BuddyCache` 与 `EssenceListSync` 均按装配实例维护，由事件桥驱动主动更新；协议翻译层只读缓存、不在翻译函数里调 API。
- **好友快照标识查询**：`BuddyCache` 提供双向 UID 与 UIN 查询。仅使用有效的正整数 QQ 号，优先读取顶层 UIN，缺失或无效时读取 `coreInfo.uin`。新快照替换旧映射，退订清空映射。
- **群缓存生命周期**：群缓存清空、退群与停用会使对应在途请求失去写回资格。群列表原生全量快照替换列表，增量快照合并；空列表初始化也建立已知快照并清理群与成员缓存。协议与 IPC 共享一次在途原生刷新，等待全量列表或空列表事件；已知快照直接返回，显式强刷等待下一次快照。详情与成员请求按群隔离；主动退群或原生全量列表移除都会使其失效。
- **单群查询**：冷缓存下复用群列表刷新，只等原生确认请求，然后查询当前快照。上层可以立即回退到群详情或好友查询。
- **强制群查询**：详情刷新可绕过已存详情，成员全量刷新可绕过部分成员缓存并替换旧列表。同群全量请求复用在途查询，刷新期间收到的原生成员更新保留。
- **单成员回填**：先查已缓存成员和同群在途列表，再调单成员查询。原生单查没有提供成员时复用全量查询兼容旧构件。同群同 UID 的并发回填共享请求；查询期间的原生成员更新优先。
- **好友查询**：扁平列表与分类列表共享一次在途原生快照读取、读取失败后的原生刷新回退、好友资料与 QQ 号补全。结果交付后独立查询仍可读取新快照。
- **群精华列表同步（`runtime/cache/essence-cache.ts`）**：群精华列表缓存、首帧基线抑制与串行 diff 同步器（`EssenceListSync` / `diffEssenceList` / `narrowEssenceGroupArg`）归入 kernel 缓存层（ADR-028），adapter 只注入列表拉取与广播回调。每实例串行运行，等待队列最多 64 个群；同群等待任务合并，运行中的群至多追加一次拉取。队列满时丢弃新群触发、保留已排队任务与已有基线；停用清空等待任务与基线，退群清理对应群，失效任务不得写回或广播。

## 配置原子保存与并发边界（`ConfigBase`）

- `ConfigBase` 的 `load()` / `save()` 共用实例内 FIFO 队列，按调用顺序执行；`save(next)` 在调用时完成序列化与校验，保存独立快照，排队期间不读取调用方后续变更。
- 只有 `rename` 成功后才发布内存值；失败保留上次提交值，调用方收到拒绝，队列继续执行。队列静止且没有外部写入时，`get()` 与最后成功提交的文件一致（seed `load` 恢复 seed 除外）。
- 每次提交在目标同目录用唯一名称、`wx` 独占创建临时文件；POSIX 在写入敏感内容前设为 `0o600`（Windows 仍遵循 ACL）。写完并关闭文件后 `rename` 原子替换，失败清理本次拥有的临时文件，不触碰其他提交或历史遗留临时文件。
- 首次 `load()` 缺文件时在当前队列操作内提交默认值，不递归调用 `save()`，并发保存不会被迟到的默认值覆盖。seed 的 `load()` 仅使用内存、不读写文件，显式 `save()` 仍会落盘。
- **并发限制**：不同实例或进程间没有共享锁、版本检查或事务合并，最终文件由最后成功 `rename` 的写入决定；跨实例读改写须由调用方自行协调。保证针对正常运行期间的文件替换，不提供 `fsync` 掉电持久性。

## 结构化日志凭据保护

- `createLogger` 在 pino 完成序列化后、控制台格式化与文件分流前统一处理 JSON 记录。采用字段名集合与对象/数组遍历，覆盖配置账号数组、base、`child` / `setBindings`、错误自有字段及 `serializer` / `toJSON` 产物，不修改调用方对象。
- 敏感字段名大小写不敏感：`token`、`access_token`、`authorization`、`cookie` / `cookies`、`set-cookie`、`password`、`secret`、`ticket`，以及 QQ 票据 `clientKey`、`skey`、`p_skey`、`csrf_token`、`bkn`、登录二维码 URL `qrcodeUrl` / `qr_code_url` / `qrcode_url`，命中后整个值替换为 `[Redacted]`。`LoggerOptions.redact` 作为附加规则，不能关闭内置字段保护。
- `err` 使用 pino `errWithCause`，保留类型、message、stack、code 和结构化 cause，账号标识、端口、状态和重试等诊断字段保留。
- **边界**：不解析自由文本、字符串化 JSON、URL 查询串或消息正文中的凭据；调用方必须把凭据放入命名字段，禁止插值到 message / stack。JSON 处理失败抛不含原文的类型化错误，禁止将原始记录作为兜底输出。
