import { defineConfig } from "vite";

// Port 5173 is pinned because the desk's CONSOLE_ORIGINS allowlists http://localhost:5173.
export default defineConfig({
  server: { port: 5173, strictPort: true },
  preview: { port: 5173, strictPort: true },
  build: { target: "es2022", sourcemap: false },
});
