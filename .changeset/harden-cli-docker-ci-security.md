---
"@napuketto/cli": patch
---

加固 CLI、Docker 与 CI 安全边界：`config init` 已存在配置不再明文输出到 stdout；配置预览扩展 `authorization`/`apiKey` 与 URL 凭据/查询参数脱敏；KuroBot 向导地址校验拒绝 userinfo 与片段；supervisor 强杀 `selfHostPid` 前校验进程命令行身份；运行时状态文件以 `0o600` 权限落盘并校验 `uin` 与目录匹配；`logs`/`status` 在 TTY 下剥离 VT 与 C1 控制字符，`log-tail` 增加 64 KiB 单行长度上限防 OOM；同步加固 Docker 安装/入口脚本、只读配置挂载、Release OIDC 固定 Node 版本及 Socket/Triage 工作流配置。
