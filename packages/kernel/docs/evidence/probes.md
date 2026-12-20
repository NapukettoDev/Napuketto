# @napuketto/kernel 探针与复现命令

> 本页保存 kernel 的进程内反射探针、IPC 诊断与 listener 录制器复现命令，仅供深水区排查，不是 API 契约。
> 原生机制与边界见 [native-and-bridge.md](../native-and-bridge.md)；逆向地址类数据不进公共文档。

## IPC 调用与探测手法

`packages/loader/src/host/ipc/actions.ts` 仅在显式设置 `NAPUKETTO_DIAG=1`（或 launcher `diagnostics: true`）时注册 `diag.sessionCall`、`diag.engineCall`、`diag.msgServiceCall`、`diag.richMediaCall`、`diag.flashCall`、`diag.utilCall` 与 `diag.richMediaTmpPaths`；常规动作表不含这些名字。启用后每个目标只接受固定方法 allowlist，`params.method = "__methods"` 枚举有长度上限的方法面，`params.args` 有数量上限：

```text
NAPUKETTO_DIAG=1
{"v":1,"type":"action","id":"1","payload":{"action":"diag.msgServiceCall","params":
 {"method":"downloadRichMedia","args":[{"msgId":"…","elemId":"…","chatType":2,
 "downloadType":2,"thumbSize":0}]}}}
```

`diag.richMediaTmpPaths` 只读枚举临时目录方法面，不触发 setters 等副作用；破坏性实验用 kernel 自己的 `probeRuntime` / listener 录制器，不扩大 IPC 反射面。

## 方法面、arity 与字段枚举

- **零成本签名探测**：0 参调用读原生断言文本（`assertion (argc == N) failed: … needs N arguments`），`argc` 不符时只断言、无副作用；NAPI 方法挂在实例自身而不在原型，`__methods` 需合并 `ownKeys` 与原型属性名去重。
- **字段枚举**：NAPI 绑定按属性名读取 JS 对象，传 Proxy 记录 `get` 陷阱里的 `String(k)` 即得原生读取的字段名与顺序；未知嵌套字段返回递归代理让调用继续走。已知字段填真值 + 未知字段递归兜底后，额外读取字段数 = 0 说明 schema 完整。

## listener 录制器

| 项 | 值 |
|---|---|
| 开关 | `NAPUKETTO_LISTENER_RECORD=1` |
| 接缝 | loader bootstrap，在 `runProbePhase` 之前（session 就绪、协议装配之后） |
| 产物 | `NAPUKETTO_CFG_DIR/napuketto-listener-record.jsonl`（本次截断后逐行 append） |
| 行格式 | `{ts, service, event, args}`，args 经 probe-serialize 截断 |
| 合成事件 | `<get>` / `<has>` / `<ownKeys>` / `<registered>`（注册行带 listenerId） |
| 仪器面 | Msg、Group、RecentContact、BdhUpload、OnlineStatus、Lock、FileAssistant、Buddy、ProfileLike、NodeMisc + LoginService |
| 注册方法 | 精确名 `addKernel<简称>Listener` 优先，回退 `/^add(Kernel)?\w*Listener$/` |

原理（`src/native/probe/probe-listener.ts`）：原生 listener 是普通 JS 对象 + NAPI 按名反射回调，`createRecordingListener` 用 Proxy `get` 返回记录函数，只序列化入参、绝不反向调用原生。录制器与业务 bridge 并存，软重登后随旧 session 失效，重录须重启进程。

## 运行时探测产物

`probeRuntime(ctx)`（`src/native/probe/probe.ts`，`NAPUKETTO_PROBE=1` 时 loader 调用）输出 `NAPUKETTO_CFG_DIR/napuketto-probe.json`：包含 session 枚举、各 `get*Service` 方法面、engine 调用、`loginService` 形状；`types/services/` 以该产物为权威来源。
### 原生戳一戳参数

QQNT `9.9.37-54395` 的 `sendNudge` 校验三个位置参数 `(peer, arg2, arg3)`，第二、三项为数字 QQ 号/群号字符串（传 `u_...` UID 返回 `result: -1`）：
- 私聊（`chatType: 1`）：`(friendPeer, selfUin, friendUin)` 返回 `{ result: 0, errMsg: "success" }`（顺序对调返回 `-2`）。
- 群聊（`chatType: 2`）：`(groupPeer, targetUin, groupCode)` 返回 `{ result: 0, errMsg: "success" }`（传 `(groupPeer, selfUin, targetUin)` 返回 `-200`）。

`setContactLocalTop` 与 `sendShowInputStatusReq` 的实测参数数分别为 2 和 3。

### 群 @全体剩余次数（`getGroupRemainAtTimes`）

QQNT `9.9.37-54395` 的 `groupService.getGroupRemainAtTimes(groupCode)` 返回 `{ errCode: 0, errMsg: "", atInfo }`，其中 `atInfo` 字段名为 `canAtAll`（boolean）、`RemainAtAllCountForUin`（number，首字母大写）、`RemainAtAllCountForGroup`（number，首字母大写）、`atTimesMsg`（string）、`canNotAtAllMsg`（string）。

### 合并转发发送与回查（`multiForwardMsgWithComment` / `getMultiMsg`）

QQNT `9.9.37-54395` 下 `buildMultiForwardMsg` + `sendMsg` 不会向服务端上传合并包，回查 `arkElement.bytesData` 中 `meta.detail.resid` 为空串；改用 `multiForwardMsgWithComment(msgInfos, srcContact, dstContact, commentElements, msgAttrs)`（5 参）后返回 `{ result: 0, errMsg: "success" }`，`onMsgInfoListUpdate` 推送 `sendStatus: 2` 且 `elementType: 10`（`arkElement.bytesData` 含 `app: "com.tencent.multimsg"` 与非空 `meta.detail.resid`，`multiForwardMsgElement` 为 `null`）。回查内容需调用 `getMultiMsg(peer, rootMsgId, parentMsgId)`（顶层合并转发第三参传 `msgId` 本身，传 `resId` 返回 `result: 5`）。

### 用户详情 QQ 等级（`getUserDetailInfoByUin` / `getUserDetailInfo`）

Linux QQNT `3.2.35-54395` 下查询公开 QQ `10001` 时，`detail.commonExt.qqLevel` 返回图标计数对象 `{ penguinNum: 0, crownNum: 0, sunNum: 3, moonNum: 1, starNum: 1 }` 而非整数；按 `penguinNum * 256 + crownNum * 64 + sunNum * 16 + moonNum * 4 + starNum` 换算为整数等级 `53`。
