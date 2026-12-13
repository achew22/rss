import path from "node:path";
import { defineWorkersConfig, readD1Migrations } from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig(async () => ({
  test: {
    include: ["backend/test/**/*.test.js"],
    setupFiles: ["./backend/test/setup.js"],
    poolOptions: {
      workers: {
        wrangler: { configPath: "./backend/wrangler.toml" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: await readD1Migrations(path.resolve("backend/migrations")),
          },
        },
      },
    },
  },
}));
