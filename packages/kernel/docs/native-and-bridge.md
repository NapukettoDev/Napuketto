# @napuketto/kernel 原生加载、事件桥与探测边界

> 本页说明 `wrapper.node` 加载、平台参数解析、`NTEventChannel`、原生事件桥、运行时探测及跨平台元素空值契约。
> 面向 `@napuketto/kernel` 贡献者；源码位置 `packages/kernel/src/native/` 与 `packages/kernel/src/infra/event-channel.ts`。

## 平台参数与路径解析

- 自建宿主使用已选定构件的版本和同目录 `major.node` 中的 appid 与 qua。无法确认与当前平台及版本匹配的嵌入 qua 时终止启动。engine 的 `app_version`、登录和会话的 `clientVer` 使用同一完整版本，`deviceInfo.buildVer` 保留已部署的完整版本格式。
- `buildEngineConfig` / `buildSessionConfig` 接受显式 `platform` 覆盖；`use_xlog` 在非 Windows 打开。
- Core 登录和会话激活优先使用显式 `appid`，缺省从 `wrapper.node` 同目录的 `major.node` 解析（路径优先取 wrapper 上下文的 `wrapperPath`，其次取 `NAPUKETTO_WRAPPER_PATH`），解析失败抛 `INVALID_PARAM`。
- `resolveQqUserDataRoot`：Linux 直接用数据根（`NAPUKETTO_DATA_ROOT` 或 `attachWrapper` 的 `env.dataRoot`）；Windows 走官方 `getNTUserDataInfoConfig()` + `Tencent Files` 兜底。`resolveQqGlobalPath` 统一拼 `<数据根>/nt_qq/global`，不读写 `$HOME`。
- 自建宿主使用同一个 engine 全局路径作为登录、会话和媒体读取的解析结果，下载位置是其下的 `FileRecv`。
- 调试入口注入 `NAPUKETTO_SANDBOX_ROOT` 时，Windows 与 Linux 都使用已校验的沙箱数据根。配置、数据和日志路径在写盘前检查真实路径边界：不存在的路径按最近的真实祖先解析，已有的符号链接和 junction 按其目标检查。

## 事件桥（`src/native/bridge/`）

每个 Service 只注册一次原生 listener（ADR-003）：桥把回调原样 `emit` 进类型化通道，payload 不改写；缓存维护与协议翻译各自订阅通道。

| 桥 | 原生服务 / 注册方法 | 事件前缀 |
|---|---|---|
| `MsgBridge` | `getMsgService` / `addKernelMsgListener` | `Msg/` |
| `GroupBridge` | `getGroupService` / `addKernelGroupListener` | `Group/` |
| `FriendBridge` | `getBuddyService` / `addKernelBuddyListener` | `Buddy/` |
| `RecentContactBridge` | `getRecentContactService` / `addKernelRecentContactListener` | `RecentContact/` |
| `LoginBridge` | 装配方注入的 `loginService` 实例 | `Login/` |

事件面（方法名即事件名后缀）：

- `Msg`：`onRecvMsg`、`onRecvMsgReadReport`、`onRecvMsgReceipt`、`onMsgInfoListUpdate`、`onRecvOfflineFileMsg`、`onFileMsgCome`、`onRecvOnlineFileMsg`、`onRecvSysMsg`。
- `Group`：`onGroupListInited`、`onGroupListUpdate`、`onGroupDetailInfoChange`、`onMemberListChange`、`onMemberInfoChange`、`onGroupNotifiesUpdated`、`onGroupSingleScreenNotifies`、`onShutUpMemberListChanged`、`onGroupEssenceListChange`。
- `Buddy`：`onBuddyReqChange`、`onBuddyListChange`、`onBuddyListChangedV2`、`onBuddyDeleted`。
- `RecentContact`：`onRecentContactListChangedVer2`、`onRecentContactNotification`。
- `Login`：`onLoginDisConnected`、`onLogoutSucceed`。

桥的构造期一次性取服务（getter 返回空抛 `INVALID_STATE`），`register` 幂等（已有 listenerId 直接返回），`unregister` 注销。未校准的回调参数类型保持 `unknown`，由订阅方防御性收窄。

## 类型化事件通道（`NTEventChannel`）

`NTEventChannel<L, Name>` 不继承 Node `EventEmitter`（ADR-003）：

- 事件名由 Listener 接口方法名编译期推导为 `${Service}/${method}`，写错编译期报错。
- `on(event, handler)` 返回退订函数；`onAny` 整通道订阅（IPC 转发用）；`waitFor` 带 filter 与超时（默认 30s，超时抛 `TIMEOUT`，命中或超时后立即清理监听与定时器）；`onError` 汇总订阅者异常。
- `emit` 对订阅者做快照并逐个 `try/catch`：单个订阅者同步抛错或异步拒绝都不打断派发，统一经 `onError` 交付。关闭默认 10 监听器上限，允许同一 Service 挂多个订阅者。

## 类型探测、录制器与空值契约

- **类型层来自运行时探测**：`types/services/`（service 方法面）、`types/listeners/`（回调面）、`types/entities.ts`（`RawMessage` / `RawElement` / `Ptt` / `Video` 等）来自加载 `wrapper.node` 后的运行时反射与实体 JSON 观察（ADR-006），探测代码在 `src/native/probe/`。新增原生能力先补探测产物，再改类型与实现。
- **listener 录制器**：`probe-listener.ts` 是探测工具而非运行路径：`NAPUKETTO_LISTENER_RECORD=1` 时由 loader bootstrap 在探测之前挂上 Proxy 万能监听器，把原生实际调用的回调名逐行写入 `NAPUKETTO_CFG_DIR/napuketto-listener-record.jsonl`。它与业务 bridge 并存、不替代 bridge，探测产物增量落盘，不写逆向地址。复现命令见 [evidence/probes.md](./evidence/probes.md)。
- **原生元素空值契约（跨平台）**：Linux 3.2.x 原生对象把未命中的变体字段显式置 `null`（Windows 省略为 `undefined`）。因此 `RawElement` / `GrayTipElement` 及其子元素的可选字段类型统一声明为 `T | null`，读取方一律用 `== null` / `!= null`（禁止只判 `=== undefined`）；新增字段读取时由 `tsc` 强制收窄。`MsgBridge.emitPicAware` 对落盘宽限判定做异常隔离，逐元素空值兜底由 canonical 层负责。
