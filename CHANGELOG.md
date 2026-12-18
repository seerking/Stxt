# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 格式，版本号遵循语义化版本。

## [Unreleased]

### Added
- 大文件模式：>2MB 或 >5 万行分级降级（预览手动刷新、关高亮/折行/草稿全文/自动保存），>20MB 打开前确认、预览禁用。
- SFTP 双栏列表虚拟滚动与键盘导航（方向键/PageUp/PageDown/Home/End、Shift 区间、Ctrl+A）。
- 结构化错误码、本地轮转日志与设置页「复制诊断」。
- 无障碍语义：aria-label、标签页/菜单/弹窗语义、焦点陷阱与键盘导航。
- 整应用集成测试与 Rust 跨模块集成测试（编码语料往返等）。

### Changed
- 前端结构拆分（`src/app/`、`src/sftp/`）、类型化 IPC 层（`src/ipc/`）、设置 schema 与旧数据迁移。
- 本地删除改为移入回收站并加后端路径保护；SFTP/Markdown/语言包懒加载，首屏体积显著下降。
- CI：PR 触发、缓存、并发控制、最小权限、版本与 bundle 预算检查。

## [2.0.20] - 2026-12-18

### Fixed
- 图片按魔数识别并扩展扩展名，避免图片被当文本打开出现乱码。

## [2.0.19] - 2026-12-15

### Changed
- 界面令牌与 SnapTrans 对齐（Slate + Sky），滚动条、弹窗圆角与图标描边统一。

## [2.0.18] - 2026-12-06

### Added
- 内置双栏 SFTP 管理器与远程编辑（多站点、传输队列、冲突处理、主机指纹 TOFU、加密站点库）。

## 更早版本

v2.0.1 – v2.0.17 的发布记录见 [Releases](https://github.com/seerking/Stxt/releases) 与对应 git tag。
