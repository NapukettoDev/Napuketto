# create-napuketto

需要 Node.js 24.11.0 或更高版本。

一键生成 Napuketto 机器人项目（pnpm / yarn / npm 均可）。

```bash
pnpm create napuketto            # 交互输入部署目录名（回车取默认 Napuketto）
pnpm create napuketto my-bot     # 位置参数指定目录，跳过交互
```

## 命令行选项

- `-f, --forced`：覆盖目标目录中已存在的文件。
- `-y, --yes, --no-interactive`：跳过交互式确认，使用默认值或命令行参数。
- `--preset <full|docker|custom>`：选择配置预设。
- `--qq <uin>`：预填机器人 QQ 号。
- `--protocol <list>`：指定启用的协议（逗号分隔）。
- `--host <addr>`：指定监听地址。
- `--no-install`：仅生成项目文件，跳过包管理器依赖安装。
- `-h, --help`：显示帮助信息。

生成 `package.json` / `napuketto.toml`（yarn 额外写空 `yarn.lock` 隔离父目录 workspace），
用调用方包管理器安装依赖，然后打开配置模板填写 `qq` 与 `token`；不会自动启动。

生成的用户项目依赖发布版的 `@napuketto/cli`，填好配置后 `pnpm start` 即可启动。
