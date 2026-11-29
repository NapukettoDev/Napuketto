import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";

// 读源码片段，避免用尚未重建的 dist 覆盖 Docker 示例。
const tomlHook = registerHooks({
    resolve(specifier, context, nextResolve) {
        if (!specifier.endsWith(".toml?raw")) {
            return nextResolve(specifier, context);
        }
        const text = readFileSync(new URL(specifier, context.parentURL), "utf8");
        const source = `export default ${JSON.stringify(text)};`;
        return nextResolve(`data:text/javascript,${encodeURIComponent(source)}`, context);
    },
});

try {
    const { renderConfig } = await import("../apps/cli/src/config/template.ts");
    await writeFile(
        new URL("../docker/napuketto.toml.example", import.meta.url),
        renderConfig({ preset: "docker" }),
        "utf8",
    );
} finally {
    tomlHook.deregister();
}
