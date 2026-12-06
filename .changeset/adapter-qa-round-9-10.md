---
"@napuketto/adapter": patch
---

- OneBot 11 在 `auto_escape: true` 时原样发送字符串，精华列表回填本地已登记的短消息 ID，陌生人查询拒绝非法 QQ 号。
- Satori 对文本和属性值统一解码实体，群组和用户动作使用与频道一致的数字 ID 校验。
- Milky 的临时资源链接查询与私聊文件上传错误省略物理路径，保留原有错误码。
