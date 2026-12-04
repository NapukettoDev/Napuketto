# @napuketto/loader

Napuketto 引导组件——**自建宿主**：标准 Node + stub 直接 `dlopen` `wrapper.node` 并启动 kernel，不拉起 QQ、不注入。Windows 用 PE `QQNT.dll`，Linux 用 `libnapuketto_stub.so` + `LD_PRELOAD`。

## 模块概览

- `shared/` — 最底层工具：日志 / 数据根 / 包根与版本元数据 / 类型守卫
- `contract/` — 跨进程契约：IPC schema（zod 单一来源）、原生噪音行判定、协议键与 QR 标记
- `lifecycle/` — 进程治理：单实例锁 / cmdline 探活 / 优雅关停
- `artifacts/` — 腾讯产物获取链：定位安装 / 版本清单 / 下载 / 解包
- `boot/` — 宿主装配与拉起：环境变量白名单、平台 node 与 stub 解析、`launchSelfHost`
- `host/` — 自建宿主运行时：入口 `self-host`，内部按 `runtime` / `bootstrap` / `auth` / `protocols` / `ipc` 分层

## 约束

- 编译期仅依赖 `zod`，运行期动态 `import` kernel / adapter / network；`native/` 为私有 Git Submodule（`git submodule update --init --recursive`）。

## 文档索引

- [artifacts-and-platform.md](./docs/artifacts-and-platform.md) — 分层架构、QQ 产物定位解包管线、Windows/Linux 平台分支与环境变量白名单
- [lifecycle-and-host.md](./docs/lifecycle-and-host.md) — 实例锁、PID 校验、统一关停、沙箱边界与退出码契约
- [ipc-and-protocols.md](./docs/ipc-and-protocols.md) — IPC 行协议、OB11 容器桥、软重登相位机、协议装配与编译期守卫
- [evidence/native-and-extract.md](./docs/evidence/native-and-extract.md) — `dlopen`/解包/锁/非 Node 宿主探针、CDN 边界与样本
- [evidence/host-verification.md](./docs/evidence/host-verification.md) — 宿主环境、合成 addon 进程链、打包与签名独立重建验证
