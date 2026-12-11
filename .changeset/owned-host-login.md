---
"@napuketto/kernel": minor
"@napuketto/loader": minor
"@napuketto/cli": patch
---

启动期只提交一套登录流程，扫码刷新共用在途请求。IPC 调用方收到 `LOGIN_RESTART_REQUIRED` 后等待旧宿主退出，再按请求选项启动新宿主。会话按本次登录身份和启动结果确认就绪。CLI 仅对已知可恢复的登录网络故障做有界重试。自建宿主共享已选构件版本和 QQ 全局数据路径，下载目录使用 `FileRecv`。
