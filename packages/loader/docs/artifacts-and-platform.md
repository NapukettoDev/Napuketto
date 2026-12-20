# @napuketto/loader 产物管线、平台分支与环境契约

> 本页说明 `@napuketto/loader` 的单向分层、QQ 文件定位解包管线、Windows/Linux 平台分支、`launchSelfHost` 环境变量白名单及发布信任边界。
> 面向 `@napuketto/loader` 贡献者；源码入口 `packages/loader/src/index.ts`。

运行时和构建统一使用 Node.js 24.11.0 及以上版本，见[运行链路](../../../docs/architecture/runtime.md#nodejs-版本契约)。

## 目录结构（依赖单向向下）

`src/` 下目录深度不超过 3 层（包根 `tests/` 镜像 `src/` 子目录结构），依赖自上而下：

- `index.ts`：对外唯一出口（只做具名转发，不承载逻辑）。
- `shared/`：最底层（0 内部依赖）——`type-guards`、`boot-log`、`data-root`、`package`。
- `contract/`：跨进程契约（仅内部互引）——`ipc-schema`（zod 单一来源）、`native-noise`、`constants`。
- `lifecycle/`：进程治理（只依赖 `shared/`）——`instance-lock`、`pid-cmdline`、`shutdown`。
- `artifacts/`：产物链（只依赖 `shared/`）——`install-probe` → `manifests/releases`（零 TS 源码相对 import，供 `tooling/releases/` 直跑）→ `releases` → `download` → `seven-zip` → `extract` → `locate`。
- `boot/`：宿主装配（只依赖 `artifacts/`、`contract/`、`shared/`）——`env-keys` → `launch-env` → `linux-native` / `win-node` → `launcher`。
- `host/`：宿主进程内运行时（CJS bundle 入口 `host/self-host.ts`），内部严格单向：`runtime ← ipc ← auth ← bootstrap ← self-host`，且 `runtime ← protocols ← bootstrap`（`ipc/` 与 `protocols/` 互不依赖，`runtime/*types.ts` 保持纯类型、`host/ipc/` 不设 barrel）。

## QQ 文件来源与解包管线

```text
L0 NAPUKETTO_QQ_FILES：显式文件根（含 versions/ 结构）
L1 本机安装：NAPUKETTO_QQ_PATH → Linux NAPUKETTO_QQ_DIR > /opt/QQ → 注册表 / 常见路径
L2 <数据根>/qq-files/：下载解包产物，扫描当前平台/架构的最新完整版本
L0–L2 全失败 → 自动下载解包；autoDownload=false 时直接报错
```

- **版本选择**：本机安装、缓存和包内清单都比较各段版本号及构建号的数值。显式文件根或安装路径选定后，校验失败会报告错误。目录候选要求同组 `wrapper.node` 与 `major.node` 是当前平台、架构的原生文件，并核对可读的包版本。旧缓存允许缺少 `package.json`，清单中的 `appid = 0` 表示未记录。
- **下载与发布**：Node 内置 `https` + `crypto` 流式计算 SHA-256。自动下载和显式更新均要求包内清单提供摘要，`NAPUKETTO_QQ_URL` 覆盖下载地址时仍须匹配该摘要。下载和解包在每次尝试独有的临时目录进行，复制和校验结束后记录运行文件清单，通过同一文件系统上的目录重命名发布。并发失败各自清理未发布的临时目录，读取时依据清单跳过缺文件或大小变化的受管缓存。
- **Windows / Linux 解包**：Windows 官方 exe 为 NSIS，须完整版 `7z`（`7za` 不支持），提取 `resources/app` 顶层 `*.node`、`*.dll` 与存在的 `package.json`。Linux 官方 deb 三层解包（deb → data.tar.xz → data.tar），提取白名单原生库与 `sharp-lib/`（跳过 `avsdk/`、`resource/`、`application.asar`）。新缓存位于 `qq-files/<平台>-<架构>/<版本>/versions/<版本>/resources/app/`，仍可读取旧版 `qq-files/<版本>/versions/<版本>/resources/app/`。
- **7-Zip 校验**：Windows 按 `NAPUKETTO_7Z_PATH`、内置资产、系统 PATH 顺序；Linux x64 优先 `NAPUKETTO_7Z_PATH`、内置 `7zz`，缺失时复用校验过 SHA-256 的 `runtime/7zip/7zz` 或从 `NAPUKETTO_7Z_URL`（仅限 HTTPS 且逐字节同摘要）下载；Linux arm64 优先 `NAPUKETTO_7Z_PATH`、系统 PATH，缺失时复用校验过 SHA-256 的 `runtime/7zip/7zz` 或自动下载官方 `linux-arm64` 归档（不随 npm 包内置 arm64 二进制）。其他非 x64/arm64 Linux 使用系统 PATH。

## 平台分支

- **Windows**：
  - stub 校验：`native/prebuilt/win32-x64/QQNT.dll`（`--stub-dir` / `NAPUKETTO_STUB_DIR` 覆盖），缺失在 spawn 前抛错。
  - 环境：PATH 前置 stub 目录与 `wrapper.node` 目录，并注入 `NAPUKETTO_STUB_DIR`。
  - 入站图片补丁默认关闭。调用方显式传 `LaunchOptions.nativeMediaPatch: true` 才启用兼容行为。Windows stub 在创建后台线程前读取禁用标记，通过进程内环境变量回报已跳过。旧 stub 在后台线程读取同一禁用标记，跳过补丁操作后写入 `<账号目录>/media-patch-status.json`。
  - 宿主 node：非 Node 宿主（如 Bun）按 `NAPUKETTO_WIN_NODE_PATH` > `where node` > `ensureWinNode` 下载缓存解析真 `node.exe`。
- **Linux（ADR-027 唯一原生路线）**：
  - stub：`native/prebuilt/linux-<arch>/libnapuketto_stub.so`（`x64` / `arm64`，`NAPUKETTO_LINUX_STUB` 覆盖），独占写入 `LD_PRELOAD`（父进程 `LD_*` 不透传）：x64 为 `<stub>:<libgnutls.so.30>`，arm64 额外预加载 `<libuuid.so.1>`（补齐 arm64 `wrapper.node` 缺失的 `libuuid` 依赖）。
  - `HOME` / `XDG_CONFIG_HOME` / `XDG_DATA_HOME` / `XDG_CACHE_HOME` / `XDG_STATE_HOME` 收敛至 `<数据根>/home`（`NAPUKETTO_LINUX_HOME` 可覆盖，`XDG_RUNTIME_DIR` 不接管）。spawn 前预检 stub / gnutls / node。

## launchSelfHost 环境变量契约

`boot/launch-env.ts` 不展开父进程 `process.env`，按优先级合并：平台基础白名单 → 显式透传（代理/证书/配置/日志/控制标记）→ 调用方 `extraEnv` → 强类型 `LaunchOptions` 字段。前缀唯一只认 `NAPUKETTO_*`（`NAPUKETTO_QR_ONLY` 为一次性标记，子进程读取后删除）。

| 变量 | 必填 | 含义 |
|---|---|---|
| `NAPUKETTO_WRAPPER_PATH` | 是 | `wrapper.node` 绝对路径（dlopen 目标） |
| `NAPUKETTO_KERNEL_ENTRY` | 是 | kernel 入口 `.mjs`，运行期动态 import |
| `NAPUKETTO_CFG_DIR` | 是 | 账号数据目录（实例锁 / boot 日志 / 配置兜底） |
| `NAPUKETTO_QQ_PATH` | 是 | QQ 入口路径（cached 来源为语义占位） |
| `NAPUKETTO_QQ_VERSION` | 是 | 版本目录名，即 `app_version` |
| `NAPUKETTO_SELF_HOST` / `NAPUKETTO_IPC` / `NAPUKETTO_DIAG` | 否 | 自建宿主 / IPC 模式 / 诊断动作开关 |
| `NAPUKETTO_STUB_DIR` / `NAPUKETTO_LINUX_STUB` / `NAPUKETTO_LINUX_HOME` | 否 | 平台 stub 路径与 Linux 受管 HOME 覆盖 |
| `NAPUKETTO_QQ_DIR` / `NAPUKETTO_QQ_FILES` / `NAPUKETTO_QQ_URL` | 否 | QQ 安装目录、文件根与安装包地址覆盖 |
| `NAPUKETTO_7Z_PATH` / `NAPUKETTO_7Z_URL` | 否 | 7-Zip 可执行文件与 Linux 7zz 下载地址 |
| `NAPUKETTO_WIN_NODE_PATH` / `WIN_NODE_VERSION` / `WIN_NODE_URL` | 否 | Windows 非 Node 宿主 `node.exe` 路径、版本与地址 |
| `NAPUKETTO_ADAPTER_ENTRY` / `NAPUKETTO_NETWORK_ENTRY` | 否 | adapter / network 入口 `.mjs` |
| `NAPUKETTO_CONFIG_JSON` / `NAPUKETTO_CONFIG` / `NAPUKETTO_DATA` / `NAPUKETTO_DATA_ROOT` | 否 | 内联配置、配置文件路径与数据根 |
| `NAPUKETTO_SANDBOX_ROOT` / `NAPUKETTO_LISTENER_RECORD` | 否 | 调试沙箱根目录与原生 listener 录制路径 |
| `NAPUKETTO_QUICK_UIN` / `NAPUKETTO_QR_ONLY` | 否 | 强制快速登录 UIN 与一次性强制扫码 |
| `NAPUKETTO_DISABLE_MEDIA_PATCH` / `NAPUKETTO_MEDIA_PATCH_STATUS` | Windows | loader 按强类型启动选项生成，覆盖同名继承值及 `extraEnv`。关闭时注入 `1`，显式启用时清除禁用标记 |
| `NAPUKETTO_MEDIA_PATCH_SKIPPED` | Windows | loader 在启动子进程前清除。stub 确认禁用后在本进程写入 `1`，供宿主诊断 |

## 发布物与原生信任边界

`tooling/release/pack-loader.ts` 只允许清单、文档、编译入口、7-Zip 资产和指定原生文件进入归档。发布脚本在独立临时目录生成 `loader.tgz`，核验后记录整个文件的 SHA-256，在交给 `npm publish ./loader.tgz` 前复核摘要。任一步失败即中止，不能回落到工作区目录重新打包。

发布准备阶段以主仓 gitlink 定位原生提交，逐字节比对归档中双平台 stub 与该提交 Git blob，私有原生源码不进入发布 artifact。npm provenance 绑定公开发布工作流与 tarball 摘要；部署方应通过受信渠道验收自定义 stub、`QQ` 安装物及非标准宿主使用的 `node.exe` 并限制写入权限。仓库、npm 包与镜像严禁内置任何腾讯二进制或逆向地址数据。
