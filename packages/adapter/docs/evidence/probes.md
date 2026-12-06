# @napuketto/adapter 探针命令与实机字段样本

> 本页保存协议适配器的探针命令与实机字段校准样本，仅供深水区排查，不是 API 契约。
> 对应实现见 [message-pipeline.md](../message-pipeline.md) 与 [protocols-impl.md](../protocols-impl.md)。

## 探针与复现命令

### sysmsg 原始字节解码

```toml
[log.levels]
ob11 = "debug"   # milky 校准日志同源，按模块名替换
```

`decodeProtoTree` / `extractSysMsgEnvelope` 位于 `src/internal/domain/sysmsg/`（不对外导出），可用仓库源码路径传入日志中的十进制字节序列解码：

```bash
node probe-sysmsg.mjs 10 64 18 0 1 ...
strings -a <wrapper.node> | grep -E "OnSysMsg|OnRecvSysMsg|Dispatcher sys msg"
```

### 协议隔离与连接对照

```bash
websocat ws://127.0.0.1:3001             # OB11 反向 WS（含 post_type）
websocat ws://127.0.0.1:3002/v1/events   # Satori 事件 WS（含 op）
```

## 字段样本与边界表现

### CQ 码转义与 canonical 对照

CQ 转义（纯文本 `&` `[` `]`，参数额外 `,`）：`a&b[c]d` → `a&amp;b&#91;c&#93;d`、`a,b` → `a&#44;b`；`&amp;` 最后解以防二次转义。无闭合 `]` 时剩余按文本；未知 CQ 类型保留原文为 `text` 段；未知 segment 兜底按 `xml`。

| canonical | OB11 segment data |
|---|---|
| `text` | `{text}` |
| `at` | `{qq, name?}` |
| `image` / `voice` / `video` | `{file: path, url?}`（voice → `record`） |
| `face` | `{id}` |
| `file` | `{file: name ?? path}` |
| `reply` | `{id: messageId}` |
| `forward` | `{id: messageIds[0] ?? ""}` |
| `json` / `xml` | `{data: raw 字符串或 JSON 序列化}` |

### Msg/onRecvSysMsg 字节布局与识别样本

字符串表含 56 个 `OnSysMsg*` 处理器（无 sign 处理器，`group_sign` 不走 sysmsg）。已验证的识别键：

| 键 | 规则 | 字段路径 |
|---|---|---|
| OB11 `732:21` | `group_card` | `strings = [群号, 对象 uid, 新值, 旧值]`（`strings[0]` 全数字 + `strings[1]` 以 `u_` 开头） |
| Milky `732:16` | `group_message_reaction` | `f1.f1` 群号；`f3.f2.f44.f1.f1` 明细（`f2.f1`=msgSeq，`f3` face 块：`f1` faceId，`f5` 1=添加/2=撤销） |
| Milky `732:1` | `group_essence_message_change` | `f1.f1` 群号；`f1.f8.f8.f1` msgSeq |

### Linux 原生宿主与四协议入站样本

- **Linux 空值与时间单位**：Linux 3.2.x 将未命中元素变体置 `null`（须用 `!= null` 判定），`msgTime` 为 10 位秒（Windows 13 位毫秒，经 `toUnixSeconds` 归一），`sendNickName` 缺失时回退 `sendMemberName`。
- **KuroBridge golden 帧**（`kurobridge-ws.v1` / `1.0.0`）：
  ```text
  {"header":{"type":"hello","id":"<id>"},"body":{"peerId":"10001","platform":"qq","protocolVersion":"0.4.0"}}
  {"header":{"type":"hello_ack","id":"<id>"},"body":{"ok":true,"channelBindings":["808"]}}
  {"header":{"type":"chat"},"body":{"channel":"808","sender":"小明","content":"你好世界"}}
  {"header":{"type":"command_result","id":"<id>"},"body":{"ok":true,"output":["added","done"]}}
  ```
- **Milky 合并转发差异**：临时消息法（逐条 `sendMessage` → `sendForwardMessage` → `recallMessage`）下节点发送者恒为机器人自身，`title`/`preview`/`summary`/`prompt` 忽略，撤回窗口会产生 `message_recall` 噪音；群文件下载链接仅覆盖根目录，私聊文件按 `msgId`、精华按 `群:seq:方向` 去重。
