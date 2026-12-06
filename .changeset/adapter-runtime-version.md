---
"@napuketto/adapter": patch
---

修复 Milky `get_impl_info` 返回的 `impl_version` 在构建期被静态内联导致版本滞后的问题，与 KuroBot 统一改为运行时从 `@napuketto/adapter` 的 `package.json` 读取并缓存版本号
