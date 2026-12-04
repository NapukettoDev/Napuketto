---
"@napuketto/adapter": patch
---

OB11 发送 `image`/`record`/`video` 及视频 `thumb` 支持 `base64://` 载荷：解码写入动作级受控缓存（不受 `localMediaRoots` 限制），计入消息字节预算与新增的 `decodedBytes` 统计，动作结束自动回收；`base64://` 解码落盘下沉为 Milky 与 OB11 共用的内部原语。本地媒体接受硬链接数大于 1 的普通文件，打开前后仍按卷/文件标识核验身份；未知 URI 协议、非普通文件与硬链接安全策略拒绝分别给出明确错误信息，不再统一报“本地媒体路径未授权或文件不可用”。
