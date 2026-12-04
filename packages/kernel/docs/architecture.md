# @napuketto/kernel 架构与跨包契约

> 本页说明 `@napuketto/kernel` 的 Flat 5-Tier 分层、Fallow 依赖边界、装配数据流、跨包契约与不变量。
> 面向 `@napuketto/kernel` 及上下游贡献者；唯一根出口 `packages/kernel/src/index.ts`。

运行时和构建统一使用 Node.js 24.11.0 及以上版本，见[运行链路](../../../docs/architecture/runtime.md#nodejs-版本契约)。

## 模块分层（Flat 5-Tier Runtime）

全部业务源码目录深度 ≤ 2 层（包根 `tests/` 镜像 `src/` 子目录结构，不计入层深），依赖严格单向：

| 层 | 目录 | 职责 | 允许依赖 |
|---|---|---|---|
| L0 | `types/` | 纯契约与协议枚举（零运行时依赖） | 无 |
| L0 | `infra/` | 错误 / 路径 / 日志 / 配置 / 事件通道 | 无 |
| L1 | `native/` | 原生防腐层：`wrapper/`（dlopen + 生命周期 + 平台参数）、`probe/`、`bridge/`、`message-codec.ts` | `types`、`infra` |
| L2 | `apis/` | 无状态语义 API：`msg/`、`group/`、`social/` + `rich-media.ts`、`flash-transfer.ts`、`regular-file.ts`、`ticket.ts`、`web.ts` | `types`、`infra`、`native` |
| L3 | `runtime/` | 有状态子系统与装配：`login/`、`cache/`、`core.ts`、`core-helpers.ts`、`core-options.ts`、`context.ts`、`lifecycle.ts`、`self-host.ts` | 全仓 |
| 出口 | `src/index.ts` | 唯一根出口，逐层汇总公共面（只 re-export） | 全部 |

- `native/` 内部四个子域并列且单向：`wrapper` 不再重导出 `probe`，由 `native/index.ts` 分别汇总 `wrapper` / `probe` / `bridge` / `message-codec`，`src/index.ts` 只转发，内部严格无环。
- `apis/` 严禁依赖 `runtime/`（`login/`、`cache/` 与装配文件），保证语义 API 无状态、可单测。
- `.fallowrc.jsonc` 为 L0–L3 和根出口分别定义 zone，CI 运行 `pnpm exec fallow architecture --boundaries` 检查整仓边界。

## 装配与数据流

```text
loader ──prepareSelfHost──▶ kernel ──dlopen/O3──▶ wrapper.node（engine → session）
  │                                     │ session.getXxxService()
  ▼                                     ▼
NapukettoCore ──▶ CoreContext     Msg/Group/Buddy/…Bridge（每 service 一个原生 listener）
                                        │ emit `${Service}/${method}`
                                        ▼
                                  NTEventChannel ──▶ 缓存（只读维护）
                                        │            └▶ adapter 订阅（协议翻译）
                                        ▼
                                    apis/*（语义化调用，失败抛 KernelError）
```

- 装配入口 `NapukettoCore.create` → `attachWrapper` → `login`，状态集中在 `CoreContext`（paths / logger / wrapper / login），不引入全局单例。
- `native/wrapper/loader.ts` 负责原生 dlopen 与 QQ 数据目录定位，`native/wrapper/lifecycle.ts` 负责 engine/session 初始化与平台配置；`session-resolver` 提供主 session 读取，并防止探测写回毒化。
- 登录状态机在 kernel（ADR-010），终端渲染在 cli。自建宿主通过 `prepareSelfHost` 在 engine 装配前加载 wrapper 并激活 O3 分发，O3 缺失时报告原生引导失败。
- kernel 保留启动时创建的 session，登录成功后先 init 再启动并等待消息服务。软重登可复用已就绪的 session；每次协议装配从 kernel 取得独立运行时与清理函数。

## 跨包契约

- **loader 装配**：loader 动态 import kernel（`NAPUKETTO_KERNEL_ENTRY`），通过 `prepareSelfHost` 加载原生模块；登录成功后调 `createKernelRuntime` 建 5 条通道 + 桥、群/好友缓存、各 Api、自身信息；软重登前调 `dispose()` 注销桥与缓存订阅。IPC 模式经 `forwardChannel`（通道 `onAny`）把事件转成 IPC 消息，协议模式由 adapter 直接订阅。
- **adapter 只做三件事**：订阅事件通道、读缓存、调语义化 API。禁止触碰 `wrapper.node`、session、原生 service，也禁止自己注册原生 listener。协议翻译是纯函数，可单测（ADR-008）。
- **错误传播**：kernel 抛 `KernelError`；adapter 只做 `code → 协议码` 映射，不解析原生 `{result, errMsg}`。事件链路异常经通道 `onError` 上报，不向原生回调抛出。
- **类型与配置**：adapter 可 import kernel 的实体/枚举类型；配置由 kernel `ConfigBase` 读写，boot 以账号协议段作 seed。`ConfigError`（退出码 78）是进程级契约，不映射成协议错误。
- **依赖方向**：kernel 无内部依赖，不 import adapter / network / media / loader；媒体能力只在 adapter 侧使用（ADR-011）。

## 关键取舍与不变量

- **无全局单例**（ADR-015 推论）：logger / cache / event-channel / Api 都由装配层实例化，每进程一份；改代码不得引入模块级可变单例。
- **错误分类只做一次**（ADR-009）：原生结果只在 `apis/result.ts` 解包，其他层不得重复判断 `result` / `errMsg`。
- **翻译纯函数、缓存只读**（ADR-008）：协议层不得在翻译过程中调 API 或写缓存；缓存由事件主动维护、查询惰性回填。群精华列表的 diff / 首帧 baseline 与串行同步器归 `runtime/cache/essence-cache.ts`（ADR-028），协议层只消费回调结果。
- **类型层只来自运行时探测**：未实证字段保持「待探测校准」，不得凭猜测补字段或改枚举值。
- **桥只透传**：不得在原生回调里做重活或改写 payload；耗时逻辑订阅通道后异步处理。
- **原生入口只验调用点方法面**（wrapper-guards）：守卫拿到实例后，调用点（`new Session` / `session.init`）仍要检查可调用性——导出/实例随 QQ 版本漂移时抛 `KernelError`，而不是裸 TypeError；不做全量硬校验（多版本兼容优先）。
