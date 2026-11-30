# Stxt — 极速轻量文本编辑器与文档查看器

基于 **Rust + GPUI 0.2.2**（GPU 硬件加速 UI + Windows DirectWrite）打造的桌面端轻量编辑器与多格式查看器。

当前版本：**v0.6.8**（Windows 10/11 x64）。项目处于早期阶段，欢迎通过 [Issues](https://github.com/seerking/Stxt/issues) 反馈问题。

## 下载与安装

1. 打开 [Releases](https://github.com/seerking/Stxt/releases/latest)，下载 `Stxt-win64-vX.Y.Z.zip`。
2. 解压后得到 `Stxt.exe`、`Stxt-pdf-worker.exe` 与 `pdfium.dll`，**必须放在同一目录**即可使用，无需安装。缺 `Stxt-pdf-worker.exe` 时 PDF 无法查看；缺 `pdfium.dll` 时 PDF 页面编辑不可用。
3. 若同目录或 `PATH` 中存在 `mutool.exe`，PDF 渲染会自动优先使用 MuPDF 引擎，否则使用内置的纯 Rust `hayro` 引擎。

**系统要求**

- Windows 10/11 x64。
- Markdown/HTML 预览依赖 **WebView2 Runtime**（Windows 11 自带；部分 Windows 10 机器需自行安装）。
- 图片与文本编辑、PDF 查看不依赖浏览器运行时。
- PDF 页面编辑依赖随包提供的 `pdfium.dll`（Windows x64）。

**关于 SmartScreen 与文件校验**

当前发布包尚未进行 Authenticode 代码签名，首次运行时 Windows 可能提示“已保护你的电脑”。可点击“更多信息 → 仍要运行”，或先按下面的方式校验下载文件：

```powershell
# 将文件与官方 SHA256SUMS.txt 放在同一目录后执行
Get-FileHash .\Stxt-win64-v0.6.8.zip -Algorithm SHA256
Get-Content .\SHA256SUMS.txt
```

哈希一致再运行；应用内自动更新也会强制校验 `SHA256SUMS.txt`，校验失败会中止更新。

## 核心特性

- **极速秒开**：无启动画面、无登录、无后台常驻、无 LSP / 插件膨胀；WebView2 与独立 PDF 子进程均采用懒加载机制。
- **中文零乱码**：DirectWrite 原生中文字体渲染；内置 `chardetng` 自动识别 UTF-8 / UTF-8 BOM / UTF-16 / GBK / GB18030 / Big5 / Shift_JIS，支持状态栏一键“重新以…编码打开”，并内置微信/QQ 常见**文件名乱码一键修复**。
- **文本编辑与防丢**：基于 `ropey` 大文本零拷贝缓冲 + 虚拟滚动渲染，支持中文输入法（IME）、自动缩进、括号/引号自动配对、按词移动、选区缩进/反缩进、多标签页瞬时切换、撤销/重做、会话恢复（路径/光标/滚动/分屏比例/页码/缩放）、定时与失焦自动草稿崩溃恢复。
- **查找与替换**：支持大小写敏感、全词匹配、正则表达式与 `$1` 捕获组替换，正则错误会在查找栏直接提示。
- **MD / HTML 双栏实时预览**：Markdown（`pulldown-cmark` GFM）与 HTML（完整执行 CSS/JS）双栏分屏，300ms 后台防抖刷新，可拖动分隔条调比例、切换仅编辑/双栏/仅预览，且全应用仅复用单个懒加载 WebView2 实例；明暗切换时预览区自动跟随。
- **图片与独立进程 PDF 查看**：
  - 图片（PNG/JPG/GIF/WebP/BMP）：GPUI 原生 GPU 渲染，支持适应窗口、1:1、缩放、左右旋转 90°。
  - PDF：由独立隔离的 `Stxt-pdf-worker.exe` 子进程负责解析与光栅化（优先调用 MuPDF `mutool`，内置纯 Rust `hayro` 引擎兜底），支持**连续滚动/单页切换、页码跳转（Ctrl+G）、适宽/100% 缩放、Ctrl+滚轮缩放**，配合 LRU 页面缓存与前后页预取，界面线程永不阻塞。
  - **PDF 页面编辑**：工具栏“编辑”模式支持页面左转/右转、删除、上移/下移、撤销/重做；修改直接保存，首次编辑前自动生成 `.stxt-bak` 原文件备份。基于 PDFium（`pdfium.dll`），编辑操作在后台线程执行。
- **Windows 系统集成**：单实例运行、拖放打开文件、一键安装/移除当前用户右键菜单“用 Stxt 打开”与轻量格式关联（显式跳过 `.doc/.docx/.xls/.xlsx/.ppt/.pptx`，保留给 WPS 处理）。
- **主题与字体**：支持跟随系统 / 浅色 / 深色三态切换，内置常用中文字体并支持导入外部 `.ttf/.otf/.ttc` 字体文件并持久化。

## 常用快捷键

| 操作 | 快捷键 |
|---|---|
| 保存 / 另存为 | `Ctrl+S` / `Ctrl+Shift+S` |
| 撤销 / 重做 | `Ctrl+Z` / `Ctrl+Y` 或 `Ctrl+Shift+Z` |
| 编辑位置后退 / 前进 | `Alt+←` / `Alt+→`（也支持鼠标侧键） |
| 上一个 / 下一个标签 | `Ctrl+Tab` / `Ctrl+Shift+Tab` |
| 新建 / 打开 / 关闭标签 | `Ctrl+N` / `Ctrl+O` / `Ctrl+W` |
| 查找 / 替换 / 跳转行 | `Ctrl+F` / `Ctrl+H` / `Ctrl+G` |
| 按词移动 / 选择 | `Ctrl+←/→` / `Ctrl+Shift+←/→` |
| 文档开头 / 结尾 | `Ctrl+Home` / `Ctrl+End` |
| 缩进 / 反缩进 | `Tab` / `Shift+Tab`（有选区时作用于整段） |
| 自动配对 | 输入 `(` `[` `{` `"` 自动补全；在配对中间按 `Backspace` 成对删除 |
| 打印 / 导出 PDF | `Ctrl+P` |
| PDF 上一页 / 下一页 | `PageUp` / `PageDown` |
| PDF 跳转页码 | `Ctrl+G` |

## 从源码构建

需要 Rust stable 工具链与 MSVC 构建环境（Visual Studio Build Tools，含 Windows SDK）。

```powershell
# 运行单元测试
cargo test --workspace

# 编译 Release 优化版（生成 Stxt.exe 与同目录 Stxt-pdf-worker.exe）
cargo build --release --workspace
```

产物位于 Cargo 默认的 `target\release\`（也可通过 `CARGO_TARGET_DIR` 环境变量指定）：

- `Stxt.exe`（主程序）
- `Stxt-pdf-worker.exe`（独立 PDF 渲染子进程，需与主程序位于同一目录）

仓库不再提交机器相关的 `.cargo/config.toml`。如果希望把构建缓存放到其他磁盘、避免同步盘产生大量临时文件，请在本机创建该文件（已被 `.gitignore` 忽略）：

```toml
[build]
target-dir = "D:/cargo-target/Stxt"
```

## 数据持久化路径

- 配置文件（主题/字体/字号）：`%APPDATA%\Stxt\config.json`
- 会话恢复（标签/光标/滚动/窗口位置）：`%APPDATA%\Stxt\session.json`
- 崩溃恢复草稿：`%APPDATA%\Stxt\drafts\`

## 安全与更新

- 应用内更新仅下载 GitHub Release 中的便携 ZIP，并用同版本的 `SHA256SUMS.txt` 校验；哈希不匹配会立即中止。
- 更新脚本会在当前进程退出后替换 `Stxt.exe` / `Stxt-pdf-worker.exe` 并自动重启。
- 代码签名尚未启用（需要维护者配置证书 secrets），因此暂不提供签名校验链。

## 许可证

[MIT](LICENSE)
