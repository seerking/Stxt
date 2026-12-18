# Stxt 测试分层

现有 CI 门禁（`.github/workflows/build-v2.yml`）执行 `npm test` 与
`cargo test --lib`。所有自动化测试都挂在这两个入口下，无需改 workflow
即可在 PR 上运行。

## 1. 前端单元测试（vitest，node 环境）

`stxt-v2/src/__tests__/*.test.ts`：纯逻辑与类型化 IPC 参数映射、
设置 schema、虚拟列表窗口计算、大文件分级等。

## 2. 前端整应用集成测试（vitest + jsdom）

`stxt-v2/src/__tests__/integration/appBoot.test.ts`：加载真实
`index.html` DOM，执行真实 `main.ts` 组装，mock Tauri IPC
（`@tauri-apps/api/core` 的 invoke 路由到内存文件系统），覆盖：

- 启动打开 CLI 传入的 Markdown 文件（标签 + 编辑器内容）
- Markdown 预览渲染与阅读/双栏/纯编辑切换
- 编辑产生 dirty 标记，Ctrl+S 保存参数与 dirty 清除
- 字号设置修改与 localStorage 持久化
- 大文件模式状态栏提示与预览隐藏
- SFTP 面板打开，万级本地目录虚拟滚动 DOM 行数有界

选型说明：Playwright 需下载约 150MB 浏览器包，CI 为 Windows 打包机，
安装与维护成本与收益不成比例；jsdom 为 devDependency，跑在现有
`npm test` 内。代价：真实 WebView 布局/渲染、Tauri 壳层、原生对话框
不在覆盖范围，仍需按 `docs/smoke-test.md` 做 GUI 冒烟。jsdom 缺少
布局 API，测试内对 `Range.getClientRects` 做了空实现 polyfill。

## 3. Rust 单元 + 集成测试（cargo test --lib）

各模块内 `#[cfg(test)]` 单元测试之外，
`stxt-v2/src-tauri/src/integration_tests.rs` 提供跨模块集成测试
（放在 lib 内而非 `tests/` 目录，因为 CI 只跑 `cargo test --lib`）：

- 编码语料：UTF-8 / UTF-8 BOM / UTF-16LE / UTF-16BE / GBK /
  GB18030 / Big5 / Shift_JIS 无损往返（样本代码内生成，不入库二进制）
- 编码自动检测：BOM 魔数精确识别，GBK/Big5/Shift_JIS 长文本检测
- 文件全链路：GBK + CRLF 落盘 → 读取解码 → 修改写回字节复核
- 原子写失败与临时文件无残留
- 删除保护路径
- SFTP vault 密文篡改后解锁必须失败

## 未覆盖与后续

- **SFTP 真协议集成测试**：需要本地 SSH 服务端。russh 本身可做
  server，但 SFTP 子系统 handler 需自研（文件系统映射、权限、续传
  语义），且涉及主机密钥/认证时序，易 flaky。建议后续单独阶段：
  用 russh server + russh-sftp server 端（若上游提供）或在 CI 里起
  OpenSSH 容器/服务，覆盖连接、列目录、上传下载、断点续传、
  主机密钥变更拒绝。在此之前，SFTP 逻辑靠单元测试 + GUI 冒烟。
- **真实 Tauri E2E**（WebDriver）：需 tauri-driver + Windows CI
  交互式会话，当前打包机不适合；待发布流水线稳定后再评估。
- GUI 冒烟清单见 `docs/smoke-test.md`。
