import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "targets/*/test/**/*.test.ts"],
    globalSetup: ["packages/cli/test/build.ts"],
    testTimeout: 20_000,
    // Starting a browser takes long on a busy machine.
    hookTimeout: 60_000,
  },
});
