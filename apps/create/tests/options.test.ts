import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/options.js";

describe("脚手架参数解析", () => {
    it("解析短选项、位置参数与长选项，协议去重并保留顺序", () => {
        expect(
            parseArgs([
                "bot",
                "-f",
                "-y",
                "--no-install",
                "--preset=custom",
                "--qq",
                "10001",
                "--protocol",
                "Milky, satori,milky,onebot11,KuroBridge",
                "--host",
                "0.0.0.0",
            ]),
        ).toEqual({
            name: "bot",
            forced: true,
            nonInteractive: true,
            noInstall: true,
            help: false,
            preset: "custom",
            qq: "10001",
            protocols: ["milky", "satori", "onebot11", "kurobridge"],
            host: "0.0.0.0",
        });
    });

    it("从账号参数推断 custom，同时支持 IPv6 与无交互长选项", () => {
        expect(parseArgs(["--no-interactive", "--host=::1"])).toMatchObject({
            preset: "custom",
            nonInteractive: true,
            host: "::1",
            forced: false,
        });
        expect(parseArgs(["-h"]).help).toBe(true);
        expect(parseArgs(["--preset", "docker"]).preset).toBe("docker");
    });

    it.each([
        ["未知选项", ["--unknown"]],
        ["多余目录", ["bot", "another"]],
        ["缺失值", ["--protocol"]],
        ["非法预设", ["--preset", "minimal"]],
        ["占位 QQ 号", ["--qq", "123456"]],
        ["非法 QQ 号", ["--qq", "1234"]],
        ["非法协议", ["--protocol", "milky,__proto__"]],
        ["缺失协议项", ["--protocol", "milky,"]],
        ["非法 IP", ["--host", "localhost"]],
        ["预设冲突", ["--preset", "full", "--qq", "10001"]],
    ])("拒绝%s", (_label, args) => {
        expect(() => parseArgs(args)).toThrow();
    });
});
