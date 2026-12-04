---
"@napuketto/kernel": patch
"@napuketto/loader": patch
---

加固 kernel 与 loader 安全边界：清洗富媒体文件名并校验目标目录边界，收紧票据域名/UIN 校验、Cookie 原型隔离与群空间重定向策略，收敛诊断白名单与探测落盘权限/脱敏，补充本地常规文件预检，加固 Windows node.exe 下载完整性与原子落盘、日志隔离目录权限、LD_PRELOAD 校验及 file:// URL 编码。
