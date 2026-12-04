# @napuketto/cli

Napuketto 命令行入口。

## 常用命令

```bash
napuketto                      # 启动：按配置启动单账号或多账号 supervisor
napuketto -q <QQ号>            # 指定账号快速登录（可传多个 -q 启动多账号）
napuketto supervisor           # 读全局配置 accounts 拉起多账号子进程
napuketto status [--json]      # 查看 supervisor 与各账号状态（支持 -q <uin>）
napuketto stop [-q <uin>]      # 优雅停止（默认全量，-q 仅停单账号）
napuketto restart [-q <uin>]   # 重启（默认全量，-q 仅重启单账号）
napuketto doctor [--json]      # 诊断配置、数据目录、QQ 文件与平台依赖
napuketto logs [-n 50] [-f]    # 查看或跟踪日志（支持 -q <uin>）
napuketto config               # 交互式配置向导（等同 config edit）
napuketto config init          # 生成默认全局配置（napuketto.toml）
napuketto config validate      # 校验配置（支持 --config / --config-json，失败退出 78）
napuketto config list          # 列出全局与账号配置（--show-secrets 显示明文）
napuketto config apply <file>  # 校验并应用外部配置文件（--show-secrets 显示明文）
napuketto config token         # 生成随机鉴权 token
```

## 全局选项

- `-d, --data-dir <dir>`：指定数据根目录（缺省 `<项目根>/.napuketto`）。
- `--stub-dir <dir>`：指定 Windows stub `QQNT.dll` 目录。
- `--qq-path <path>`：指定本机 QQ 安装路径或 `wrapper.node` 路径。
- `--no-interactive`：禁用交互式提示。
