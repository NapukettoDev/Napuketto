import { setImmediate } from "node:timers/promises";
import { GroupApi, GroupListUpdateType } from "@napuketto/kernel";
import { expect, test, vi } from "vitest";
import { createIntegrationHarness } from "./harness/runtime-harness.js";

const group = { groupCode: "20010", groupName: "快照群", memberCount: 12, maxMember: 200 };

test("cold group and list queries wait past the native receipt and partial updates", async () => {
    await using harness = await createIntegrationHarness({ coldCache: true });
    const { groupCache, groupChannel } = harness.runtime;
    const requests: boolean[] = [];
    harness.driver.intercept("group.getGroupList", async (force) => {
        requests.push(force);
        return { result: 0, errMsg: "" };
    });
    const single = groupCache.getGroup(group.groupCode);
    await setImmediate();
    groupChannel.emit("Group/onGroupListUpdate", GroupListUpdateType.PARTIAL, [
        { ...group, groupCode: "22222" },
    ]);
    const list = groupCache.listGroupsRefreshed(true);
    const second = groupCache.getGroup(group.groupCode);
    await setImmediate();
    groupChannel.emit("Group/onGroupListUpdate", GroupListUpdateType.ALL, [group]);
    await expect(Promise.all([single, list, second])).resolves.toEqual([group, [group], group]);
    expect(requests).toEqual([true]);

    const empty = groupCache.listGroupsRefreshed(true);
    await setImmediate();
    groupChannel.emit("Group/onGroupListInited", true);
    await expect(empty).resolves.toEqual([]);
    await expect(groupCache.getGroup(group.groupCode)).resolves.toBeUndefined();
    expect(requests).toEqual([true, true]);
});

test("standalone GroupApi shares a temporary bridge and releases it even on timeout", async () => {
    await using harness = await createIntegrationHarness();
    const { driver } = harness;
    const baseline = driver.activeListenerCount();
    const api = new GroupApi(driver.session);
    driver.groups.set(group.groupCode, group);
    const first = api.getGroupListSnapshot();
    const second = api.getGroupListSnapshot();
    expect(driver.activeListenerCount()).toBe(baseline + 1);
    await expect(Promise.all([first, second])).resolves.toEqual([[group], [group]]);
    expect(driver.activeListenerCount()).toBe(baseline);
    expect(driver.calls.filter(({ method }) => method === "group.getGroupList")).toHaveLength(1);
    await expect(api.getGroupList(true)).resolves.toEqual([]);

    const remove = driver.intercept(
        "group.getGroupList",
        () => Promise.withResolvers<never>().promise,
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
        const timedOut = expect(api.getGroupListSnapshot()).rejects.toMatchObject({
            code: "TIMEOUT",
        });
        await vi.advanceTimersByTimeAsync(5000);
        await timedOut;
        expect(driver.activeListenerCount()).toBe(baseline);
    } finally {
        vi.useRealTimers();
        remove();
    }
    driver.groups.clear();
    await expect(api.getGroupListSnapshot()).resolves.toEqual([]);
    expect(driver.activeListenerCount()).toBe(baseline);
});

test("HTTP list actions without injected cache consume real snapshots including empty lists", async () => {
    await using harness = await createIntegrationHarness({ injectGroupCache: false });
    const [ob11, satori, milky] = await Promise.all([
        harness.startOneBot11(),
        harness.startSatori(),
        harness.startMilky(),
    ]);
    const init: RequestInit = {
        method: "POST",
        headers: { "content-type": "application/json", connection: "close" },
        body: "{}",
    };
    async function query() {
        const responses = await Promise.all([
            ob11.request("/get_group_list", init),
            satori.request("/v1/guild.list", init),
            milky.request("/api/get_group_list", init),
        ]);
        expect(responses.map(({ status }) => status)).toEqual([200, 200, 200]);
        return Promise.all(responses.map((response) => response.json()));
    }
    harness.driver.groups.set(group.groupCode, group);
    const entry = { group_id: Number(group.groupCode), group_name: group.groupName };
    expect(await query()).toMatchObject([
        { status: "ok", data: [entry] },
        { data: [{ id: group.groupCode, name: group.groupName }] },
        { status: "ok", data: { groups: [entry] } },
    ]);
    harness.driver.groups.clear();
    expect(await query()).toMatchObject([
        { status: "ok", data: [] },
        { data: [] },
        { status: "ok", data: { groups: [] } },
    ]);
});
