# create-napuketto 脚手架设计

> 职责：npm 脚手架 `create-napuketto`，生成用户项目骨架（`package.json` + `napuketto.toml`）并按
> 调用方包管理器装依赖；不管运行时（业务与协议装配在 `@napuketto/cli`），生成后由 cli → loader
> 自建宿主启动。`src/index.ts` 编排创建，`src/options.ts` 解析参数，`src/configuration.ts` 决定预设与向导输入，
> `src/scaffold.ts` 负责模板落盘、目标目录和包管理器检测。

运行时和构建统一使用 Node.js 24.11.0 及以上版本，见[运行链路](../../../docs/architecture/runtime.md#nodejs-版本契约)。

## 核心机制

### 包名与调用方式

- `yarn create napuketto` / `pnpm create napuketto` / `npm create napuketto`：包管理器从
  registry 拉 `create-napuketto` 并执行同名 bin（`dist/index.mjs`），所以包名必须带 `create-` 前缀。
- 生成物是**独立用户项目**（非 monorepo 包）：`package.json` 只声明 `@napuketto/cli` 依赖，
  install 后 `start` 经 cli → loader 自建宿主（标准 node + stub QQNT.dll）。
- QQ 资源（`wrapper.node`）由 loader 在启动时定位：本机 QQ NT 安装 / 数据根缓存 / 自动下载；
  脚手架不下载、不打包 QQ 二进制（腾讯版权）。

### 类型检查与构建

包级 `tsconfig.json` 继承根编译选项，独立检查 `src`。`tsc -p apps/create`
沿用 `noEmit`，发布的 bin 入口由 tsdown 生成。

### 项目文件生成

- `package.json` 由对象序列化。包名取文件夹名（小写、空格转 `-`），描述列出四套协议，CLI 版本范围按「跨包契约」解析。
- `napuketto.toml` 由 `@napuketto/cli/config-template` 渲染。tsdown 把渲染器、QQ 号校验和 TOML 片段内联到 `dist/index.mjs`。
- POSIX 创建 `napuketto.toml` 时指定 `0o600`，Windows 使用文件系统 ACL。

### CLI 参数与交互流

```bash
create-napuketto                         # 询问目录与配置方式
create-napuketto my-bot --preset docker  # 使用 Docker 部署模板
create-napuketto my-bot -y --no-install
create-napuketto my-bot --no-interactive --preset custom --qq 10001 --protocol onebot11,milky --host 0.0.0.0
```

- 使用 Node 参数解析，支持 `-h` / `--help`、`-f` / `--forced`、`-y` / `--yes`、`--no-interactive`、
  `--preset <full|docker|custom>`、`--qq <uin>`、`--protocol <list>`、`--host <ip>`、`--no-install`。
  协议参数为逗号分隔的 `onebot11,milky,satori,kurobridge`，可选项适用于 `custom`，省略预设时自动选择 `custom`。
  无交互的 `custom` 要求 QQ 号和至少一个协议。KuroBridge 沿用模板自带的服务端地址，可在生成后编辑。
- 标准输入或输出缺少 TTY、`CI=true` 或显式指定无交互时，默认目录名为 `Napuketto`，预设为 `full`。
  包管理器安装时关闭标准输入，`--no-install` 跳过安装并打印手动命令。
- 交互使用 `@clack/prompts` 和 `styleText` 16 色。目录名校验通过后检查非空并确认，随后选择配置方式，
  默认快速向导，也可选完整注释模板或 Docker 部署模板。显式预设跳过方式选择。
- 向导按 QQ 号、协议多选、KuroBridge WebSocket 服务端地址、监听地址的顺序询问。QQ 号逐次编辑时校验，
  复用 CLI 的 5–11 位纯数字与占位值规则。选择监听协议时默认 `127.0.0.1`，可选 `0.0.0.0`。
  绑定 `127.0.0.1` 时询问是否生成 Token（默认生成），其他显式监听 IP 自动生成 24 字节 base64url Token。
  无交互时默认回环且无需 Token。监听 Token 仅写入 OneBot 11、Milky 和 Satori，KuroBridge 使用服务端的凭据。

### 包管理器自动检测

- 检测源 `npm_config_user_agent`（三种 create 都会注入）：`yarn/…` → yarn、`npm/…` → npm，
  其余（含空值、直接 `node dist/index.mjs`）→ pnpm 兜底。
- 生成项目与包管理器无关（只有依赖 + scripts），差异只在 install/start 命令与品牌色：
  pnpm 黄 / yarn 蓝 / npm 红（`node:util` `styleText`，非 TTY 或 `NO_COLOR` 退化为纯文本）。
- Windows 下 bin 带 `.cmd`（`pmBin`；CreateProcess 不认无扩展名 shim），通过 cmd.exe 执行固定的安装命令。
  POSIX 直接传 bin 与参数。Yarn 首次安装允许填充生成的空锁文件。
- **yarn dlx 的 PnP 注入**：`yarn create` 实为 `yarn dlx`，脚手架跑在临时 PnP 项目里，PnP 钩子经
  `NODE_OPTIONS` 注入并会被 install 子进程继承，corepack 解析 yarn 版本时
  `require("corepack/package.json")` 被 PnP 拦截报错。`subprocessEnv()` 只剥掉 NODE_OPTIONS 里的
  PnP 加载器条目（`--require/--import … .pnp.cjs/.pnp.loader.mjs`），其余原样；pnpm/npm 无该条目，
  等价透传，生成项目与脚手架的 PnP 上下文无关。
- **yarn 向上探测父目录 workspace**：`yarn install` 会向上找父目录的 `package.json`/`yarn.lock`，
  父目录（典型如 `~`）存在这些文件时会把生成目录误当 workspace 子包并报
  「nearest package directory … doesn't seem to be part of the project」。故 `scaffoldProject` 在
  `pm === "yarn"` 时额外写一个**空 `yarn.lock`**，让生成目录成为独立项目根；install 随后会把它重写
  为真实锁文件，无运行时副作用。pnpm/npm 无此探测，不写。

### 生成骨架

```text
<目标目录>/
├── package.json      # name=派生名；scripts.start="napuketto"；dependencies: @napuketto/cli
├── napuketto.toml    # 按选择生成账号配置或带占位 QQ 号的模板
└── yarn.lock         # 仅 yarn：空文件，隔离父目录 workspace
```

- 默认两个文件（yarn 三个）。用户项目是「运行壳」：生成后不写代码、不 `git init`，因此不生成
  `readme` / `.gitignore`（无人读、不 init 即死文件）。
- 目标目录不存在或为空时直接生成。非空目录在交互环境下确认清空，无交互时须显式传入 `-f`。
  配置选择完成、模板渲染成功后才清空目录内容。取消返回退出码 0。

### 启动序列

```text
参数解析 → 目录名和非空确认 → 配置方式和向导
  → scaffoldProject（渲染模板 + 写文件）→ 打印文件树与脱敏配置摘要
  → <pm> install（可跳过，用户可见进度）
      └ 失败 → 标明目录和手动安装命令 + 退出码 1
  → 打印启动指引 → 在桌面 TTY 的模板模式确认是否打开 napuketto.toml
  → outro
```

- 摘要只显示 QQ 号与生成 Token 的末四位，KuroBridge 地址仅显示配置状态。完整和 Docker 模板提示用户填写 QQ 号。
- 桌面编辑器提示仅在 `full` / `docker` 且允许交互时出现。排除 SSH 会话，Linux 检查图形会话变量。
- 用户自行运行 `start`。首次启动时，本机未安装 QQ NT 且没有缓存时会自动下载并缓存所需组件。
- 打开文件尽力而为。Windows 直接启动系统 Windows PowerShell，固定脚本通过环境变量获取完整路径，
  用系统文件关联打开。macOS 调用 `open`，其他平台调用 `xdg-open`，路径各自作为一个参数。
  Windows 等待启动器返回，最多等待 10 秒。其他平台等待进程启动后解除引用。
  Windows 真启动器的失败用例等待完整的启动器时限。打开失败时保留生成的配置与手动编辑指引。

## 跨包契约

- `@napuketto/cli` 放在 `devDependencies`（`workspace:*`），供构建时解析零依赖的模板子路径。
  发布后的脚手架仅依赖 `@clack/prompts`。
- `cliVersionRange()` 运行时自读脚手架自身 `package.json`：先 `devDependencies["@napuketto/cli"]`、
  再 `dependencies`，非 `workspace:*` 即原样使用；否则查 registry `@napuketto/cli/latest`
  （3s 超时）拼 `^<version>`；仍失败兜底 `^0.0.1`。发版由 changesets 升版本、发布链改写
  `workspace:*` 为实际版本，范围自动跟随，**源码里没有需要手动同步的版本常量**。
- 生成项目的 `package.json` 固定包含 `private: true`、`type: module`、
  `scripts.start = "napuketto"`（经 `node_modules/.bin`）、依赖只有 `@napuketto/cli`。
- 错误传播：脚手架自身异常 → `log.error` + 退出码 1；install 非 0 → 手动指引 + 退出码 1；
  用户取消 → 退出码 0，且确认前不清空任何文件。
- 启动链路见 [`docs/architecture/runtime.md`](../../../docs/architecture/runtime.md)；
  配置模板来源见 [`apps/cli/src/config/template.ts`](../../cli/src/config/template.ts)。

## 关键取舍与不变量

- **不默认 pnpm**：install/start 跟随调用方包管理器；写死 pnpm 会把 yarn/npm 用户带进不匹配的
  命令链，属缺陷而非简化。
- **配置所有权**：脚手架生成后，CLI 启动时会保留已存在的用户配置。
- **功能边界**：只做「生成可运行壳 + 引导填配置」——不下载 QQ 资源、不装配协议、不自动启动、
  不生成 readme/.gitignore；新增能力落在 cli，不落在脚手架。
