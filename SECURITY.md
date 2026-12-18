# 安全策略

## 支持的版本

仅最新发布版本（见 [Releases](https://github.com/seerking/Stxt/releases/latest)）接受安全修复。

## 报告漏洞

请勿在公开 Issue 中披露漏洞细节。请通过 GitHub 私下报告：

1. 打开仓库的 **Security** 标签页；
2. 选择 **Report a vulnerability**（GitHub Security Advisories 私密报告）；
3. 描述影响版本、复现步骤与潜在影响。

维护者确认后会在修复发布时致谢报告者（除非你希望匿名）。

## 范围提示

Stxt 处理本地文件、SFTP 凭证（Argon2id + AES-256-GCM 加密站点库）、SSH 主机指纹校验与应用内更新（SHA-256 校验）。涉及凭证存储、主机密钥校验绕过、更新包校验绕过、路径穿越/任意文件写入的报告会被优先处理。
