---
"@napuketto/cli": minor
---

启动字符画仅在终端内运行默认启动或 `supervisor` 时显示。`status` 在终端内默认显示 Supervisor 和账号状态面板，重定向 stdout 或指定 `--json` 时输出包含 `supervisor` 和 `accounts` 的 JSON。原先解析 `status` 日志的脚本可改用 `status --json`。运维命令会应用 `-q` 指定的单个账号，并对非法值返回退出码 `78`。
