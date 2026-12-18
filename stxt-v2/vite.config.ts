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
  // 不再用 manualChunks 把全部 @codemirror / marked / dompurify 并入固定 chunk：
  // 那会让动态 import() 的语言包与 Markdown 预览仍被首屏 modulepreload。
  // 交给 Rollup 按动态导入边界自动分包，首屏只加载编辑器核心。
});
