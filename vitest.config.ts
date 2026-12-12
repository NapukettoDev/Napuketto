import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        ...(process.platform === "win32" ? { maxWorkers: 3 } : {}),
        projects: [
            {
                test: {
                    name: "unit",
                    environment: "node",
                    include: [
                        "packages/*/tests/**/*.test.ts",
                        "apps/*/tests/**/*.test.ts",
                        "tooling/**/*.test.ts",
                    ],
                },
            },
            {
                test: {
                    name: "integration",
                    environment: "node",
                    include: ["tests/**/*.test.ts"],
                },
            },
        ],
        coverage: {
            provider: "v8",
            // lcov（lcov.info）供 CI 上传 Codecov；json 供 fallow health 消费
            reporter: ["json", "lcov", "text-summary"],
            // 覆盖率只统计生产代码。测试夹具、依赖和打包产物不参与统计。
            exclude: [
                "coverage/**",
                "**/node_modules/**",
                "**/dist/**",
                "packages/*/test?(s)/**",
                "apps/*/tests/**",
                "tests/**",
                "**/__tests__/**",
                "**/*.test.ts",
                "**/*.test-d.ts",
                "**/*.d.ts",
                // 纯门面 / 纯类型 / 反射探针 / CLI 顶层入口没有可回归的业务逻辑：
                // 删掉凑数单测后不应再拉低分母（也不触发 Fallow CRAP 告警）。
                // 门面重导出由 tsc 与 tooling/package-exports.test.ts 守卫。
                "**/index.ts",
                "**/types.ts",
                "**/types/**",
                "packages/kernel/src/native/probe/**",
                "packages/kernel/src/native/wrapper/wrapper-adapters.ts",
                "apps/cli/src/cli/program.ts",
                "apps/cli/src/cli/version.ts",
            ],
        },
    },
});
