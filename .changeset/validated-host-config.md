---
"@napuketto/adapter": patch
"@napuketto/cli": minor
"@napuketto/loader": patch
---

单账号 `-q` 启动也需要包含账号的有效主配置；原先只提供补丁开关的配置需要补全 `accounts`。启动、网络和 IPC 使用同一份经过校验的配置快照，配置损坏或登录账号无法匹配时以 78 退出。统一校验监听端口，报告具体账号和字段路径。
