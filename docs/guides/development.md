# 开发与工程化

> 面向贡献者：本页讲本地环境、常用命令、构建顺序、测试布局与代码风格。
> CI、PR 模板、Changesets 与发布流程见 [release.md](release.md)；工程红线见 [AGENTS.md](../../AGENTS.md)。

## 环境

- Node.js 24.11.0 或更高版本，pnpm 12.31.0 由根 `package.json` 的
  `packageManager` 锁定，用 corepack 或对应版本。
- TypeScript 7（原生编译器）、tsdown、biome、vitest；版本由 `pnpm-workspace.yaml` 的
  catalog 统一。

`packages/loader/native` 是私有 submodule（闭源 stub 与逆向产物），不影响主仓构建与
测试；没有访问权限时跳过：

```bash
pnpm install
git submodule update --init --recursive   # 有权限时
```

## 常用命令

| 命令 | 作用 |
|---|---|
| `pnpm install` | 装依赖；`prepare` 配 hooks 并静默构建 |
| `pnpm check` | `biome check . && tsc --noEmit && pnpm test:quiet`，提交前必跑 |
| `pnpm fix` | `biome check --write . && tsc --noEmit` |
| `pnpm test` | Vitest 单元测试与集成测试 |
| `pnpm test:quiet` | `vitest run --reporter=agent --silent=true`（支持指定包或测试文件） |
| `pnpm test:integration` | 构建后单独运行根 `tests/` 下的跨包集成测试，整组耗时应在 10 秒以内 |
| `pnpm test:coverage` | `vitest run --coverage` |
| `pnpm test:health` | 覆盖率 + `fallow health` 代码健康度审计 |
| `pnpm -r build` | 全量 tsdown 构建 |
| `pnpm build:quiet` | 静默全量构建（`--logLevel error`） |
| `pnpm config:sync` | 同步 Docker 示例配置 `docker/napuketto.toml.example` |
| `pnpm sandbox` | 初始化外部调试沙箱，显示配置位置 |
| `pnpm dev` / `pnpm start` | 在同一个外部沙箱前台启动仓库 CLI |
| `pnpm run config validate` | 校验沙箱内的配置 |

单包 watch 构建：`pnpm --filter @napuketto/kernel dev`。

## 外部调试沙箱

```bash
pnpm --filter "@napuketto/cli..." build
pnpm sandbox
pnpm run config validate
pnpm dev
```

`pnpm sandbox` 会提示 `napuketto.toml` 的位置。先填入调试账号，再校验并启动。
默认目录是仓库同级的 `Debug/napuketto-sandbox`，可用 `NAPUKETTO_SANDBOX_DIR`
覆盖。相对设置值以仓库根为基准。PowerShell 当前会话可用
`$env:NAPUKETTO_SANDBOX_DIR = '../Debug/napuketto-sandbox'` 设置。

数据、日志、缓存和原生 QQ 数据都放在外部目录。CLI 参数中的相对路径以沙箱为基准，
例如从其他地方读取配置时，给 `pnpm run config apply` 或 `pnpm run config validate --config`
传绝对路径。CLI 会拒绝越界的写入路径。调试入口加载当前 `dist`，修改源代码后先重新构建。

用 `pnpm dev status` 查询实例，`pnpm dev stop` 停止实例。需要重置时，先停止实例，再删除
含 `.napuketto-sandbox.json` 标记的沙箱目录。不同 checkout 并行使用时，各自指定独立目录。

## 构建顺序

全新环境或依赖变更后，先 `pnpm -r build`（或 `pnpm build:quiet`），再 `pnpm check` / `pnpm test`：

- `tsc` 按 NodeNext 解析 workspace 包，经 `package.json` 的 `exports` 读 `dist` 里的
  类型声明；没有 `dist` 会直接 `TS2307`。
- `tooling/package-exports.test.ts` 断言 `dist` 里的 `.d.mts` / `.mjs`，同样需要先构建。

CI 顺序固定为 build → check → test；本地全绿而 CI 红时优先怀疑这个顺序。

## 测试

- 单测统一放在包内 `tests/` 目录，根 `vitest.config.ts` 发现 `packages/*/tests/**/*.test.ts`、
  `apps/*/tests/**/*.test.ts` 与 `tooling/**/*.test.ts`。
- 集成测试从根 `tests/` 使用各包的公开导出。先执行 `pnpm build:quiet`，再运行集成测试。
  每个用例独立装配 QQNT 测试驱动和内核，适配器使用系统分配的回环端口。
  用 `seed` 预置原生状态。群和群文件先按群号索引，成员、好友和资料按 UID 索引，消息按原生消息 ID 索引。
  用 `driver.intercept("msg.sendMsg", handler)` 替换单个原生方法，返回的函数用于撤销拦截。
  原生驱动对尚未模拟行为的方法会报错并指出方法名，用例可为这些方法设置拦截器。
  `waitFor` 在诊断事件到来后检查条件，用例可为自有事件调用 `recorder.record`。
  用例结束后调用 `dispose` 清理适配器、原生监听和临时目录。
