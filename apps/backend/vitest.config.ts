import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (file: string) => fileURLToPath(new URL(`./src/${file}`, import.meta.url));

export default defineConfig({
  esbuild: { jsx: "automatic", jsxImportSource: "#jsx" },
  resolve: {
    alias: [
      { find: "#jsx/jsx-runtime", replacement: src("jsx-runtime.ts") },
      { find: "#jsx/jsx-dev-runtime", replacement: src("jsx-dev-runtime.ts") },
    ],
  },
  test: {
    include: ["test/**/*.test.{ts,tsx}"],
    // CI runs on runners that share one host with each other and with the factory (docs/running.md, "CI runner
    // host"). There, a test that takes 0.5 s alone has taken over 5 s (#238), so the limit catches hangs only.
    ...(process.env.CI && { testTimeout: 30_000 }),
    globalSetup: ["test/require-db-in-ci.ts"],
    setupFiles: ["test/clear-git-env.ts", "test/remove-tmp-dirs.ts"],
  },
});
