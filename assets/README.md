# 图标资产

- `stxt.ico`：应用图标，被 `stxt-v2/src-tauri/tauri.conf.json` 的 `bundle.icon` 引用，参与构建。
- `ico/`、`icons/`：文件类型图标源资产（.ico / .png），当前未参与构建。Tauri 2 的 `bundle.fileAssociations` 不支持 per-type 图标，且注册文件关联会改变系统默认打开方式，故暂不接入；保留源文件以便将来做安装器/注册表级关联时使用。
