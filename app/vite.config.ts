import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// https://vite.dev/config/
export default defineConfig({
  plugins: [react({ compiler: true }), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },
  server: {
    proxy: {
      "/api": {
        target: "http://localhost:8000",
        changeOrigin: true,
      },
    },
  },
  build: {
    // Monaco is ~2.85 MB minified and cannot be split below that, but it now sits in an
    // on-demand chunk behind the preview dialog, leaving the entry around 295 kB. The
    // limit clears that floor so the warning stops firing for a deliberate chunk.
    chunkSizeWarningLimit: 3000,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("monaco-editor/esm/vs/languages/features/json/json.worker")) return "jsonWorker";
          if (id.includes("monaco-editor/esm/vs/editor/editor.worker")) return "editorWorker";
          if (id.includes("node_modules/react") || id.includes("node_modules/react-dom")) return "vendor";
        },
      },
    },
  },
});
