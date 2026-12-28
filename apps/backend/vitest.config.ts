import { availableParallelism } from "node:os";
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
    maxWorkers: Math.min(6, availableParallelism()),
    include: ["test/**/*.test.{ts,tsx}"],
    ...(process.env.CI && { testTimeout: 30_000 }),
    globalSetup: ["test/require-db-in-ci.ts"],
    setupFiles: ["test/clear-git-env.ts", "test/remove-tmp-dirs.ts"],
  },
});
