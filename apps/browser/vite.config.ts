import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// SPA mode: the build prerenders one HTML shell (dist/client/_shell.html) next to the static assets.
// apps/backend serves dist/client/ and answers every other dashboard path with the shell.
export default defineConfig({
  plugins: [tailwindcss(), tanstackStart({ spa: { enabled: true } }), react()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: {
    // `bun run dev` against a backend on :8080 (the factory's port).
    proxy: { "/api": "http://127.0.0.1:8080", "/auth": "http://127.0.0.1:8080" },
  },
  // The build prerenders the shell through `vite preview` and fetches it at 127.0.0.1. Bind there:
  // in a docker build, `localhost` may resolve to ::1 only, and the fetch is refused.
  preview: { host: "127.0.0.1" },
});
