# @napuketto/loader 实例锁、关停治理与退出码

> 本页说明 `@napuketto/loader` 的单实例锁、PID 校验、统一关停流程、外部调试沙箱、内联配置与退出码契约。
> 面向 `@napuketto/loader` 贡献者；源码位置 `packages/loader/src/lifecycle/` 与 `packages/loader/src/host/bootstrap/`。

## 实例锁与进程治理

- **原子获取与变更互斥**：以账号数据目录为粒度，`instance.lock` 记录 `pid`、`startedAt`、`cmdline` 与随机 `owner` 令牌；临时记录写完整后原子发布。同目录短时变更目录串行化检查、回收、发布和释放。
- **PID 合法性与回收**：锁内 `pid` 与 `runtime.json` 中的 `pid` / `selfHostPid` 统一按 `isValidPid` 校验（安全整数 `1..0x7fffffff`），非法值直接拒绝，不送入 `process.kill` 或 PowerShell / `/proc` 查询。PID 死亡（`ESRCH`）或已确认命令行不同可回收；存活但命令行无法查询或旧锁无 `cmdline` 时保守保留占用。
- **所有权与清理**：释放必须匹配本进程取得的所有权令牌（退出回调捕获注册当时的令牌，即使同 PID 重新取锁也只清理对应代）。只读预检保留损坏或过期记录，成功获取时才替换。一个账号数据目录只允许一个实例，不提供绕过开关。

## 统一关停与停止哨兵

- 信号（SIGINT / SIGTERM / SIGBREAK）、全局与单账号停止哨兵（`<数据根>/napuketto.stop` 或 `<数据根>/napuketto.stop.<uin>`，mtime 晚于进程启动才触发）、IPC stop/restart、父进程断管、OB11 进程控制与引导失败均进入同一关停。
- 首次触发决定退出码，后续请求共享完成结果。关停顺序：停止接收 IPC 与心跳、取消探测 → 停止协议与 IPC 转发 → 释放桥、缓存与监听器。每个异步清理钩子最多等待 1.5 秒，整个关停最多 7 秒，超时后继续后续清理并在总时限强制退出；退出前冲刷 stdout，最后释放账号锁。

## 宿主引导与外部调试沙箱

- 自建宿主动态导入 kernel（`NAPUKETTO_KERNEL_ENTRY`）后调用 `prepareSelfHost` 完成原生加载与 O3 激活，随后解析 appid、装配 engine 与启动会话；kernel 缺少该入口时在原生引导阶段报错退出。
- 调试入口通过 `NAPUKETTO_SANDBOX_ROOT` 启用写入边界，自建宿主继承沙箱内临时目录与用户数据目录，工作目录仍由 CLI 设为沙箱数据根。

## 内联配置与退出码契约

- 登录故障经 IPC 上报具名错误码。明确可恢复的网络故障以 `75` 退出，登录重启请求以 `79` 退出并携带待应用的选项。超时的原生快登、需要人工处理的登录结果及会话启动失败结束当前宿主，由操作方决定下一轮。
- `NAPUKETTO_SMOKE=1` 是一次性实机冒烟开关，会主动发送消息。宿主读取并消费标记，启用时记录开关已生效。

- **配置来源优先级**：`NAPUKETTO_CONFIG_JSON` > `NAPUKETTO_CONFIG` > `<账号目录>/napuketto.toml`。内联生效时零 TOML 读写（`cfgFile` 返回哨兵 `"<inline>"`），坏内联回退文件形态并记日志。
- **错误传播与退出码**：
  - `0`：哨兵、信号或 IPC/协议请求式关停。
  - `78`（`EX_CONFIG`）：协议段 seed zod 校验失败包装为 `ConfigError`（不静态依赖 kernel），沿 `startProtocols` → `bootstrap` 重抛，宿主不自动重启。
  - `1`：其余引导或运行时致命失败（`bootstrap` 返回 `false`），原因写入 `<账号目录>/napuketto-boot.log` 并经 `logFatal` 写 `stderr`（不写 stdout，防止污染 IPC 协议行）；IPC 模式额外发送 `failed` 状态。
