import { defineConfig } from "vitest/config";

// One test run for the whole monorepo so CI produces a single report + coverage.
export default defineConfig({
  test: {
    include: [
      "packages/*/test/**/*.test.ts",
      "services/*/test/**/*.test.ts",
      "tests/**/*.test.ts",
      "frontend/src/**/*.test.ts",
    ],
    environment: "node",
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**", "services/*/src/**"],
      exclude: ["**/functions/**", "**/index.ts", "**/cosmos*.ts"],
      reporter: ["text", "html", "cobertura"],
      reportsDirectory: "reports/coverage",
    },
  },
});