- 媒体集成测试通过 OB11 HTTP 发出真实 PNG 和 SILK，通过 QQNT 测试驱动核对发送元素及落盘字节。
  下载策略和消息预算用回环 HTTP 源验证，动作返回后立即检查暂存目录。
  入站测试通过 OB11 WebSocket 获取媒体标识，再通过 HTTP 按标识验证导出快照。
- 缓存冷启动用例为每个协议独立装配运行时，通过回环 HTTP 验证自身 UIN、群成员列表和好友资料回退。
  好友用例可单独注入原生好友快照读取结果，保持内核 `BuddyCache` 冷启动。
- 入站用例通过 OB11 WebSocket、Milky SSE、Satori WebSocket 检查引用解析和畸形消息后的连续广播。
  不符合静态 `RawMessage` 形状的夹具用 `emitRawRecvMsg` 送入同一个原生监听回调。
- 异步发送用例固定墙钟时间并并发请求 OB11，检查原生确认关联 ID 及查询、撤回使用的服务端消息 ID。
  群文件用例从 OB11 和 Milky 触发上传与查询，通过原生回执检查错误传播及目标目录确认。
- 多协议传输用例在同一内核运行三个适配器，用回环 HTTP、WebSocket 和 SSE 检查鉴权及事件格式，
  并由独立的回环 WebSocket 服务端触发 OB11 重连和关停。
- 生命周期用例用真实配置文件触发 OB11 和 Satori 的热重载，并检查旧端口、鉴权、事件次数和关停后的资源。
  配置用例比较内联与磁盘配置来源，覆盖 CLI 和 loader 的协议校验及退出码 `78`。
- 单测不加载真实 `wrapper.node`：用最小化 stub/fixture 覆盖协议翻译、配置、连接状态机、日志、
  文件系统边界；平台相关逻辑用 `skipIf` 或纯函数注入平台参数。
- `tooling/package-exports.test.ts` 守护发布包的 `exports` 形状与发布元数据：全仓
  Pure ESM（只有 `types` + `default` 两个条件，子路径同样带 `default`，CJS 由
  Node.js 的 `require(esm)` 加载）、`engines.node`、库包的 `sideEffects: false`、
  `publishConfig.access: public` / `provenance: true`、`files` 白名单；另外三条回退
  门禁：catalog 内的依赖必须写 `catalog:`（防版本再分叉）、`packages/media/dist`
  小于 50 KB（防 tsdown 又把第三方库内联回产物）。
- `pnpm-workspace.yaml` 开了 `engineStrict: true`：Node 版本不满足 `engines` 时
  `pnpm install` 直接 `ERR_PNPM_UNSUPPORTED_ENGINE`（默认只警告）。

修复 Bug 时，满足任一条件就必须补跨包集成回归用例。

1. 修复修改了两个或以上 workspace 包的 `src/`。
2. 根因属于四类高风险跨层问题之一，包括原生事件、数据转换与缓存回退，媒体安全与资源预算，
   协议传输鉴权与异步回执，以及配置优先级与运行时生命周期。
3. 线上或 QA 能复现问题，而现有单测全部通过。

## 代码风格

biome 已强制，手动也须遵守：

- 缩进 4 空格，行尾 LF；类型导入一律 `import type`。
- `tsconfig.json` 开启 `strict` 全家桶、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、
  `verbatimModuleSyntax`、`erasableSyntaxOnly`、`noPropertyAccessFromIndexSignature`、
  `noImplicitOverride`、`noImplicitReturns`、`noFallthroughCasesInSwitch`、`noUnusedLocals/Parameters`。
- 禁止裸 `any`、虚假强转（`as unknown as`）；异步调用必须 `await` 或显式 `.catch`。
- 业务错误抛类型化错误（kernel 用 `KernelError`），不静默吞；日志统一走 pino。
- kernel 无全局单例：logger / cache / event-channel 由装配层实例化持有。

## 实现方式

- **设计先行**：写代码前先更新对应包的 `docs/`；改跨包契约同步
  `docs/architecture/`。
- **一个模块一个模块推进**：按包设计书的实现顺序做，不跨模块跳跃；每完成一个模块跑一次
  `pnpm check`。
- **新协议**：在 `packages/adapter` 内新增目录，复用 core 框架，不改 network、不改 kernel。
- **接口变更同步文档**：配置字段、协议面变化时更新 `docs/` 对应文档；文档只描述机制与
  路径，不复制类型签名。
