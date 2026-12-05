import { expect, it } from "vitest";
import { NTEventChannel } from "../../../src/infra/event-channel.js";
import { BuddyCache } from "../../../src/runtime/cache/buddy-cache.js";
import type { BuddyListener } from "../../../src/types/index.js";

it("双向解析有效 QQ 号并随快照替换和退订清理", () => {
    const channel = new NTEventChannel<BuddyListener, "Buddy">("Buddy");
    using cache = new BuddyCache({ channel });
    cache.register();

    channel.emit("Buddy/onBuddyListChange", [
        {
            buddyList: [
                { uid: "u_top", uin: "10001", coreInfo: { uid: "u_top", uin: "10002" } },
                { uid: "u_core", coreInfo: { uid: "u_core", uin: "10003" } },
                { uid: "u_zero", uin: "0", coreInfo: { uid: "u_zero", uin: "10004" } },
                { uid: "u_invalid", uin: "not-a-number" },
                { uid: "u_empty", uin: "" },
            ],
        },
    ]);

    expect(cache.getUinByUid("u_top")).toBe("10001");
    expect(cache.getUidByUin("10001")).toBe("u_top");
    expect(cache.getUidByUin("10002")).toBeUndefined();
    expect(cache.getUinByUid("u_core")).toBe("10003");
    expect(cache.getUidByUin("10003")).toBe("u_core");
    expect(cache.getUinByUid("u_zero")).toBe("10004");
    expect(cache.getUidByUin("10004")).toBe("u_zero");
    expect(cache.getUidByUin("0")).toBeUndefined();
    expect(cache.getUinByUid("u_invalid")).toBeUndefined();
    expect(cache.getUinByUid("u_empty")).toBeUndefined();

    channel.emit("Buddy/onBuddyListChange", [{ buddyList: [{ uid: "u_top", uin: "10005" }] }]);
    expect(cache.getUidByUin("10001")).toBeUndefined();
    expect(cache.getUidByUin("10003")).toBeUndefined();
    expect(cache.getUinByUid("u_core")).toBeUndefined();
    expect(cache.getUidByUin("10005")).toBe("u_top");
    expect(cache.getUinByUid("u_top")).toBe("10005");

    cache.unregister();
    expect(cache.getUinByUid("u_top")).toBeUndefined();
    expect(cache.getUidByUin("10005")).toBeUndefined();
});
