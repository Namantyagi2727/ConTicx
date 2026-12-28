import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The small set that talks to Stripe's real test mode. Never part of `npm
// test`: it needs the network and a test key. Run it with `npm run test:stripe`.
export default defineConfig({
  envDir: false,
  resolve: { alias: { "@": fileURLToPath(new URL(".", import.meta.url)) } },
  test: {
    include: ["tests/live/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 30000,
  },
});
