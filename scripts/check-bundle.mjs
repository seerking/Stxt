#!/usr/bin/env node
// 首屏 bundle 预算检查：统计 dist/index.html 直接引用的 JS/CSS
// （含 modulepreload）+ index.html 本身的 gzip 总量，超预算退出码 1。
//
// 预算依据（2026-12 懒加载改造后实测）：
//   index.html gzip 约 12.8 kB，CSS 约 9.2 kB，入口 JS 约 131.5 kB，
//   首屏合计约 153 kB。预算留约 15% 余量取 176 kB；
//   单个 JS chunk gzip 实测最大约 131.5 kB（入口，含 CodeMirror 核心），
//   预算取 151 kB（约 +15%）。功能 chunk（SFTP/Markdown/语言包）
//   不应出现在首屏引用里，出现即失败，防止懒加载回退。
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const FIRST_SCREEN_GZIP_BUDGET = 176 * 1024;
const SINGLE_CHUNK_GZIP_BUDGET = 151 * 1024;

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = process.argv[2] ? join(process.cwd(), process.argv[2]) : join(root, "stxt-v2/dist");
const indexHtml = join(distDir, "index.html");

if (!existsSync(indexHtml)) {
  console.error(`未找到 ${indexHtml}，请先运行 npm run build。`);
  process.exit(1);
}

const gzipSize = (file) => gzipSync(readFileSync(file), { level: 9 }).length;
const kb = (bytes) => `${(bytes / 1024).toFixed(1)} kB`;

const html = readFileSync(indexHtml, "utf8");
const refs = [...html.matchAll(/(?:src|href)="(\/?assets\/[^"]+\.(?:js|css))"/g)].map((m) =>
  m[1].replace(/^\//, "")
);
const uniqueRefs = [...new Set(refs)];

let firstScreenGzip = gzipSize(indexHtml);
console.log(`index.html: gzip ${kb(firstScreenGzip)}`);
for (const ref of uniqueRefs) {
  const file = join(distDir, ref);
  const size = gzipSize(file);
  firstScreenGzip += size;
  console.log(`${ref}: gzip ${kb(size)}`);
}
console.log(`首屏 gzip 合计：${kb(firstScreenGzip)}（预算 ${kb(FIRST_SCREEN_GZIP_BUDGET)}）`);

let failed = false;
if (firstScreenGzip > FIRST_SCREEN_GZIP_BUDGET) {
  console.error("首屏 gzip 超过预算，请检查是否有功能模块回到了首屏 chunk。");
  failed = true;
}
for (const ref of uniqueRefs) {
  if (/markdown|sftp|pdf/i.test(ref)) {
    console.error(`功能 chunk ${ref} 被首屏引用，懒加载已回退。`);
    failed = true;
  }
}

const assetsDir = join(distDir, "assets");
for (const name of readdirSync(assetsDir)) {
  if (!name.endsWith(".js")) continue;
  const file = join(assetsDir, name);
  if (!statSync(file).isFile()) continue;
  const size = gzipSize(file);
  // pdf.js worker 是独立同源静态资源（打开 PDF 才加载），不计单 chunk 预算；
  // 首屏预算与「pdf chunk 不得被首屏引用」检查仍然生效。
  if (/worker/i.test(name)) {
    console.log(`(worker 资源 ${name}: gzip ${kb(size)}，不计单 chunk 预算)`);
    continue;
  }
  if (size > SINGLE_CHUNK_GZIP_BUDGET) {
    console.error(`chunk ${name} gzip ${kb(size)} 超过单 chunk 预算 ${kb(SINGLE_CHUNK_GZIP_BUDGET)}。`);
    failed = true;
  }
}

if (failed) process.exit(1);
console.log("bundle 预算检查通过。");
