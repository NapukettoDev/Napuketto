import { EXIT_LOGIN_RESTART_REQUIRED } from "../../contract/constants.js";
import { isShuttingDown, requestShutdown } from "../../lifecycle/shutdown.js";
import { sendStatus } from "../ipc/sender.js";
import type { IpcLoginControlPayload } from "../ipc/server.js";

/** 原生登录无法取消。只有父进程能等旧宿主退出后应用新的登录意图。 */
export function requestLoginRestart(options: IpcLoginControlPayload): void {
    if (isShuttingDown()) {
        return;
    }
    const message = "等待当前宿主退出后重新登录";
    sendStatus("failed", message, {
        code: "LOGIN_RESTART_REQUIRED",
        message,
        restartLogin: options,
    });
    void requestShutdown("IPC 请求重新登录", EXIT_LOGIN_RESTART_REQUIRED);
}
