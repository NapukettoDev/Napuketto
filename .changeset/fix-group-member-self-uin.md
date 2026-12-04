---
"@napuketto/adapter": patch
---

修复群成员单查（OB11 / Milky `get_group_member_info` 与 Satori `guild.member.get`）查询机器人自身或 `getUidByUins` 未命中成员时误报 `NOT_FOUND` 的问题，并为 `uinToUid` / `uidToUin` 增加登录账号自身 `selfUin ↔ selfUid` 快捷路径（覆盖群消息 `@` 机器人回填等高频入口）
