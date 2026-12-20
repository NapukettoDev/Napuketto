---
"@napuketto/loader": patch
"@napuketto/media": patch
"@napuketto/cli": patch
---

支持 Linux arm64 原生部署与多架构 Docker 镜像：

- `@napuketto/media`：升级 `silkr` 至 `^1.2.0`（支持 `linux-arm64` 原生 SILK 编解码）。
- `@napuketto/loader`：随包发布 `native/prebuilt/linux-arm64/libnapuketto_stub.so`，按架构解析默认 stub；arm64 启动链自动预加载 `libuuid.so.1`；7-Zip 在 arm64 下支持 `NAPUKETTO_7Z_PATH` > 系统 PATH > 自动下载官方 `linux-arm64` 归档；`releases.json` 纳入 `linux/arm64` QQ 构件维护。
- `@napuketto/cli`：`napuketto doctor` 按当前架构检查默认 Linux stub。
