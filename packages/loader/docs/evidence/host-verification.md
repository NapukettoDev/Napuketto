# @napuketto/loader 宿主验证与构件核验

> 本页汇总 `launchSelfHost` 环境隔离、IPC 诊断与 PID 校验、合成原生宿主进程链以及打包/签名核验记录。
> 对应机制见 [artifacts-and-platform.md](../artifacts-and-platform.md) 与 [ipc-and-protocols.md](../ipc-and-protocols.md)。

## 宿主环境、诊断与 PID 校验

- **环境白名单（`tests/boot/launch-env.test.ts`）**：在 win32 与 linux 模拟输入下验证凭据、`NODE_OPTIONS`、`LD_PRELOAD`、`LD_LIBRARY_PATH` 不透传，代理/证书/日志/控制标记透传，`NAPUKETTO_*` 优先并过滤旧拼写，`qrOnly: false` 清除一次性扫码标记，Windows `Path`/`PATH` 去重。
- **IPC 诊断动作与原生拼写**：默认动作表无 `diag.*`，仅 `diagnostics: true` 时注册；反射调用受 allowlist 限制，`diag.richMediaTmpPaths` 只读不触发 setter。QQNT `wrapper.node` 原生方法拼写为 `getRichMeidaTmpPath`（`findstr /M /C:"getRichMeidaTmpPath" wrapper.node` 可复核），故 `diag.richMediaTmpPaths` 与内部调用保留该原生拼写。
- **PID 合法性**：`isValidPid` 拒绝 `0`、负数、小数、NaN 与越界整数；`readCmdlineForPid` 对非法值直接返回 `null` 而不触发 PowerShell / `/proc` 查询；CLI `runtime.json` 中 `selfHostPid` 非法时整条记录判非法。

## 合成宿主进程链验收

使用 `tests/host/bootstrap/fixtures/wrapper.c` 编译的独立 PE/ELF 测试 addon，在 Windows x64 与 Linux x64 运行：

```bash
HOST_TEST_ADDON=<测试 addon> node --test --test-reporter=dot packages/loader/tests/host/bootstrap/self-host-process.integration.mjs
```

覆盖完整引导时序（加载 → O3 注册 → 创建启动会话 → engine 初始化 → 登录 → `session.init` → `startup.start` → 缓存订阅与协议装配 → 原生监听 → IPC `ready` → 上报在线状态 → 监听释放与退出）。夹具在注册群监听时同步推送群列表，在 `setStatus` 中推送首条消息，核对 IPC 帧顺序、OB11 群成员角色与零群列表刷新。另覆盖缺入口、缺 O3、部分监听注册失败回滚与显式探测方法名落盘。

## 打包、容器与独立重建核验

- **Windows x64 补丁关闭路径（2026-12-11）**：用 llvm-mingw Release 重建自研 stub。`llvm-readobj --coff-exports` 和 `llvm-objdump -p` 对照旧构件，101 条导出与 98 条转发一致。独立进程仅以 `LoadLibraryW` 加载 stub，禁用时新构件同步返回 `NAPUKETTO_MEDIA_PATCH_SKIPPED=1`，加载前后均为 2 个线程且没有状态文件。旧构件通过新写入的 `disabled_by_env` 状态文件确认禁用。此检查未加载 QQ 或 `wrapper.node`。
- **打包核验（[pack-loader.ts](../../../../tooling/release/pack-loader.ts)）**：打包并逐字节比对双平台 stub 与原生提交 gitlink、宿主 CJS 入口及发行清单，确保私有原生源码不进入 npm tarball。
- **容器与跨宿主验证**：Docker `full` / `slim` 镜像按锁定 CLI 版本与 SHA-512 SRI 安装，[open-config.ts](../../../../apps/create/src/open-config.ts) 覆盖空格、Unicode 与特殊字符路径。
- **独立编译与签名边界**：public registry tarball 通过 npm provenance 绑定仓库发布工作流与 SHA-512 摘要；Windows `Get-AuthenticodeSignature` 与 Linux 分离签名目前仍由发布方人工核对 gitlink 与构建产物。真实官方 `wrapper.node` + 私有 stub 在双平台下的端到端登录、原生 fd 1 输出与立即重启仍需授权测试账号复核。
