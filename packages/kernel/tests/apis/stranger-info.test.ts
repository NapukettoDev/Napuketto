import { describe, expect, it } from "vitest";
import { flattenStrangerInfo, normalizeQqLevel } from "../../src/apis/social/stranger-info.js";
import type { UserDetailInfoByUin } from "../../src/types/index.js";

describe("normalizeQqLevel", () => {
    it("换算 QQNT 企鹅/皇冠/太阳/月亮/星星对象", () => {
        expect(
            normalizeQqLevel({ penguinNum: 0, crownNum: 0, sunNum: 0, moonNum: 2, starNum: 3 }),
        ).toBe(11);
        expect(
            normalizeQqLevel({ penguinNum: 0, crownNum: 0, sunNum: 3, moonNum: 1, starNum: 1 }),
        ).toBe(53);
        expect(
            normalizeQqLevel({ penguinNum: 1, crownNum: 2, sunNum: 1, moonNum: 1, starNum: 1 }),
        ).toBe(405);
    });

    it("兼容整数并兜底缺失/负数/NaN", () => {
        expect(normalizeQqLevel(42)).toBe(42);
        expect(normalizeQqLevel(undefined)).toBe(0);
        expect(normalizeQqLevel(-5)).toBe(0);
        expect(normalizeQqLevel(Number.NaN)).toBe(0);
        expect(
            normalizeQqLevel({
                penguinNum: -1,
                crownNum: Number.NaN,
                sunNum: 0,
                moonNum: 1,
                starNum: 2,
            }),
        ).toBe(6);
    });
});

describe("flattenStrangerInfo", () => {
    it("info.commonExt 缺少 qqLevel 时回退 byUin.commonExt.qqLevel", () => {
        const byUin: UserDetailInfoByUin = {
            detail: {
                commonExt: {
                    qqLevel: { penguinNum: 0, crownNum: 0, sunNum: 3, moonNum: 1, starNum: 1 },
                    regTime: 100,
                },
            },
        };
        const info: UserDetailInfoByUin = {
            detail: {
                commonExt: {
                    regTime: 200,
                },
            },
        };
        const result = flattenStrangerInfo("10001", "u_test", byUin, info);
        expect(result.qq_level).toBe(53);
        expect(result.reg_time).toBe(200);
    });

    it("info 与 byUin 均有 qqLevel 时优先取 info", () => {
        const byUin: UserDetailInfoByUin = {
            detail: {
                commonExt: {
                    qqLevel: { penguinNum: 0, crownNum: 0, sunNum: 3, moonNum: 1, starNum: 1 },
                },
            },
        };
        const info: UserDetailInfoByUin = {
            detail: {
                commonExt: {
                    qqLevel: { penguinNum: 0, crownNum: 1, sunNum: 0, moonNum: 0, starNum: 2 },
                },
            },
        };
        const result = flattenStrangerInfo("10001", "u_test", byUin, info);
        expect(result.qq_level).toBe(66);
    });

    it("两侧分别为数字与图标对象时按 info 优先归一化", () => {
        const byUinObj: UserDetailInfoByUin = {
            detail: {
                commonExt: {
                    qqLevel: { penguinNum: 0, crownNum: 0, sunNum: 3, moonNum: 1, starNum: 1 },
                },
            },
        };
        const infoNum: UserDetailInfoByUin = {
            detail: {
                commonExt: {
                    qqLevel: 88,
                },
            },
        };
        expect(flattenStrangerInfo("10001", "u_test", byUinObj, infoNum).qq_level).toBe(88);

        const byUinNum: UserDetailInfoByUin = {
            detail: {
                commonExt: {
                    qqLevel: 42,
                },
            },
        };
        const infoObj: UserDetailInfoByUin = {
            detail: {
                commonExt: {
                    qqLevel: { penguinNum: 0, crownNum: 0, sunNum: 1, moonNum: 2, starNum: 3 },
                },
            },
        };
        expect(flattenStrangerInfo("10001", "u_test", byUinNum, infoObj).qq_level).toBe(27);
    });
});
