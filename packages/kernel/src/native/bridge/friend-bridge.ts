/**
 * FriendBridge：把 buddy service 的原生回调（onBuddyReqChange / onBuddyListChange 等）推入
 * `NTEventChannel<BuddyListener, "Buddy">`（与 MsgBridge / GroupBridge 同构，ADR-003）。
 * 方法名证据：wrapper.node（9.9.33-52230）二进制字符串提取；参数形状待真实事件校准（透传 unknown）。
 */

import type { NTEventChannel } from "../../infra/event-channel.js";
import { requireKernelService } from "../../infra/type-guards.js";
import type {
    BuddyListener,
    NodeIKernelBuddyService,
    NodeIQQNTWrapperSession,
} from "../../types/index.js";

/** 好友事件通道的固定类型（事件名前缀 "Buddy"）。 */
export type BuddyEventChannel = NTEventChannel<BuddyListener, "Buddy">;

/**
 * 好友事件桥：注册原生监听 → 回调 emit 到 channel。
 * 无全局单例（ADR-015 推论）——每进程每 session 实例化一份。
 */
export class FriendBridge {
    private readonly service: NodeIKernelBuddyService;
    private readonly channel: BuddyEventChannel;
    private registration: { id?: number } | null = null;

    constructor(session: NodeIQQNTWrapperSession, channel: BuddyEventChannel) {
        this.service = requireKernelService(session.getBuddyService(), "getBuddyService", [
            "addKernelBuddyListener",
        ]);
        this.channel = channel;
    }

    /** 注册原生监听（幂等）。 */
    register(): void {
        if (this.registration !== null) {
            return;
        }
        const registration: { id?: number } = {};
        this.registration = registration;
        const currentChannel = () =>
            this.registration === registration ? this.channel : undefined;
        const listener: BuddyListener = {
            onBuddyReqChange: (arg) => currentChannel()?.emit("Buddy/onBuddyReqChange", arg),
            onBuddyListChange: (arg) => currentChannel()?.emit("Buddy/onBuddyListChange", arg),
            onBuddyListChangedV2: (arg) =>
                currentChannel()?.emit("Buddy/onBuddyListChangedV2", arg),
            onBuddyDeleted: (arg) => currentChannel()?.emit("Buddy/onBuddyDeleted", arg),
        };
        try {
            const id = this.service.addKernelBuddyListener(listener);
            if (this.registration === registration) {
                registration.id = id;
            } else {
                this.service.removeKernelBuddyListener(id);
            }
        } catch (err) {
            if (this.registration === registration) {
                this.registration = null;
            }
            throw err;
        }
    }

    /** 注销原生监听（幂等）。 */
    unregister(): void {
        const id = this.registration?.id;
        this.registration = null;
        if (id !== undefined) {
            this.service.removeKernelBuddyListener(id);
        }
    }

    /** 释放（等价 unregister，幂等）。 */
    dispose(): void {
        this.unregister();
    }

    /** `using bridge = ...` 自动释放。 */
    [Symbol.dispose](): void {
        this.unregister();
    }
}
