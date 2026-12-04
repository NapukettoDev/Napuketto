# 环境变量与数据目录

> 本页说明 Napuketto 的数据根目录布局、路径解析优先级与全量 `NAPUKETTO_*` / 代理环境变量。
> 适用场景：自定义存储路径、覆盖 QQ/7z/Node 产物、嵌入式启动或调试；配置文件结构见 [configuration.md](configuration.md)。

## 数据根目录与布局

数据根承载账号目录、日志、缓存、QQ 原生文件与运行时状态。解析优先级：

1. CLI `--data-dir <dir>`。
2. `NAPUKETTO_DATA` 环境变量（空串视为未设置）。
3. `<项目根>/.napuketto`。
4. 裸脚本场景（探测不到项目根）：用户主目录下 `.napuketto`。

支持绝对路径、`~/` 前缀与相对启动目录的路径，消费端统一展开为绝对路径。

目录布局（`<数据根>/`）：

```text
<uin>/                        # 每账号独立目录
  config/                     # 账号运行配置
  logs/                       # napuketto.log、loader.log
  cache/                      # 临时文件与 qr/qrcode.png
  napuketto-boot.log          # 引导阶段纯文本日志
  instance.lock               # 账号实例锁（pid + 启动时间 + 命令行摘要）
  runtime.json                # 账号运行状态与退出码
  media-patch-status.json     # 原生收图补丁状态
supervisor.json               # 多账号 supervisor 状态
home/                         # Linux 受管 HOME 与 XDG_* 根目录
qq-files/<版本>/              # 解包后的 wrapper.node 与依赖缓存
runtime/7zip/7zz              # Linux 7-Zip 缓存
runtime/win-node/<版本>/      # Windows 非 Node 宿主下载的 node.exe 缓存
tmp/                          # 下载临时文件
```

## 环境变量参考

### 配置与日志

| 变量 | 作用 |
|---|---|
| `NAPUKETTO_CONFIG_JSON` | 内联配置 JSON（最高优先级，零落盘） |
| `NAPUKETTO_CONFIG` | 配置文件路径（显式覆盖） |
| `NAPUKETTO_DATA` | 数据根目录 |
| `NAPUKETTO_LOG_LEVEL` | 日志级别覆盖（高于 `[log].level`） |
| `NAPUKETTO_LOG_FORMAT` | 输出格式覆盖（`pretty` / `single-line` / `json`） |
| `NAPUKETTO_NO_BANNER` | `1`/`true` 关闭启动 banner |
| `NAPUKETTO_LOG_COLORIZE` | 颜色开关（子进程传播） |

### 产物定位与宿主启动

| 变量 | 作用 |
|---|---|
| `NAPUKETTO_QQ_PATH` | 本机 QQ 安装路径（`wrapper.node` 所在或安装目录） |
| `NAPUKETTO_QQ_DIR` | Linux 本地 QQ 安装目录覆盖（默认 `/opt/QQ`） |
| `NAPUKETTO_QQ_FILES` | QQ 文件根（含 `versions/`） |
| `NAPUKETTO_QQ_URL` | QQ 安装包下载地址 |
| `NAPUKETTO_STUB_DIR` | Windows stub `QQNT.dll` 目录 |
| `NAPUKETTO_LINUX_STUB` | Linux `.so` stub 路径 |
| `NAPUKETTO_LINUX_HOME` | Linux 受管 `HOME` 目录覆盖（默认 `<数据根>/home`） |
| `NAPUKETTO_7Z_PATH` | 7-Zip 可执行文件 |
| `NAPUKETTO_7Z_URL` | Linux `7zz` 下载地址 |
| `NAPUKETTO_WIN_NODE_PATH` | Windows 非 Node 宿主用 `node.exe` 路径 |
| `NAPUKETTO_WIN_NODE_VERSION` | Windows 非 Node 宿主下载的 Node 版本 |
| `NAPUKETTO_WIN_NODE_URL` | Windows 非 Node 宿主 `node.exe` 下载地址 |

### 登录、补丁与诊断

| 变量 | 作用 |
|---|---|
| `NAPUKETTO_QUICK_UIN` | 强制快速登录账号 |
| `NAPUKETTO_QR_ONLY` | `1`/`true` 强制扫码登录 |
| `NAPUKETTO_DISABLE_MEDIA_PATCH` | `1`/`true` 禁用原生收图补丁（适用于 `-q` 直跑） |
| `NAPUKETTO_SMOKE` | `1`/`true` 启动后收发冒烟自检 |
| `NAPUKETTO_SMOKE_PEER` | 冒烟自检对端（`c2c:<uin>` / `group:<uin>`） |
| `NAPUKETTO_PROBE` | `1`/`true` 启动时探测 session/service 方法面 |
| `NAPUKETTO_DIAG` | `1`/`true` 启用 IPC `diag.*` 诊断动作（仅本地调试） |
| `NAPUKETTO_SANDBOX_ROOT` | 仓库外调试沙箱根目录（白名单透传） |
| `NAPUKETTO_LISTENER_RECORD` | 原生 listener 事件录制路径（白名单透传） |

## 透传与隔离规则

- **前缀唯一**：只认规范前缀 `NAPUKETTO_*`；历史旧前缀不再读取，也不会进入子进程。
- **内部注入键**：`NAPUKETTO_KERNEL_ENTRY`、`NAPUKETTO_ADAPTER_ENTRY`、`NAPUKETTO_CFG_DIR`、`NAPUKETTO_IPC`、`NAPUKETTO_WRAPPER_PATH` 等由 CLI/loader 注入，正常部署不要手工设置。
- **环境白名单隔离**：自建宿主子进程不继承父进程全部环境变量，只透传平台运行变量、主配置、日志覆盖、上表控制标记及代理/证书变量。需要额外变量时通过 `LaunchOptions.extraEnv` 传入，不要把凭据放进可继承环境。
- **代理与私有 CA**：`HTTP_PROXY` / `http_proxy`、`HTTPS_PROXY` / `https_proxy`、`ALL_PROXY` / `all_proxy`、`NO_PROXY` / `no_proxy`、`NODE_USE_ENV_PROXY`、`NODE_EXTRA_CA_CERTS`、`SSL_CERT_FILE`、`SSL_CERT_DIR` 会原样进入子进程。
