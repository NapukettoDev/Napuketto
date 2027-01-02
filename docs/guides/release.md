# CI、PR 与发布流程

> 面向贡献者与维护者：说明 Git hooks、CI 门禁、PR 模板、Changesets 规范与 npm / Koishi 发布链。
> 本地开发与测试见 [development.md](development.md)。

## CI 与 PR

改动走 PR，`main` 由 ruleset 保护（PR + 1 审批 + merge queue + 必需检查 + 签名 +
CodeQL）。`.github/workflows/release.yml` 采用 Changesets 标准 PR 模式：合入带 `.changeset/*.md` 的 PR 后，CI 自动创建或更新 `Version Packages` PR；合入该 PR 后再进入 `environment: release` 审批并发布到 npm。
版本 PR 步骤通过 Changesets v2 的 `github-token` 输入传入发布 App 的安装令牌。
Changesets 生成的 Markdown 沿用其默认输出，避免自动探测调用项目未提供的 `@biomejs/biome` 可执行命令。
`.github/workflows/ci.yml` 三个并行 job，job name 就是必需检查 context：

- `gate (build / check / test / coverage)`：Ubuntu，安装时跳过脚本，依赖审计后显式构建一次，运行 `check:static`（Biome 和 TypeScript），再运行一次 Vitest 并上传 lcov。纯版本合并队列只构建和验证导出。
- `windows (test)`：Windows，显式构建后最多用 3 个 Vitest worker 运行同一套测试。宿主子进程 fixture 由两平台各自的 Node 测试步骤执行。
- `audit (fallow 增量门禁)`：执行 `pnpm exec fallow architecture --only-rules boundaries`，校验全仓单向依赖边界。

`merge_group` 触发不可省：merge queue 只认在队列临时 ref 上跑出来的检查。改 job name
必须同步改 ruleset，否则 PR 永远等不到同名检查。

### Git Pre-commit Hook

`pnpm install` 触发 `prepare` 将 Git hooks 指向 `tooling/git-hooks/`。`pre-commit` 检查本次暂存区是否修改了 `package.json`、`pnpm-workspace.yaml` 或 `packages/loader/native`；若有，会执行 `pnpm install --lockfile-only` 校验 `pnpm-lock.yaml` 是否同步更新，存在未提交的 lockfile 差异时阻断提交。

### PR 模板

PR 模板在 `.github/PULL_REQUEST_TEMPLATE/`，按领域拆。它们**不会自动带入** PR 正文，需要显式指定：
网页端 compare URL 加 `?template=<文件名>`，CLI 用 `gh pr create --template <文件名>`（传文件名，
不是模板标题）。没有默认模板——不指定时正文为空，跨领域或一次性改动自己按「改了什么 / 验证证据 /
影响面与风险 / 关联」写清楚。

| 模板 | 文件 | 什么时候用 |
|---|---|---|
| 修复 | `bug_fix.md` | 缺陷修复：现象与复现 → 根因 → 修法 → 回归用例 |
| 特性 | `feature.md` | 新能力或功能增强：接口变化 → 依赖方向 → changeset |
| 文档 | `docs.md` | 文档与手册改动：改动清单 → 依据 → 引用核对 |
| 依赖 | `dependencies.md` | 依赖升版 / 新增 / 移除、catalog 调整 |
| 重构与性能 | `refactor_perf.md` | 行为零变化的结构调整，或行为等价的性能优化 |
| 发布 | `release.md` | 发布链、changesets 配置与包发布面字段 |

模板只负责问全该领域必须交代的信息，通用要求（验证证据、changeset、空章节写「无」）各模板里独立写全。
增删或改名模板时同步本表。

## Changesets

每个**用户可见**改动（feat / fix / refactor 涉发布内容）随改动提交
`.changeset/<名字>.md`，不要攒到发版前：

- 标准 SemVer（1.0+）：API 破坏性改动 → `major`；向后兼容的新功能 → `minor`；修复 → `patch`。
- 依赖联动由 changesets 自动处理（kernel 升版本会带动 adapter / loader / cli）。
- 纯 chore 不需要：文档、lockfile、子模块指针、删脚本、无行为变化的改名。

模板：

```md
---
"@napuketto/kernel": patch
---

fix(kernel): ……（简体中文说明）
```

漏写会导致 `changeset version` 无条目可消费、版本与 CHANGELOG 不更新。

## npm 发布与 Koishi 依赖同步

- **本地预演**：`pnpm release:dryrun` 会消费 Changesets、更新版本与锁文件，再构建并以 `--dry-run` 执行发布链。已有构建可直接用 `pnpm release:publish --dry-run`，跳过版本修改。
- **发布顺序**：本地和 CI 都调用 `pnpm release:publish`。Loader 没有工作区运行时依赖，先打包校验，正式发布时跳过 npm 已有的版本。其余包由排除 Loader 的 pnpm 递归发布命令按依赖顺序处理。预演时两个命令均启用 dry-run。
- **Koishi 适配器同步**：npm 发布任务成功后，`release.yml` 的 `notify-koishi` job 通知 Adapter-Koishi 重新检查五个 `@napuketto/*` 包的 npm latest。发布 App 须同时安装到 Adapter-Koishi，通知只申请该仓库的 `Contents: Write` 权限。通知失败可单独重跑该 job，或在 Adapter-Koishi 手动运行依赖同步。
