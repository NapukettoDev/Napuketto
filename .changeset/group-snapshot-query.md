---
"@napuketto/kernel": patch
"@napuketto/adapter": patch
---

冷查群信息时等待完整群列表或空快照，避免将原生请求回执误判为无群。未注入群缓存的 OneBot 11、Satori 和 Milky 调用方通过新增的 `GroupApi.getGroupListSnapshot()` 查询，原有 `getGroupList()` 触发刷新行为保持兼容。
