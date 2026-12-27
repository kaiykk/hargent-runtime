import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: process.env.HARGENT_OFFLINE_ONLY === "1"
      ? [...configDefaults.exclude, "test/cli-{dogfood-hargent,e2e,rework-regression}.test.ts"]
      : configDefaults.exclude,
    environment: "node",
    testTimeout: 120000,
    hookTimeout: 120000,
  },
});
