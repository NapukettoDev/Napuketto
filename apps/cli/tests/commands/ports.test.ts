import { expect } from "vitest";
import { cliTest } from "./support.js";

cliTest.for([-1, 0, 65535, 65536, 1.5])(
    "config validate 检查所有监听端口 %s",
    async (port, { cli }) => {
        const listeners = { httpServers: [{}, { port }], wsServers: [{ port }] };
        const result = await cli.run(["config", "validate"], {
            NAPUKETTO_CONFIG_JSON: JSON.stringify({
                accounts: [
                    { qq: "20001" },
                    { qq: "20002", onebot11: listeners, satori: listeners, milky: { port } },
                ],
            }),
        });
        if (port === 0 || port === 65535) {
            expect(result.code, result.stdout + result.stderr).toBe(0);
            return;
        }
        expect(result.code).toBe(78);
        expect(result.stdout + result.stderr).toContain("accounts[1].onebot11.httpServers[1].port");
        expect(result.stdout + result.stderr).toContain("accounts[1].onebot11.wsServers[0].port");
    },
);

cliTest.for(["satori", "milky"])("config validate 指向 %s 非法端口", async (key, { cli }) => {
    const port = 65536;
    const section = key === "satori" ? { wsServers: [{ port }] } : { port };
    const result = await cli.run(["config", "validate"], {
        NAPUKETTO_CONFIG_JSON: JSON.stringify({ accounts: [{ qq: "20002", [key]: section }] }),
    });
    expect(result.code).toBe(78);
    expect(result.stdout + result.stderr).toContain(
        key === "satori" ? "accounts[0].satori.wsServers[0].port" : "accounts[0].milky.port",
    );
});
