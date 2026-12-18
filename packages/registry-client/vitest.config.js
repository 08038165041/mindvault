import { defineConfig } from "vitest/config";
export default defineConfig({
    test: {
        include: ["src/**/*.test.ts"],
        coverage: {
            provider: "v8",
            reporter: ["text", "json-summary"],
            reportsDirectory: "./coverage",
            include: ["src/**/*.ts"],
            exclude: ["src/**/*.test.ts", "src/generated/**"],
            thresholds: {
                lines: 65,
                statements: 65,
                functions: 60,
                branches: 55,
            },
        },
    },
});
//# sourceMappingURL=vitest.config.js.map