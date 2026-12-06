import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/@codemirror/") || id.includes("node_modules/@lezer/")) {
            return "codemirror";
          }
          if (id.includes("node_modules/marked") || id.includes("node_modules/dompurify")) {
            return "markdown";
          }
        },
      },
    },
  },
});
