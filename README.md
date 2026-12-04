<div align="center">
<h1 id="napuketto">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/wordmark-dark.svg">
    <img src=".github/assets/wordmark-light.svg" alt="Napuketto" width="740">
  </picture>
</h1>
<p>
  <a href="https://github.com/NapukettoDev/Napuketto/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/NapukettoDev/Napuketto/ci.yml?style=flat-square&label=CI" alt="CI"></a>&emsp;
  <a href="https://www.npmjs.com/package/create-napuketto"><img src="https://img.shields.io/npm/v/create-napuketto?style=flat-square&label=npm&color=cb3837" alt="npm"></a>&emsp;
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="License"></a>
</p>
</div>

> [!WARNING]
> 本项目基于 MIT 协议开源，仅用于个人技术学习、协议研究与学术交流。
> 使用者在部署、修改或运行时必须严格遵守所在国家或地区的法律法规及平台服务条款，
> 严禁用于垃圾广告、恶意刷量、未授权数据抓取、网络攻击等违法违规行为。

Napuketto 是基于 QQ NT 原生模块（`wrapper.node`）的自托管多协议机器人运行时，面向 Node.js 24.11.0+（Windows x64 / Linux `amd64`）与 Docker（`linux/amd64`），采用单文件 `napuketto.toml` 与多账号受管宿主架构。

## 支持的协议与框架

| 协议 / 框架 | 传输形态 | 文档入口 |
| :--- | :--- | :--- |
| **Milky** | 单端口 HTTP + SSE / WS + WebHook | [docs/protocols/milky.md](./docs/protocols/milky.md) |
| **Satori** | HTTP RPC / WS 事件 | [docs/protocols/satori.md](./docs/protocols/satori.md) |
| **OneBot 11** | HTTP / WS / 反向 WS / Webhook | [docs/protocols/onebot11.md](./docs/protocols/onebot11.md) |
| **KuroBot** | 出站 WS 客户端 | [docs/protocols/kurobot.md](./docs/protocols/kurobot.md) |
| **Koishi** | 嵌入式适配器插件 | [Adapter-Koishi](https://github.com/NapukettoDev/Adapter-Koishi) · [npm](https://www.npmjs.com/package/koishi-plugin-adapter-napuketto) |

## 快速开始

- **运行环境**：Node.js 24.11.0+（Windows 10/11 x64 或 Linux `amd64`），无需安装 QQ 客户端。
- **Linux 依赖**：需 `libgnutls30`（Ubuntu 24.04 为 `libgnutls30t64`）与 X11 客户端库，见[运维手册](./docs/guides/operations.md#linux-原生宿主)。

### 创建并启动

```bash
pnpm create napuketto
cd <项目名>
pnpm start
```

首次启动会在项目根目录生成 `napuketto.toml`，按注释填写 `qq` 与各协议 `token`。

<details>
<summary>使用 Docker 部署（仅支持 linux/amd64）</summary>

```bash
curl -fsSL https://raw.githubusercontent.com/NapukettoDev/Napuketto/main/docker/compose.yaml -o compose.yaml
curl -fsSL https://raw.githubusercontent.com/NapukettoDev/Napuketto/main/docker/napuketto.toml.example -o napuketto.toml

docker compose up -d
docker compose logs -f
```

完整说明见 [Docker 部署指南](./docs/guides/docker.md)。
</details>

### 常用运维命令

```bash
pnpm exec napuketto status
pnpm exec napuketto stop
pnpm exec napuketto restart
pnpm exec napuketto doctor
```

详细配置、日志路径与排障见[配置指南](./docs/guides/configuration.md)与[运维手册](./docs/guides/operations.md)。

## 文档索引

完整文档路由见 [docs/README.md](./docs/README.md)：

- **架构与设计**：[架构总览](./docs/architecture/overview.md) · [运行链路](./docs/architecture/runtime.md) · [架构决策（ADR）](./docs/architecture/decisions.md)
- **配置与运维**：[配置指南](./docs/guides/configuration.md) · [环境变量与路径](./docs/guides/environment.md) · [运维手册](./docs/guides/operations.md) · [Docker 部署](./docs/guides/docker.md)
- **开发与贡献**：[贡献指南](./.github/CONTRIBUTING.md) · [工程指南](./AGENTS.md) · [开发指南](./docs/guides/development.md) · [发布与 CI](./docs/guides/release.md) · [安全策略](./.github/SECURITY.md)

> [!CAUTION]
> 本项目没有且不会有任何官方社区与交流群聊（无 QQ 群、Telegram 群组或 Discord 频道）。

## English

**Napuketto** is a self-hosted, multi-protocol bot runtime for Node.js 24.11.0+ (Windows / Linux x64) and Docker (`linux/amd64`), built around a supervised per-account host architecture with configuration in a single `napuketto.toml`.

- **Protocols & Adapters**: Supports **Milky**, **Satori**, **OneBot 11**, and **KuroBot**, plus an embedded [Koishi](https://github.com/NapukettoDev/Adapter-Koishi) adapter.
- **Quick Start**: Scaffold a project with `pnpm create napuketto` or deploy via Docker.
- **Documentation**: Maintained in Chinese; see [docs/README.md](./docs/README.md).

*Original implementation, MIT License ([LICENSE](./LICENSE)). Intended strictly for personal technical learning, protocol research, and academic exchange.*
