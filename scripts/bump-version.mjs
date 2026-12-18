#!/usr/bin/env node
// 版本号单一入口：同步 package.json / Cargo.toml / tauri.conf.json / README.md 四处。
// 用法：
//   node scripts/bump-version.mjs 2.0.21   # 四处一起改到指定版本
//   node scripts/bump-version.mjs --check  # 只校验四处一致，不一致退出码 1
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const FILES = {
  packageJson: join(root, "stxt-v2/package.json"),
  cargoToml: join(root, "stxt-v2/src-tauri/Cargo.toml"),
  tauriConf: join(root, "stxt-v2/src-tauri/tauri.conf.json"),
  readme: join(root, "README.md"),
};

function readVersions() {
  const pkg = JSON.parse(readFileSync(FILES.packageJson, "utf8"));
  const tauri = JSON.parse(readFileSync(FILES.tauriConf, "utf8"));
  const cargo = readFileSync(FILES.cargoToml, "utf8");
  const cargoMatch = cargo.match(/^version\s*=\s*"([^"]+)"/m);
  const readme = readFileSync(FILES.readme, "utf8");
  const readmeMatch = readme.match(/当前版本：\*\*v([0-9]+\.[0-9]+\.[0-9]+)\*\*/);
  const zipMatch = readme.match(/Stxt-win64-v([0-9]+\.[0-9]+\.[0-9]+)\.zip/);
  return {
    "stxt-v2/package.json": pkg.version,
    "stxt-v2/src-tauri/Cargo.toml": cargoMatch?.[1],
    "stxt-v2/src-tauri/tauri.conf.json": tauri.version,
    "README.md（当前版本）": readmeMatch?.[1],
    "README.md（zip 示例）": zipMatch?.[1],
  };
}

function check() {
  const versions = readVersions();
  const entries = Object.entries(versions);
  for (const [file, version] of entries) {
    console.log(`${file}: ${version ?? "（未找到版本号）"}`);
  }
  const unique = new Set(entries.map(([, v]) => v));
  if (unique.size !== 1 || unique.has(undefined)) {
    console.error("版本号不一致，请运行 node scripts/bump-version.mjs <版本> 同步。");
    process.exit(1);
  }
  console.log(`版本号一致：${[...unique][0]}`);
}

function bump(next) {
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(next)) {
    console.error(`版本号格式应为 x.y.z，收到：${next}`);
    process.exit(1);
  }
  const replaceIn = (file, pattern, replacement) => {
    const before = readFileSync(file, "utf8");
    const after = before.replace(pattern, replacement);
    if (after === before && !before.includes(next)) {
      console.error(`未能在 ${file} 中定位版本号，未做修改。`);
      process.exit(1);
    }
    writeFileSync(file, after);
  };
  replaceIn(FILES.packageJson, /"version":\s*"[^"]+"/, `"version": "${next}"`);
  replaceIn(FILES.tauriConf, /"version":\s*"[^"]+"/, `"version": "${next}"`);
  replaceIn(FILES.cargoToml, /^version\s*=\s*"[^"]+"/m, `version = "${next}"`);
  replaceIn(
    FILES.readme,
    /当前版本：\*\*v[0-9]+\.[0-9]+\.[0-9]+\*\*/,
    `当前版本：**v${next}**`
  );
  replaceIn(
    FILES.readme,
    /Stxt-win64-v[0-9]+\.[0-9]+\.[0-9]+\.zip/g,
    `Stxt-win64-v${next}.zip`
  );
  console.log(`已同步版本号到 ${next}：`);
  check();
}

const arg = process.argv[2];
if (arg === "--check") {
  check();
} else if (arg) {
  bump(arg);
} else {
  console.error("用法：node scripts/bump-version.mjs <x.y.z> | --check");
  process.exit(1);
}
