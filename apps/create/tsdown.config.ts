import { defineConfig } from "tsdown";

export default defineConfig({
    entry: { index: "src/index.ts" },
    noExternal: ["@napuketto/cli/config-template"],
});
