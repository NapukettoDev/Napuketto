---
"@napuketto/kernel": patch
"@napuketto/loader": patch
"@napuketto/adapter": patch
---

先装配事件消费者与缓存订阅，再注册原生监听并上报在线。首批 IPC 事件在 ready 之后交付。合并同会话的群列表、单成员和好友快照在途查询，保留显式强刷与已知空列表。
