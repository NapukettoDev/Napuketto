# CI、PR 与发布流程

> 面向贡献者与维护者：说明 Git hooks、CI 门禁、PR 模板、Changesets 规范与 npm / Koishi 发布链。
> 本地开发与测试见 [development.md](development.md)。

## CI 与 PR

改动走 PR，`main` 由 ruleset 保护（PR + 1 审批 + merge queue + 必需检查 + 签名 +
CodeQL）。`.github/workflows/release.yml` 采用 Changesets 标准 PR 模式：合入带 `.changeset/*.md` 的 PR 后，CI 自动创建或更新 `Version Packages` PR；合入该 PR 后再进入 `environment: release` 审批并发布到 npm。
`.github/workflows/ci.yml` 三个并行 job，job name 就是必需检查 context：

- `gate (build / check / test / coverage)`：Ubuntu，install → 依赖审计 → build → check →
  test（lcov 覆盖率上传 Codecov）。
- `windows (test)`：Windows，同一套单测再验一个平台，不重复 check 与覆盖率。
- `audit (fallow 增量门禁)`：执行 `pnpm exec fallow architecture --boundaries`，校验全仓单向依赖边界。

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

- 0.x 阶段：API 破坏性改动 → `minor`（`0.1.x → 0.2.x`）；修复 → `patch`。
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

- **本地预演**：`pnpm release:dryrun` 依次执行 `changeset version`、锁文件更新、全量构建与 `pnpm -r publish --dry-run --no-git-checks`；正式发布通过 `.github/workflows/release.yml`（或本地 `pnpm release`）。
- **OIDC 诊断**：`pnpm release:check-trust`（[release-trust.ts](../../tooling/release/release-trust.ts)）已从主发布链剥离，仅在新增包或排查 OIDC 信任配置失败时按需运行。
- **Koishi 适配器同步**：npm 发布任务成功后，`release.yml` 的 `notify-koishi` job 通知 Adapter-Koishi 重新检查五个 `@napuketto/*` 包的 npm latest。发布 App 须同时安装到 Adapter-Koishi，通知只申请该仓库的 `Contents: Write` 权限。通知失败可单独重跑该 job，或在 Adapter-Koishi 手动运行依赖同步。
