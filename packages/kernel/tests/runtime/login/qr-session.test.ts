import { describe, expect, it, vi } from "vitest";
import { QrLoginSession } from "../../../src/runtime/login/login.js";
import { waitQrLoggedIn } from "../../../src/runtime/login/qr-flow.js";
import type { KernelLoginListener } from "../../../src/types/index.js";

function fixture(timeoutMs = 100) {
    let listener: KernelLoginListener = {};
    const native = {
        addKernelLoginListener(value: KernelLoginListener) {
            listener = value;
            return 1;
        },
        removeKernelLoginListener: vi.fn(),
        connect: vi.fn(),
        getLoginList: vi.fn(),
        quickLoginWithUin: vi.fn(),
        getQRCodePicture: vi.fn(() => true),
    };
    const session = new QrLoginSession(native, { timeoutMs });
    return { native, session, callbacks: () => listener };
}

describe("QR attempts", () => {
    it("coalesces expiry and manual refresh while waiting for a picture", () => {
        const { native, session, callbacks } = fixture();
        const qr = vi.fn();
        session.onQrCode(qr);
        try {
            session.start();
            expect(session.refresh()).toBe(true);
            callbacks().onQRCodeSessionFailed?.(1, 3, "");
            expect(native.getQRCodePicture).toHaveBeenCalledTimes(1);
            callbacks().onQRCodeGetPicture?.({ pngBase64QrcodeData: "YQ==", qrcodeUrl: "fixture" });
            expect(qr).toHaveBeenCalledExactlyOnceWith({ pngBase64: "YQ==", qrcodeUrl: "fixture" });
            expect(session.refresh()).toBe(true);
            callbacks().onQRCodeSessionFailed?.(1, 3, "");
            expect(native.getQRCodePicture).toHaveBeenCalledTimes(2);
            expect(native.getLoginList).not.toHaveBeenCalled();
            expect(native.quickLoginWithUin).not.toHaveBeenCalled();
        } finally {
            session.stop();
        }
    });

    it("rejects on cancellation and stops publishing native callbacks", async () => {
        const { native, session, callbacks } = fixture();
        const controller = new AbortController();
        const login = waitQrLoggedIn(session, controller.signal);
        const cancelled = new Error("cancelled");
        controller.abort(cancelled);
        await expect(login).rejects.toBe(cancelled);
        session.stop();
        callbacks().onQRCodeLoginSucceed?.({ uin: "10000", uid: "fixture" });
        callbacks().onQRCodeSessionFailed?.(1, 3, "");
        expect(session.selfInfo).toBeNull();
        expect(session.refresh()).toBe(false);
        expect(native.removeKernelLoginListener).toHaveBeenCalledExactlyOnceWith(1);
        expect(native.getQRCodePicture).toHaveBeenCalledTimes(1);
    });

    it("bounds the whole login attempt across refreshes", async () => {
        vi.useFakeTimers();
        const { native, session, callbacks } = fixture();
        try {
            const attempt = waitQrLoggedIn(session, new AbortController().signal);
            const timedOut = expect(attempt).rejects.toMatchObject({ reason: "LOGIN_TIMEOUT" });
            await vi.advanceTimersByTimeAsync(80);
            callbacks().onQRCodeGetPicture?.({ pngBase64QrcodeData: "YQ==", qrcodeUrl: "fixture" });
            expect(session.refresh()).toBe(true);
            await vi.advanceTimersByTimeAsync(20);
            await timedOut;
            callbacks().onQRCodeLoginSucceed?.({ uin: "10000", uid: "fixture" });
            expect(session.selfInfo).toBeNull();
            expect(session.refresh()).toBe(false);
            expect(native.getQRCodePicture).toHaveBeenCalledTimes(2);
        } finally {
            session.stop();
            vi.useRealTimers();
        }
    });
});
