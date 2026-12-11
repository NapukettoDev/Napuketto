import process from "node:process";
import { QR_LINE_PREFIX } from "../../contract/constants.js";
import { sendLogin, sendQr } from "../ipc/sender.js";
import { env, isEnvEnabled } from "../runtime/env.js";
import type { CoreLoginOptionsLike, LoginProgressLike } from "../runtime/types.js";

export function buildLoginOpts(
    appid: string,
    requestedUin: string | undefined,
    qrOnly: boolean,
    isCurrent: () => boolean,
): CoreLoginOptionsLike {
    const ipcMode = isEnvEnabled(env.NAPUKETTO_IPC);
    return {
        appid,
        qrFallback: !qrOnly,
        qrOnly,
        quickUin: requestedUin,
        onLoginProgress: (progress) => {
            if (!isCurrent()) {
                return;
            }
            if (ipcMode) {
                forwardIpcLoginProgress(progress);
            } else if (progress.qr !== undefined) {
                process.stdout.write(`${QR_LINE_PREFIX}${JSON.stringify(progress.qr)}\n`);
            }
        },
    };
}

/** 身份只在宿主采纳完成后发布。 */
function forwardIpcLoginProgress(progress: LoginProgressLike): void {
    if (progress.qr !== undefined) {
        sendQr(progress.qr.pngBase64, progress.qr.qrcodeUrl);
    }
    switch (progress.state) {
        case "idle":
        case "waiting_scan":
        case "scanned":
            sendLogin(progress.state, undefined, progress.message);
    }
}
