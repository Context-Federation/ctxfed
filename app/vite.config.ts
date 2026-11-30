import react from "@vitejs/plugin-react-swc";
import tailwind from "@tailwindcss/vite";
import { defineConfig } from "vite";

// Built into core's assets/app and served at /app by the hosted server. `npm run dev` proxies the API to a local server.
export default defineConfig({
  base: "/app/",
  plugins: [react(), tailwind()],
  build: { outDir: "../assets/app", emptyOutDir: true, assetsInlineLimit: 0, chunkSizeWarningLimit: 1200 },
  server: { proxy: { "/api": "http://127.0.0.1:8080", "/login": "http://127.0.0.1:8080", "/logout": "http://127.0.0.1:8080" } },
});
