import { defineConfig } from "tsdown";

const common = defineConfig({
    loader: { ".toml": "text" },
    plugins: [
        {
            name: "toml-raw",
            resolveId(source, importer) {
                if (source.endsWith(".toml?raw")) {
                    return this.resolve(source.slice(0, -"?raw".length), importer);
                }
                return null;
            },
        },
    ],
    dts: true,
});

// 独立构建，防止两个入口把模板提取成共享 chunk。
export default defineConfig([
    { ...common, entry: { index: "src/index.ts" } },
    { ...common, entry: { "config-template": "src/config/template.ts" } },
]);
