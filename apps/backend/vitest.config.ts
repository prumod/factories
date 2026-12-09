import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * @ag-ui/claude-agent-sdk's ESM build. Node loads its CommonJS `main`, whose require() a vi.mock
 * cannot reach; transformed from ESM, its imports of the Agent SDK take a test's mock
 * (test/chat-agent.test.ts fakes the SDK's query, so no Claude Code runs).
 */
const claudeAdapterEsm = createRequire(import.meta.url)
  .resolve("@ag-ui/claude-agent-sdk")
  .replace(/index\.js$/, "index.mjs");

const src = (file: string) => fileURLToPath(new URL(`./src/${file}`, import.meta.url));

export default defineConfig({
  esbuild: { jsx: "automatic", jsxImportSource: "#jsx" },
  resolve: {
    alias: [
      { find: "#jsx/jsx-runtime", replacement: src("jsx-runtime.ts") },
      { find: "#jsx/jsx-dev-runtime", replacement: src("jsx-dev-runtime.ts") },
      { find: /^@ag-ui\/claude-agent-sdk$/, replacement: claudeAdapterEsm },
    ],
  },
  test: {
    include: ["test/**/*.test.{ts,tsx}"],
    // CI runs on runners that share one host with each other and with the factory (docs/running.md, "CI runner
    // host"). There, a test that takes 0.5 s alone has taken over 5 s (#238), so the limit catches hangs only.
    ...(process.env.CI && { testTimeout: 30_000 }),
    globalSetup: ["test/require-db-in-ci.ts"],
    setupFiles: ["test/clear-git-env.ts", "test/remove-tmp-dirs.ts"],
    // Under Bun, vitest loses zod's `z` binding when it externalizes zod (vitest 4.1.11, Bun 1.4.5): inline it.
    server: { deps: { inline: [/@ag-ui\/claude-agent-sdk/, /zod/] } },
  },
});
