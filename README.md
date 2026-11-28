# Stxt — 极速轻量文本编辑器与文档查看器

> **代码签名策略 / Code signing policy**：Windows 发布包由 [SignPath.io](https://about.signpath.io/) 签名（证书由 [SignPath Foundation](https://signpath.org/) 颁发），每次发布需人工审批 — 详见文末。


基于 **Rust + GPUI 0.2.2**（GPU 硬件加速 UI + Windows DirectWrite）打造的桌面端轻量编辑器与多格式查看器。

## 核心特性

- **极速秒开**：无启动画面、无登录、无后台常驻、无 LSP / 插件膨胀；WebView2 与独立 PDF 子进程均采用懒加载机制。
- **中文零乱码**：DirectWrite 原生中文字体渲染；内置 `chardetng` 自动识别 UTF-8 / UTF-8 BOM / UTF-16 / GBK / GB18030 / Big5 / Shift_JIS，支持状态栏一键“重新以…编码打开”，并内置微信/QQ 常见**文件名乱码一键修复**。
- **文本编辑与防丢**：基于 `ropey` 大文本零拷贝缓冲 + 虚拟滚动渲染，支持中文输入法（IME）、多标签页瞬时切换、撤销/重做、会话恢复（路径/光标/滚动/分屏比例/页码/缩放）、定时与失焦自动草稿崩溃恢复。
- **MD / HTML 双栏实时预览**：Markdown（`pulldown-cmark` GFM）与 HTML（完整执行 CSS/JS）双栏分屏，300ms 后台防抖刷新，可拖动分隔条调比例、切换仅编辑/双栏/仅预览，且全应用仅复用单个懒加载 WebView2 实例；明暗切换时预览区自动跟随。
- **图片与独立进程 PDF 查看**：
  - 图片（PNG/JPG/GIF/WebP/BMP）：GPUI 原生 GPU 渲染，支持适应窗口、1:1、缩放、左右旋转 90°。
  - PDF：由独立隔离的 `Stxt-pdf-worker.exe` 子进程负责解析与光栅化（优先调用 MuPDF `mutool`，内置纯 Rust `hayro` 引擎兜底），配合 LRU 页面缓存与前后页预取，界面线程永不阻塞。
- **Windows 系统集成**：单实例运行、拖放打开文件、一键安装/移除当前用户右键菜单“用Stxt 打开”与轻量格式关联（显式跳过 `.doc/.docx/.xls/.xlsx/.ppt/.pptx`，保留给 WPS 处理）。
- **主题与字体**：支持跟随系统 / 浅色 / 深色三态切换，内置常用中文字体并支持导入外部 `.ttf/.otf/.ttc` 字体文件并持久化。

## 编译与运行

构建缓存通过 [.cargo/config.toml](.cargo/config.toml) 指向本地盘 `D:/cargo-target/Stxt`，避免同步盘产生巨量临时构建产物。

```powershell
# 运行单元测试
cargo test --workspace

# 编译 Release 优化版（生成 Stxt.exe 与同目录 Stxt-pdf-worker.exe）
cargo build --release --workspace
```

生成产物位于 `D:\cargo-target\Stxt\release\`：
- `Stxt.exe`（主程序）
- `Stxt-pdf-worker.exe`（独立 PDF 渲染子进程，需与主程序位于同一目录；若同目录或 `PATH` 中存在 `mutool.exe`，会自动优先使用 MuPDF 引擎）

## 数据持久化路径

- 配置文件（主题/字体/字号）：`%APPDATA%\Stxt\config.json`
- 会话恢复（标签/光标/滚动/窗口位置）：`%APPDATA%\Stxt\session.json`
- 崩溃恢复草稿：`%APPDATA%\Stxt\drafts\`

## 代码签名策略 / Code signing policy

Stxt 的 Windows 发行包（`Stxt.exe`、`Stxt-pdf-worker.exe` 及 `Stxt-win64-*.zip`）由 [SignPath.io](https://about.signpath.io/) 提供代码签名服务，代码签名证书由 [SignPath Foundation](https://signpath.org/) 颁发。

- **Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).**
- 仅对由本仓库源码自动构建出的产物签名；每次发布（GitHub Release）的签名请求都需要维护者人工审批后才会执行。
- 团队角色与成员：
  - Committers / Reviewers（代码提交与评审）：[@seerking](https://github.com/seerking)
  - Approvers（签名审批）：[@seerking](https://github.com/seerking)
- 隐私 (Privacy policy)：本程序不会向其他联网系统传输任何信息，除非用户（或安装、运行本程序的用户）明确要求。配置文件、会话恢复与崩溃草稿只保存在本机 `%APPDATA%\Stxt\`。

下载页面（含签名策略说明）：<https://seerking.com/downloads.html>
