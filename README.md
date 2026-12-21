# Stxt — 极速轻量文本、Markdown 编辑器与图片/PDF 查看器

基于 **Tauri 2（Rust）+ TypeScript + CodeMirror 6** 打造的 Windows 轻量桌面文本编辑器，兼顾秒开体验、Markdown 沉浸阅读与便捷看图。

当前版本：**v2.4.11**（Windows 10/11 x64）。欢迎通过 [Issues](https://github.com/seerking/Stxt/issues) 反馈问题或提出建议。变更记录见 [CHANGELOG](CHANGELOG.md)，安全问题见 [SECURITY](SECURITY.md)。

<!-- 截图待补充：将主界面 / Markdown 双栏 / SFTP 双栏截图放入 docs/images/ 后在此引用 -->

## 下载与安装

1. 打开 [Releases](https://github.com/seerking/Stxt/releases/latest)，下载单文件 `Stxt.exe`、便携压缩包 `Stxt-win64-vX.Y.Z.zip`，或 MSI 安装包（`.msi`）。
2. 便携单文件设计，解压（或直接运行 `Stxt.exe`）即可使用，无需安装；MSI 为可选的安装方式。

**系统要求**

- Windows 10/11 x64。
- 需要 **Microsoft Edge WebView2 Runtime**（Windows 11 默认自带；部分 Windows 10 系统如缺少请先安装）。

**关于 SmartScreen 与文件校验**

当前发布包尚未进行 Authenticode 代码签名，首次运行时 Windows 可能提示“已保护你的电脑”。可点击“更多信息 → 仍要运行”，或先按以下方式核对官方发布的 `SHA256SUMS.txt`：

```powershell
# 将下载文件与 SHA256SUMS.txt 放在同一目录后执行
Get-FileHash .\Stxt-win64-v2.4.11.zip -Algorithm SHA256
Get-FileHash .\Stxt.exe -Algorithm SHA256
Get-Content .\SHA256SUMS.txt
```

## 核心特性

- **一体化轻量界面与多主题风格**：无边框浮动标签栏、极简顶部菜单栏与统一线性图标工具栏；内置四套界面风格（默认 **极简 CPUI** / **云母 Fluent** / **纸墨 Editorial** / **极客 Geek**），支持浅色 / 深色切换与窗口置顶。
- **CodeMirror 6 文本与代码编辑**：支持多标签页、行号、自动换行、语法高亮（Markdown / JSON / HTML / CSS / JavaScript / TypeScript 等）、查找与替换、跳转指定行、撤销/重做、可调延迟自动保存与会话恢复。
- **五色文本荧光笔**：支持青 / 黄 / 绿 / 粉 / 橙五色对选区或当前行添加荧光笔高亮标记，按文件路径自动持久化保存，下次打开自动还原。
- **Markdown 阅读模式、双栏预览与目录大纲**：基于 `marked` 渲染，支持**编辑 / 阅读 / 双栏实时预览**三种模式切换（可设置打开 `.md` 时默认进入阅读模式）、侧边 **TOC 目录大纲**跳转，以及预览图片点击灯箱放大查看。
- **中文零乱码与编码切换**：Rust 后端集成 `chardetng` + `encoding_rs`，自动识别 UTF-8（含 BOM）、GBK、GB18030 等常见中文编码，并支持状态栏一键按指定编码重新读取或保存。
- **内置图片查看器**：支持 `PNG / JPG / JPEG / GIF / WebP / BMP / SVG / ICO / AVIF`（单图上限 50 MB），支持滚轮缩放、拖拽平移、90° 旋转、水平翻转、适应窗口/1:1、棋盘格/深色/浅色画布背景切换，以及同目录图片前后翻页。
- **内置 PDF 只读查看器**：本地与 SFTP 远程 PDF 标签页打开，连续滚动、页码跳转、适应宽度/缩放、全文搜索高亮、文档大纲、文本选择复制、加密 PDF 密码输入（pdf.js 懒加载，不执行 PDF 内 JS）。
- **自定义字体与本地导入**：可自由调整编辑器字体、字号与行高，支持在设置中心导入 `.ttf / .otf / .woff2 / .woff` 本地字体（单文件上限 30 MB，存放于程序目录 `fonts/` 下）。
- **内置双栏 SFTP 管理器与远程编辑**：基于纯 Rust（`russh` + `russh-sftp`）打造独立 SFTP 标签页（左本地 + 右远程 + 底部可折叠传输队列），支持多服务器同时连接、左右互拖与资源管理器拖入上传、批量文件夹并发断点续传与同名冲突处理、同步浏览、隐藏文件切换、`chmod` 递归权限管理、SSH 主机指纹 TOFU 校验、便携主密码加密站点库（Argon2id + AES-256-GCM），以及双击远程文本/Markdown/图片/PDF 直接在 Stxt 中编辑与查看（保存前自动校验远端冲突）。
- **大文件模式**：>2MB 或 >5 万行自动分级降级（预览手动刷新、关高亮/折行/草稿全文/自动保存），>20MB 打开前确认、预览禁用，未保存关闭确认始终保留。
- **无障碍**：图标按钮 aria-label、标签页/菜单/弹窗语义、焦点陷阱与键盘导航（SFTP 列表方向键多选）。
- **Windows 系统集成与断点续传更新**：
  - 支持单实例运行、命令行/拖放打开文件，以及设置中心一键注册或移除当前用户右键菜单“用 Stxt 打开”。
  - 内置应用内更新器，支持实时进度/网速显示、**暂停 / 继续 / 取消与断点续传**，并提供“自动（镜像优先 + GitHub 直连回退）/ 仅镜像 / 仅直连”线路选择。

## 常用快捷键

### 文件、编辑与视图

| 操作 | 快捷键 |
|---|---|
| 新建 / 打开 / 关闭标签 | `Ctrl+N` / `Ctrl+O` / `Ctrl+W` |
| 打开 SFTP 双栏管理器 | `Ctrl+Shift+U` |
| 保存 / 另存为 | `Ctrl+S` / `Ctrl+Shift+S` |
| 撤销 / 重做 | `Ctrl+Z` / `Ctrl+Y` |
| 查找与替换 | `Ctrl+F` |
| 跳转到指定行 | `Ctrl+G` |
| 荧光笔标记选区或当前行 | `Ctrl+Shift+H` |
| 取消光标/选区荧光笔标记 | `Ctrl+Alt+H` |
| 增大 / 减小 / 重置字号 | `Ctrl++` / `Ctrl+-` / `Ctrl+0` |
| 打开顶部菜单（文件/编辑/搜索/视图） | `Alt+F` / `Alt+E` / `Alt+S` / `Alt+V` |
| 关闭弹窗、菜单或图片灯箱 | `Esc` |

### 图片查看模式

| 操作 | 快捷键 |
|---|---|
| 同目录上一张 / 下一张 | `←` / `→` |
| 顺时针旋转 90° | `R` |
| 放大 / 缩小 / 适应窗口 | `+` / `-` / `0` |

## 从源码构建

需要 **Node.js 20+**、**Rust stable** 工具链与 MSVC 构建环境（Visual Studio Build Tools，含 Windows SDK）。

```powershell
# 进入 v2 项目目录
cd stxt-v2

# 安装前端依赖
npm install

# 运行测试（前端单测 + 整应用集成测试，见 docs/testing.md）
npm test

# 启动本地开发预览
npm run tauri dev

# 构建 Release 版本
npm run tauri build
```

构建产物位于：

- 单文件可执行程序：`stxt-v2/src-tauri/target/release/stxt-v2.exe`
- MSI 安装包：`stxt-v2/src-tauri/target/release/bundle/msi/`

> 官方 Release 发布物为 `Stxt.exe`、便携 ZIP、MSI 安装包与 `SHA256SUMS.txt`。

## 项目结构

```text
Stxt/
├── stxt-v2/                 # Stxt v2 主工程（Tauri 2 + TypeScript + CodeMirror 6）
│   ├── src/                 # 前端编辑器、SFTP 双栏管理器、荧光笔、图片查看器与样式
│   ├── src-tauri/           # Rust 后端（文件编解码、SFTP 客户端/传输引擎/加密库、字体管理、右键菜单、更新器）
│   └── package.json
├── assets/                  # 应用与文件类型图标资源
├── docs/                    # 测试与参考文档
└── .github/workflows/       # Windows CI 构建与自动发布流程
```

## 故障排查

设置 → 系统 → **复制诊断** 可复制版本、平台与日志尾部（不含文件内容与凭证），提 Issue 时附上可加速定位。本地日志位于数据目录 `logs/stxt.log`（1MB 轮转保留 5 份）。

## 数据与存储位置

- **偏好设置、会话、荧光笔记录与崩溃草稿**：优先存储在 `Stxt.exe` 同目录的 `data/` 下（`stxt-store.json` 与 `drafts/`，支持便携迁移）；若程序目录只读（如 `Program Files`），自动回退至 `%APPDATA%` 应用数据目录。
- **SFTP 加密站点库与已知主机指纹**：独立存储在同 `data/` 目录下的 `sftp-vault.json`（Argon2id + AES-256-GCM 主密码加密）与 `sftp-known-hosts.json`（TOFU 指纹记录），随便携目录完整迁移。
- **自定义导入字体**：优先保存在 `Stxt.exe` 同目录 `fonts/` 文件夹（只读时自动回退至 `%APPDATA%`）。
- **右键菜单注册表路径**（仅当前用户）：`HKCU\Software\Classes\*\shell\OpenWithStxt`。

## Code signing policy（代码签名政策）

Stxt 的 Windows 官方发布物（`Stxt.exe`、便携 ZIP 内的可执行文件与 MSI 安装包）计划通过 SignPath Foundation 的免费开源项目签名服务进行 Authenticode 代码签名，接入完成前发布物仍未签名，校验方式见上方 SHA256SUMS 说明。

Free code signing provided by SignPath.io, certificate by SignPath Foundation.

- 只有本仓库 GitHub Releases 中的官方发布物属于签名范围；第三方重新打包或修改过的文件不在此列。
- 签名私钥由 SignPath 托管，项目维护者（seerking）负责审核发布内容，发布构建在 GitHub Actions 中完成。
- 应用内更新另使用 minisign 签名校验更新包完整性，公钥见 `stxt-v2/src-tauri/tauri.conf.json`。

## 许可证

[MIT](LICENSE)
