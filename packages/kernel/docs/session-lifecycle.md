# @napuketto/kernel 登录状态机与二维码生命周期

> 本页说明快速登录超时兜底、二维码交付路径、文件权限生命周期与 session 启动序。
> 面向 `@napuketto/kernel` 及 `@napuketto/loader` 贡献者；源码位置 `packages/kernel/src/runtime/login/`。

## 登录与快速登录超时兜底

一个 core 同时只持有一次登录，宿主退出后丢弃迟到的原生结果。普通启动在初始化之后读取一次历史列表，扫码启动跳过历史查询。空历史列表允许回退扫码。挂起的原生快登入口无法取消，超时后必须结束旧宿主。扫码手动刷新和过期刷新共用在途请求及整轮上限。

会话激活绑定已采纳的 UIN 和 UID，并且需要本代 `init → start` 完成信号及消息服务。启动异常或就绪超时终止装配。未验证可在同一原生会话重绑账号时，通过重启切换。

- 显式指定的账号缺失时抛 `NOT_FOUND`，不会回退到其他历史账号。网络错误允许在 MSF 就绪后重试，初次尝试计入三次总上限。
- `quickLogin` 对 `getLoginList` 与每次 `attemptQuickLogin` 用 `raceWithTimeout` 包裹，默认 `QUICK_LOGIN_TIMEOUT_MS = 20_000`（`QuickLoginOptions.quickLoginTimeoutMs` 可配）。
- 快登超时返回 `LOGIN_TIMEOUT`，旧宿主关停时丢弃仍挂起的原生 promise。
- `QrLoginSession.start` 的 `quickUin` 路径在 `quickLoginWithUin` **之前**先 `restartTimeout()`，保证挂起时 120s 兜底计时存在；超时 failed 后迟到结果不得复活会话或重复出码。

## 二维码交付与生命周期

- 二维码数据只经两条预期路径交付：`CoreLoginOptions.onLoginProgress`（loader 再转 IPC `qr` 帧或 `NAPUTO_QR` 标记行）与终端渲染；日志、事件与诊断动作不承载二维码 URL。
- 默认落盘位置是账号目录下独占的 `cache/qr/qrcode.png`，目录按 `0o700` 创建、文件按 `0o600` 写入，并在写入前拒绝符号链接。该文件是本次登录尝试的临时材料：登录成功、失败、超时或 `stop()` 时删除。
- 调用方显式传 `qrCodePath` 视为自行接管生命周期：仍按 `0o600` 写入并拒绝符号链接，但登录结束时保留，由调用方清理。
- 日志只记录二维码图片路径与状态，不记录 `qrcodeUrl`、登录 URL 或票据原文；结构化脱敏同时覆盖 `qrcodeUrl` / `qr_code_url` / `qrcode_url` 字段，防止调用方绕过。

## 验证边界

- 单元测试覆盖默认落盘 `cache/qr/qrcode.png`、登录结束与 `stop()` 删除、显式 `qrCodePath` 保留及 `log-redaction` 结构化字段保护。
- 原生 `onQRCodeGetPicture` 的 URL 形态与过期自动刷新频率需在真实 QQ 环境复核。
