import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Built into the Python package (served by FastAPI at /app/). `npm run dev` proxies the API to a local backend.
export default defineConfig({
  base: "/app/",
  plugins: [react()],
  build: { outDir: "../ictscan/web/terminal", emptyOutDir: true, chunkSizeWarningLimit: 900 },
  server: { port: 5173, proxy: { "/api": "http://127.0.0.1:8790", "/static": "http://127.0.0.1:8790" } },
});
