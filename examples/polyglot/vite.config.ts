import { polyroute } from "@farming-labs/polyroute";
import { defineConfig } from "vite";

export default defineConfig(({ mode }) => ({
  // `app/api/relay/route.rs` calls this server's own routes.
  plugins: [
    polyroute({
      outbound: { allow: ["127.0.0.1", "localhost"] },
      experimental: {
        runtime: mode === "wasmtime" ? "wasmtime" : "jco",
        // `--mode workers` runs every Rust, Go, and Python route on worker
        // threads. TypeScript routes stay on the main thread.
        workers: mode === "workers",
      },
    }),
  ],
  build: {
    ssr: "src/server.ts",
    outDir: "dist",
    target: "node22",
  },
}));
