import { cpSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

const rootDir = dirname(fileURLToPath(import.meta.url));

// pdf.js 运行时按 URL 拉取 CMap（CJK 字体映射）与标准字体数据：
// 构建时从 node_modules 复制到 dist/pdfjs/，dev 时由中间件直供，
// 不打进 JS chunk，打开 PDF 时才按需请求单个文件。
function pdfjsAssets(): Plugin {
  const srcBase = join(rootDir, "node_modules/pdfjs-dist");
  const dirs = ["cmaps", "standard_fonts"];
  return {
    name: "stxt-pdfjs-assets",
    configureServer(server) {
      server.middlewares.use("/pdfjs", (req, res, next) => {
        const rel = decodeURIComponent((req.url ?? "").split("?")[0]).replace(/^\/+/, "");
        const file = join(srcBase, rel);
        if (!rel.includes("..") && existsSync(file)) {
          res.setHeader("Content-Type", "application/octet-stream");
          import("node:fs").then(({ createReadStream }) =>
            createReadStream(file).pipe(res)
          );
          return;
        }
        next();
      });
    },
    closeBundle() {
      const outBase = join(rootDir, "dist/pdfjs");
      for (const dir of dirs) {
        const src = join(srcBase, dir);
        if (existsSync(src)) cpSync(src, join(outBase, dir), { recursive: true });
      }
    },
  };
}

export default defineConfig({
  clearScreen: false,
  plugins: [pdfjsAssets()],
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
