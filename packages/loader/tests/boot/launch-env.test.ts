import { expect, it } from "vitest";
import { ENV } from "../../src/boot/env-keys.js";
import { buildLaunchEnv, type LaunchEnvInput } from "../../src/boot/launch-env.js";

const launch: LaunchEnvInput = {
    qq: {
        qqPath: "C:\\QQ.exe",
        version: "9.9.0-1",
        wrapperPath: "C:\\resources\\wrapper.node",
    },
    cfgDir: "C:\\accounts\\fixture",
    kernelEntry: "kernel.mjs",
    extraEnv: {
        [ENV.MEDIA_PATCH_DISABLE.toLowerCase()]: "0",
        [ENV.MEDIA_PATCH_SKIPPED.toLowerCase()]: "1",
        [ENV.MEDIA_PATCH_STATUS.toLowerCase()]: "unrelated.json",
    },
};

it.each([false, true])("Windows IPC=%s 默认写入旧 stub 的禁用契约", (ipc) => {
    const env = buildLaunchEnv({ ...launch, ipc }, "win32", {
        [ENV.MEDIA_PATCH_DISABLE]: "0",
        [ENV.MEDIA_PATCH_SKIPPED]: "1",
    });
    expect(env[ENV.MEDIA_PATCH_DISABLE]).toBe("1");
    expect(env[ENV.MEDIA_PATCH_DISABLE.toLowerCase()]).toBeUndefined();
    expect(env[ENV.MEDIA_PATCH_SKIPPED]).toBeUndefined();
    expect(env[ENV.MEDIA_PATCH_SKIPPED.toLowerCase()]).toBeUndefined();
    expect(env[ENV.MEDIA_PATCH_STATUS]).toBe("C:\\accounts\\fixture\\media-patch-status.json");
    expect(env[ENV.MEDIA_PATCH_STATUS.toLowerCase()]).toBeUndefined();
});

it.each([false, true])("Windows 显式 nativeMediaPatch=%s 优先于继承环境", (nativeMediaPatch) => {
    const env = buildLaunchEnv({ ...launch, nativeMediaPatch }, "win32", {
        [ENV.MEDIA_PATCH_DISABLE.toLowerCase()]: "1",
    });
    expect(env[ENV.MEDIA_PATCH_DISABLE]).toBe(nativeMediaPatch ? undefined : "1");
    expect(env[ENV.MEDIA_PATCH_DISABLE.toLowerCase()]).toBeUndefined();
});

it("Linux 启动不注入 Windows 状态契约", () => {
    const env = buildLaunchEnv(
        {
            ...launch,
            nativeMediaPatch: true,
            extraEnv: { [ENV.MEDIA_PATCH_DISABLE]: "0", [ENV.MEDIA_PATCH_STATUS]: "stale.json" },
        },
        "linux",
        {},
    );
    expect(env[ENV.MEDIA_PATCH_DISABLE]).toBeUndefined();
    expect(env[ENV.MEDIA_PATCH_STATUS]).toBeUndefined();
});
