---
"create-napuketto": minor
"@napuketto/cli": patch
---

为脚手架增加四协议快速配置向导、完整注释及 Docker 模板选项。支持无交互创建、自定义 QQ 号和协议、监听地址及跳过安装。非回环监听自动生成随机 Token，终端摘要仅显示末四位，POSIX 配置文件以 `0o600` 创建。

CLI 的零依赖配置模板支持覆盖 KuroBot 服务端 URL 和独立设置入站协议 Token，并与脚手架共用 QQ 号校验。
