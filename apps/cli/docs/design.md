# @napuketto/cli 模块设计

> 本文件记录 `apps/cli/src` 的目录边界与依赖规则，是后续迭代的架构护栏。新增文件先确认
> 归属目录；跨目录依赖先对照「配置来源口径」。完整命令帮助与配置选项以源码和
> `docs/guides/configuration.md` 为准。

运行时和构建统一使用 Node.js 24.11.0 及以上版本，见[运行链路](../../../docs/architecture/runtime.md#nodejs-版本契约)。

## 目录树与职责

```text
apps/cli/src/
├── index.ts                     # 进程入口：shebang + main()，不写业务
├── logger.ts                    # 进程级日志单例 + [log] 段解析 + 控制台渲染决策
├── cli/                         # commander 适配层（对外契约）
│   ├── program.ts               # 全局选项、banner、子命令注册、默认动作分发
│   ├── version.ts               # cliVersion()：运行时读自身 package.json 的 version
│   └── error.ts                 # handleActionError：ConfigError -> 78，其余 -> 1；预期错误单行日志
├── commands/                    # 用例实现（不 import commander）
│   ├── start.ts                 # 默认动作：-q 单账号 / 多 -q / 无 -q 读配置（-q 入口校验）
│   ├── ops.ts                   # status/stop/restart（-q 入口校验）
│   ├── doctor.ts                # 生效配置、监听、数据根与本机文件诊断
│   ├── logs.ts                  # [log.file] 末尾读取、账号过滤与增量跟踪
│   └── config/                  # config 子命令家族
│       ├── commands.ts          # config init/list/apply/validate/token
│       ├── wizard.ts            # 交互菜单、草稿校验与保存确认
│       └── wizard-protocols.ts  # 协议、监听与凭据提示
├── config/                      # 配置领域
│   ├── schema.ts                # CliConfig 类型 + parseCliConfig + QQ 号校验（主配置/-q 共用）
│   ├── store.ts                 # CliConfigStore + 默认值 + 模板落盘 + 来源决议/加载
│   ├── inline.ts                # NAPUKETTO_CONFIG_JSON 文本/文档/严格解析
│   ├── sandbox.ts               # 沙箱写入路径校验
│   ├── protocol-validate.ts     # config validate/apply 的协议段懒加载校验
│   ├── template.ts              # 纯 TOML 片段渲染入口（tsdown 独立入口，路径固定）
│   ├── raw.d.ts                 # *.toml?raw 模块声明
│   └── wizard/                  # 向导专用纯逻辑
│       ├── preview.ts           # 配置变更摘要与输出脱敏
│       └── listeners.ts         # 监听实例、端口占用与鉴权检查
└── runtime/                     # 进程运行期（四个职责子域）
    ├── process/                 # 进程编排与宿主启动
    │   ├── boot.ts              # 单账号自建宿主启动（账号目录边界校验）
    │   ├── supervisor.ts        # 多账号子进程编排与守护重启
    │   ├── supervisor-config.ts # 配置重载时的受管账号差量
    │   └── lines.ts             # 子进程输出逐行切分（单行缓冲上限，boot/supervisor 共用）
    ├── state/                   # 运行时状态、PID 校验、树杀与状态视图
    │   ├── index.ts             # 兼容门面：显式具名导出（禁止 export *）
    │   ├── store.ts             # runtime.json / supervisor.json 读写与路径边界
    │   ├── control.ts           # pid 存活检测、树杀与 detached 拉起
    │   ├── identity.ts          # PID 命令行指纹校验
    │   └── status-view.ts       # supervisor 与账号状态聚合、终端面板渲染
    ├── console/                 # 类 MC 运行期控制台
    │   ├── terminal.ts          # 顶层终端、日志显示与二维码缓存
    │   ├── commands.ts          # 控制器契约、指令解析与补全
    │   └── qr.ts                # 终端二维码渲染（uqr 编码 + 白底黑块 ANSI）
    └── diagnostics/             # 只读诊断与日志尾随（供 doctor / logs 消费）
        ├── doctor-state.ts      # 数据根权限、残留状态与本机启动文件探测
        ├── listener-probe.ts    # TCP 监听重叠与短时试探绑定
        └── log-tail.ts          # 按字节倒读日志末尾并按 offset 跟踪新增行
```

顶层只允许 `index.ts` 与 `logger.ts`。`logger.ts` 是唯一的跨切面单例：
它需要读主配置的 `[log]` 段，因此允许依赖 `config/inline.ts`（叶子模块），
但 `config/inline.ts` 不得反向依赖 logger。

## 各层允许的依赖

```text
index               -> cli
cli                 -> commands, config（仅类型）, logger
commands            -> config, runtime, logger, @clack/prompts（仅配置向导）
commands/config     -> config, logger
runtime/process     -> config, logger, runtime/console, runtime/state, @napuketto/kernel, @napuketto/loader
runtime/console     -> logger, runtime/state, @napuketto/loader（经 qr）
runtime/state       -> @napuketto/kernel, @napuketto/loader
runtime/diagnostics -> config, @napuketto/kernel, @napuketto/loader
config              -> @napuketto/kernel, @napuketto/adapter（仅 protocol-validate 懒加载）
config/wizard       -> config（schema/template 与同层 listeners）
logger              -> @napuketto/kernel, config/inline（只读叶子）
```

**终端二维码为什么自己画**（`runtime/console/qr.ts`）：uqr 自带的 `renderANSI` 每模块占一个
全角空格（U+3000），宽度翻倍，登录 URL 编码出的 40+ 模块在 80 列终端里折行即废码；
`renderUnicodeCompact` 用默认前景色画亮模块，极性跟着终端主题走（浅色主题下反色）。
所以只取 uqr 的 `encode`，按旧 qrcode `terminal + small` 的白底黑块 half-block 自行
绘制：与主题无关、宽度 = 模块数。`tests/runtime/qr-route.test.ts` 把渲染结果解析回矩阵做
roundtrip 断言，替代此前无法测试的第三方渲染路径。

**版本号为什么读文件**（`cli/version.ts`）：`--version` 曾经是 `program.version("0.0.1")`
硬编码字面量，发到 0.5.x 仍自报 0.0.1（补发后装机冒烟发现）。改为运行时读
自身 `package.json` 的 `version`，候选 `../package.json`（生产 tsdown 单文件 `dist/index.mjs`）
与 `../../package.json`（源码直跑），并要求 `name === "@napuketto/cli"` 防读错文件；
全失败兜底 `0.0.0-unknown` 且不抛错——版本号缺失不该让 CLI 起不来。发版只改
`package.json` 一处，`cli/version.test.ts` 断言读到的值等于包版本，防止再退化成字面量。

禁止项：

- `config` -> `cli` / `commands` / `runtime`
- `runtime` -> `commands` / `cli`
- `commands` -> `cli`（用例层不得反向依赖 commander）
- `runtime` 子域单向：`process` -> `console` / `state`，`console` -> `state`；
  `state` 与 `diagnostics` 不反向依赖 `process` / `console`
- 任何模块 import `index.ts`
- `config/inline.ts` import `store.ts` / `logger.ts`（保持叶子，避免 logger 环）

## 配置来源口径（刻意不合并）

OneBot 11、Satori 与 Milky 的 `media.outboundPolicy` 由各协议 schema 校验。
模板标注默认 `public-only`，受信任的 LAN 媒体服务可在对应账号协议段显式设为 `compat`。
内联配置使用相同的 `accounts[].<protocol>.media.outboundPolicy` 结构。

cli 内部的读取分两档，调用方必须按场景选择：

| 入口 | 严格度 | 使用方 |
|---|---|---|
| `parseInlineConfig` | 严格：JSON 失败/非对象/字段失败 -> `ConfigError`（exit 78） | 主配置加载、`config validate` |
| `readInlineConfigSection` | 宽松：坏文档 -> `undefined` | logger 读 `[log]` 段（日志配置损坏不阻塞启动） |

来源决议统一走 `config/store.ts` 的 `resolveCliConfigSource`：
`NAPUKETTO_CONFIG_JSON` 非空 -> inline；否则按 kernel `resolveConfigPath`
（`NAPUKETTO_CONFIG` > 项目根探测 > 数据根兜底）解析文件路径。`config validate`
无参分支复用同一个决议，但保持只读（不落模板）。内联键只认规范前缀；历史拼写不再双读，
来源日志固定输出 `NAPUKETTO_CONFIG_JSON`。

Windows 收图补丁默认关闭。普通启动和独立或受管的 `-q` 共用生效配置来源，
每次启动宿主从该文档读取全局 `nativeMediaPatch`。独立 `-q` 仍可在无配置文件时启动，
也可从未填账号的文档读取此全局字段。旧配置显式设为 `true` 时保留兼容行为并给出启动提示。

**不把该逻辑下沉到 kernel**：loader 引导进程编译期只依赖 zod、运行期通过
`KernelLike` 动态 import kernel，且其策略是“坏配置回退、不阻塞引导”，与 cli 的
strict/78 契约相反。两套读取是有意分层，不是重复实现。只有出现第三个消费者、
loader 需要严格校验、或内联契约再次变化时，才评估在 kernel 提供纯函数原语
（env 键、文本读取、JSON 对象解析），并由 loader 经 `KernelLike` 特性探测采用。

**`config validate` / `config apply` 的协议段校验**：主配置解析保持协议段为宽松对象，
但这两条路径会懒加载 `@napuketto/adapter` 的四个协议 schema，对**非空**协议段做与
loader 装配同口径的字段校验（空段 = 不启用，跳过）。`config apply` 必须在写盘前完成
同一层校验，否则非法协议段会落进主配置、演化成「apply 通过但启动 exit 78」。
普通启动与 supervisor 启动时不加载协议包，交互式 `reload` 校验时再加载。新增协议时要同步登记进
`config/protocol-validate.ts`。

各账号的 OB11、Milky、Satori 可配置 `media.localMediaRoots`。模板缺省空数组，
现有集成可将共享媒体或导出目录加到对应账号协议段。路径基准与 IPC 相同，参考[配置指南](../../../docs/guides/configuration.md)。

OB11 模板列出账号级 `media.messageBudget`，CLI 配置检查复用 OB11 schema 校验项数及字节上限。

`apps/cli/templates/` 保存全局、日志和四套协议的 TOML 片段。`#? ` 标记可展开的配置行；
普通生成时这些行保持注释，契约测试展开后对照主配置和协议 schema 双向检查字段。
`config init` 和首次生成使用 `full` 预设，默认只启用 OneBot 11。脚手架可选择任一预设。
`custom` 按账号选择协议、监听地址、鉴权 token 和 KuroBridge 服务端 URL。
`AccountTemplateInput.kurobridgeUrl` 覆盖 KuroBridge 的 `url`，`listenerToken` 给入站协议设置独立凭据，
通用 `token` 仍可用于各协议。Docker 示例使用 `docker` 预设，
容器监听使用 `0.0.0.0` 并在配置随机 token 前保持关闭。`pnpm config:sync` 直接从源码模板同步示例。

## 交互式配置管理

`config` 和 `config edit` 在 stdin 与 stdout 都是 TTY、且未指定 `--no-interactive` 或
`CI=true` 时打开向导。禁用交互时，`config` 输出帮助，`config edit` 提示改用
`config apply <file>` 并退出 `1`。生效来源为 `NAPUKETTO_CONFIG_JSON` 时，向导报告
配置只读并退出 `1`。`config token` 独立输出 24 随机字节的 Base64URL 字符串和换行。

向导按生效路径读取文件，配置缺失或仍是 `config init` 的原始模板时从空账号草稿开始。
主菜单展示账号与协议，支持增加账号、编辑账号、删除账号和全局日志设置。账号支持启停、
增删协议、修改监听、轮换凭据和调整适用协议的媒体出站策略。KuroBridge 作为主动连接客户端，
配置 WebSocket 服务端地址及配套 Token。账号启用的监听使用 TCP，新增和修改时将其他活跃
监听的端口视为已占用，从模板端口或原端口向上建议可用值。非回环监听必须具有有效 Token，
向导提供随机生成和隐藏输入，也按实例覆盖协议级 Token 的优先级判断有效凭据。

草稿保留未编辑的协议与日志字段，最后一个账号不可删除。保存前依次校验主配置、沙箱写入路径
及四协议段。失败时显示具体问题并返回菜单。默认只显示无外框的语义化变更摘要：账号增删改
按 `+` / `~` / `-` 与语义色标注启停状态、协议端点和脱敏凭据标记，全局与日志项只列出改动
键的新值。完整脱敏 TOML 由保存选择中的「查看完整脱敏 TOML」按需展开，共用配置命令的脱敏
规则，查看后回到保存选择。用户确认后由 `CliConfigStore.save()` 原子写入，POSIX 权限为
`0o600`。确认前离开保留原文件。确认时若文件内容已被其他进程修改，向导退出并提示重新打开。

## 仓库外调试沙箱

仓库根的调试入口在加载 CLI 前设置沙箱 cwd、绝对配置路径与数据根，并通过
`NAPUKETTO_SANDBOX_ROOT` 将写入边界传给 supervisor、账号进程与自建宿主。
CLI 按原有优先级处理内联配置和命令行参数，沙箱内的写目标经真实路径检查。
`--data-dir`、配置中的数据目录、日志和协议缓存若越界，按配置错误退出。
启动入口在同一 Node 进程加载 CLI，`process.argv[1]` 指向真实构建产物，供
supervisor 与 `restart` 派生进程使用。终端与信号由 CLI 原有处理器接管。

## 凭据保护口径

- **stdout 脱敏**：`config list` / `config apply` 输出 TOML 时，`token` 等敏感字段
  默认替换为 `***`；`--show-secrets` 才输出明文。写盘始终使用未脱敏配置。
- **落盘权限**：主配置文件在 POSIX 以 `0o600` 写入（kernel `CONFIG_FILE_MODE`），
  避免协议 token 被同机其他用户读取；Windows 以 ACL 为准，忽略 mode 位。

## 命令输出口径

- 启动字符画仅在默认启动和 `supervisor` 的 stdout 是 TTY，且有效 `[log].banner` 为真时输出。
  `NAPUKETTO_NO_BANNER` 仍可关闭字符画。配置和运维命令的 stdout 留给命令结果。
- `status` 在 TTY 上默认使用 `node:util` 的 `styleText` 渲染 Supervisor 摘要与账号表格，
  窄终端缩短列标题和间距，宽度不足时逐项显示。运行时长基于同一采样时间，已停止或时间未知时显示 `-`。
- `status --json` 与非 TTY 的 `status` 输出单个 JSON 对象，字段为 `supervisor` 和 `accounts`。
  无 Supervisor 记录时为 `null`，无匹配账号时为 `[]`。`-q` 只过滤账号，非法账号退出 `78`。
  `status` 的错误写到 stderr，stdout 保留给状态视图，状态读取独立于日志配置。

## 运维诊断与文件日志

- `doctor` 使用 `config validate` 的配置来源、主配置解析、沙箱路径及协议校验。独立检查 Node.js 版本、
  POSIX 配置文件权限、启用账号的监听、运行时数据根及本机启动文件。配置校验失败时仍报告可以独立执行的检查，
  报告不回显配置正文和可能包含凭据的解析器错误。数据根使用运行时相同的 `--data-dir` / `NAPUKETTO_DATA` 决议。
- 监听诊断沿用配置向导的端口空间与有效 Token 规则。静态端口复用与实测绑定失败分别报告。每次试探使用 TCP，
  成功绑定后立即关闭，端口 `0` 由操作系统动态分配。数据根权限通过文件系统权限探测，未创建的数据根给出告警。
  实例锁使用 loader 的只读预检，停止哨兵超过 30 秒视为陈旧。QQ 原生文件沿用 loader 的本地探测顺序，关闭自动下载。
- `doctor` 离线显示按正常启动优先级选中的 QQ 构件路径、版本、来源和当前平台及架构的包内已知版本。宿主完成装配后记录此前成功使用的版本和原生目录，启动诊断比较选中版本与上次成功版本。Windows 的原生路径以宿主实际记录为准。Linux 与调试沙箱可在离线诊断中显示按生效数据根计算的路径。
- `napuketto qq update` 校验并预备包内清单已知的最新同平台、同架构构件。启动仍按显式文件根、本机安装、缓存的优先级选取。通过 `doctor` 检查下一次启动将使用的来源。
- `doctor --json` 与 stdout 非 TTY 时输出一个包含 `status`、`summary` 和 `checks` 的 JSON 对象。TTY 使用
  `styleText` 按类别显示检查项和修复建议。任一 `fail` 退出 `1`，包括配置校验失败。仅有 `pass` 或 `warn` 退出 `0`。
- `logs` 沿用 CLI logger 的 `[log.file]` 解析与路径基准，直接输出日志原文。`-n` 默认 50，`0` 配合 `-f` 只看后续日志。
  `-q` 复用 QQ 号校验，按 JSON 日志的 `account` 字段精确匹配，缺省时使用 `uin` 字段，先筛选再取末尾行数。
  `-f` 使用文件字节 offset 读取完整新增行，文件截断或替换时从头跟进，Ctrl+C 释放文件和信号监听。

## runtime 进程治理口径

多账号守护只自动重启明确标为可恢复的子进程退出（退出码 `75`）。连续失败最多重试三次，人工重启恢复预算。配置错误沿用退出码 `78`。

### 运行期交互控制台

默认启动与 `supervisor` 只在输入、输出均为 TTY，未指定 `--no-interactive`，
`CI` 不为 `true`，有效日志格式为 `pretty`，且当前进程是顶层启动进程时启用控制台。
其他形态沿用日志流、stdio 和退出码契约。启用后顶层独占终端输入，账号 boot 和自建
宿主的 stdin 均设为 `ignore`，stdout 和 stderr 经现有的有界分行器转交顶层。

控制台用 Node readline 保持输入和光标，日志记录、指令结果和二维码均在重绘提示符前
整块写入。宽度达到 60 列时显示一行状态。CLI logger 的控制台目的地可挂接输出，
文件目的地按原配置过滤。`focus`、`log pause` 与 `log level` 只控制终端显示，
子进程的输出仍受各自日志配置约束。`NAPUTO_QR ` 由受管 boot 原样转发，顶层消费，
按账号在内存保留最后一份 URL 与接收时间。二维码标记不进入日志或命令历史，账号退出
时移除缓存。终端宽度不足时显示 URL 与账号二维码 PNG 路径。

统一控制器提供 `help`、`status`、`qr`、`start`、`stop`、`restart`、
`focus`、`log`、`reload` 和 `clear`。Tab 根据命令补全账号、待扫码账号和级别。
历史仅留在内存并过滤敏感内容。首次 Ctrl+C 启动优雅关停，关停期间再次 Ctrl+C
立即触发强制停止。单账号控制器管理当前宿主生命周期，配置重载由 supervisor 提供。

带账号的 `stop` 取消待重启定时器，并持有手动停止状态直到显式 `start` 或
`restart`；无参数的 `stop` 与 `stop all` 结束整个会话。重启清零退避，
等待旧进程退出后再拉起。手动停止后可以在控制台重新启动账号；非交互启动的退避与
空闲退出规则保持原契约。`reload` 对生效文件做只读解析、沙箱与协议校验，再计算
启用账号差量。显式 `-q` 保持账号选择优先；内联配置只读。保留的子进程继续使用已
装配配置，新增或重启账号加载新配置。

- **`-q` 入口校验**：CLI 的 `-q`、主配置校验和脚手架共用 `config-template` 的纯函数 `qqInvalidReason`，
  只接受 5–11 位纯数字，拒绝内置占位值。`cli/program.ts` 在根命令解析 `-q` 并转交子命令，
  运维命令只接受一个目标；`commands/start.ts` 与 `commands/ops.ts` 在执行前校验账号，
  启动时拒绝重复账号。`runtime/state/index.ts` 的 `accountDir` 再做一次数据根边界
  防御（拒绝绝对路径/分隔符/越界），`runtime/process/boot.ts` 拒绝停止哨兵保留值 `all`——否则
  `-q ../../x` 会把 runtime.json 写出数据根、`-q all` 会污染全局 `napuketto.stop`。
- **退出码透传**（issue #144）：单账号 boot 等待 self-host 退出时，非停止状态下的异常
  退出码（含 `78`）必须透传给 boot 进程；收到停止请求恒 `0`。supervisor 依赖 `78` 判定
  「配置未修复、不守护重启」，boot 吞码会让该契约失效、把配置失败变成无限重启。
- **单账号收尾释放**：`runSingleAccount` 在 `waitSelfHostExit` 的 `finally` 调用
  `installGracefulStop` 句柄的 `dispose`，统一 `process.off` 三个信号监听、取消
  `watchStopSentinel` 轮询并清理 10s kill 兜底定时器；否则常驻结束后仍残留 handler 与
  定时器（同进程复用/测试隔离都会被污染）。
- **`--qq-path` 透传**：无 `-q` / 多 `-q` / `supervisor` 子命令进入编排时，
  `SupervisorOptions.qqPath` 必须随子进程参数（`--qq-path`）与 runtime.json cmdline
  指纹一起透传；多账号共用同一份 QQ 原生文件覆盖，不能静默回退本机安装/下载来源。
- **子进程输出行上限**：boot / supervisor 统一走 `runtime/process/lines.ts`，不用无上限的
  readline 单行缓冲；单行超过 64 KiB 截断并补 `…[truncated]`，避免原生层无换行异常
  输出把内存打满。
- **守护重启退避**按 `restartDelayMs × 2^n` 增长，60s 封顶。日志记录连续可恢复故障次数和下次重启延迟。
- `runtime/state/index.ts` 汇出兼容接口。状态文件读写与路径边界在 `runtime/state/store.ts`，
  进程生命周期操作在 `runtime/state/control.ts`，PID 身份校验在 `runtime/state/identity.ts`，
  `runtime/state/status-view.ts` 组合磁盘状态与进程存活结果供 `status` 使用。
- **runtime.json 写入权责**：supervisor 与受管 boot 共享同一账号状态文件，supervisor
  拥有 `kind`/`restartCount`/启动时间与 boot pid，受管 boot 通过
  `SUPERVISOR_CHILD_ENV`（supervisor spawn 时注入）识别托管模式，只以
  `patchAccountRuntime` 合并补充 `selfHostPid`/`selfHostCmdline` 与生命周期状态；退出时
  双方都走合并写，禁止整文件覆盖。`status` 聚合输出 `kind`、`selfHostPid` 与
  `restartCount`，便于区分托管子进程与单账号 boot。
- **状态文件原子写**：`runtime.json` / `supervisor.json` 统一走「同目录唯一临时文件 +
  rename」（Windows 由 libuv 以 `MOVEFILE_REPLACE_EXISTING` 覆盖，不先删目标），
  并发 `status`/`stop` 不会读到截断 JSON。Windows 替换返回 `EPERM` 时短暂退避并
  有界重试，同一临时文件保留到替换成功或最终失败，最终失败后清理临时文件。
- **supervisor 空闲退出**：追踪每条守护重启的定时器（`pendingRestarts`），`stopAll`
  统一 `clearTimeout`；当 `children` 与 `pendingRestarts` 均空时结束常驻——
  `autoRestart=false` 全部退出收尾为 0，全部因 `78` 退出透传 `78`，其他异常收尾为 1。
- **树杀安全**：`killProcessTree` 在 POSIX 先 SIGTERM，宽限后对仍存活目标（含进程组与
  `selfHostPid`）补 SIGKILL；Windows 监听 `taskkill` 的 `error` 事件。`ops` 在杀
  supervisor / 账号前用记录的命令行参数指纹做 PID 复用校验（`checkProcessIdentity`，
  规范化子串比对），不匹配则跳过并告警；旧状态无指纹时保持旧行为。
- **单账号哨兵隔离**：`stop -q <uin>` 写 `<数据根>/napuketto.stop.<uin>` 独立文件而非
  覆盖全局单文件，并发 stop 不同账号互不覆盖/提前删除；全局 `all` 仍走
  `napuketto.stop`。`cmdRestart` 在 `cmdStop` 置非 0 退出码或 `process.argv[1]` 为空时
  立即中断，不 detached 拉起空 `node` 进程。

## 类型检查与构建

包级 `tsconfig.json` 继承根编译选项，独立检查 `src`。`tsc -p apps/cli` 沿用
`noEmit`。tsdown 分别构建 CLI 入口和 `@napuketto/cli/config-template` 子路径，
把 TOML 片段内联到产物。子路径独立加载，无需 CLI 的运行时依赖。

## 测试布局
测试收拢在包根 `tests/` 下。`tests/config/` 覆盖 schema、协议配置校验与向导纯逻辑，
`tests/runtime/` 覆盖控制台指令、二维码路由与真实进程边界，`tests/commands/` 在临时目录用
独立 Node 进程执行发布入口 `dist/index.mjs`，运行前需构建 CLI 及其工作区依赖。

- 配置命令验证生效来源、退出码、stdout 与 TOML 文件内容。QQ 号格式等字段规则归 schema 测试。
- 运维命令读取真实状态文件并探测测试创建的进程，Windows 和 Linux 校验实际命令行。
  终止与 detached 拉起在系统调用边界记录。已观察到退出的测试进程在该边界报告
  `ESRCH`，避免裸 PID 被系统复用后改变用例前提。存活进程继续走系统探测。
  旧状态缺少指纹时，supervisor 和 boot 保持兼容；无可结束的 boot 时，缺少指纹的 self-host 跳过树杀。
- 控制台的启停测试用启动时间区分进程实例，并等待对应 PID 在操作之后输出就绪日志。
  系统可以复用 PID，supervisor 写入 PID 时子进程也可能尚未开始运行。

## 变更检查清单
- [ ] 新文件归属明确；顶层不再新增散落模块
- [ ] `cli/` 只做参数/帮助/输出/退出码，不写业务编排
- [ ] `commands/` 不 import commander
- [ ] `config/` 不 import runtime/commands/cli；向导专用纯逻辑放 `config/wizard/`
- [ ] `runtime/` 新文件归入 process/state/console/diagnostics 四子域之一
- [ ] `runtime/state/index.ts` 只做显式具名导出，不用 `export *`
- [ ] 新增配置读取前先读「配置来源口径」，确认 strict/lenient 口径
- [ ] `pnpm check`、`pnpm exec vitest run`、`pnpm exec fallow audit --base origin/main` 全绿
- [ ] 对外 CLI 契约（命令/选项/stdout/退出码）无变化时不需要 changeset
