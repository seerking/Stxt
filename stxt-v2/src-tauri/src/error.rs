//! 结构化错误：所有 Tauri command 统一返回 AppError。
//!
//! 序列化为 `{ "code": "...", "message": "..." }`，前端 ipc 层解包为
//! 类型化错误对象，可按 code 分支；message 保持原有中文文案不变，
//! 用户可见提示不退化。code 由 classify 按文案归纳（存量错误文案
//! 已稳定），新增代码可直接用 AppError::new 指定 code。

use serde::Serialize;
use std::fmt;

#[derive(Debug, Clone, Serialize)]
pub struct AppError {
    pub code: String,
    pub message: String,
}

impl AppError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for AppError {}

impl From<String> for AppError {
    fn from(message: String) -> Self {
        let code = classify(&message);
        // 只记录错误码，不记录文案（文案可能含路径/主机等信息）。
        crate::logging::log_event("error", "app_error", code);
        Self {
            code: code.to_string(),
            message,
        }
    }
}

impl From<&str> for AppError {
    fn from(message: &str) -> Self {
        Self::from(message.to_string())
    }
}

impl From<std::io::Error> for AppError {
    fn from(err: std::io::Error) -> Self {
        let code = match err.kind() {
            std::io::ErrorKind::NotFound => "not_found",
            std::io::ErrorKind::PermissionDenied => "permission",
            std::io::ErrorKind::AlreadyExists => "conflict",
            std::io::ErrorKind::InvalidInput | std::io::ErrorKind::InvalidData => "invalid_input",
            std::io::ErrorKind::TimedOut => "network",
            _ => "io",
        };
        crate::logging::log_event("error", "app_error", code);
        Self {
            code: code.to_string(),
            message: err.to_string(),
        }
    }
}

/// 按存量错误文案归纳稳定错误码。顺序敏感：具体类别在前。
pub fn classify(message: &str) -> &'static str {
    let lower = message.to_ascii_lowercase();
    let has = |keys: &[&str]| keys.iter().any(|k| message.contains(k) || lower.contains(k));

    if has(&["主机密钥", "known host", "指纹", "host key"]) {
        "host_key"
    } else if has(&[
        "用户名或密码错误",
        "主密码错误",
        "请输入登录密码",
        "未保存密码",
        "拒绝了认证",
        "authentication",
        "auth failed",
    ]) {
        "sftp_auth"
    } else if has(&["校验和", "sha256", "签名验证", "checksum"]) {
        "update_verify"
    } else if has(&["已存在", "冲突", "conflict", "already exists"]) {
        "conflict"
    } else if has(&["不存在", "not found", "no such file"]) {
        "not_found"
    } else if has(&[
        "权限",
        "permission denied",
        "拒绝删除受保护",
        "禁止删除",
        "access is denied",
    ]) {
        "permission"
    } else if has(&["编码", "解码", "encoding", "decode"]) {
        "encoding"
    } else if has(&["超过", "上限", "限制", "too large"]) {
        "too_large"
    } else if has(&["连接服务器", "网络", "超时", "timeout", "connection", "连接失败"]) {
        "network"
    } else if has(&["站点库", "密码库", "vault"]) {
        "vault"
    } else if has(&["更新", "下载"]) {
        "update"
    } else if has(&[
        "非法",
        "不能为空",
        "不支持",
        "仅支持",
        "仅允许",
        "请输入",
        "invalid",
    ]) {
        "invalid_input"
    } else if has(&["失败", "异常", "错误", "无法"]) {
        "io"
    } else {
        "internal"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_code_and_message() {
        let err = AppError::from("目标名称已存在".to_string());
        let json = serde_json::to_string(&err).unwrap();
        assert_eq!(json, r#"{"code":"conflict","message":"目标名称已存在"}"#);
    }

    #[test]
    fn classify_known_categories() {
        assert_eq!(classify("用户名或密码错误，服务器拒绝了认证"), "sftp_auth");
        assert_eq!(classify("本地目录不存在: C:\\x"), "not_found");
        assert_eq!(classify("已拒绝删除受保护位置: C:\\"), "permission");
        assert_eq!(classify("文件超过 100MB 保护上限"), "too_large");
        assert_eq!(classify("非法草稿 ID"), "invalid_input");
        assert_eq!(classify("读取文件失败: io"), "io");
        assert_eq!(classify("something odd"), "internal");
    }

    #[test]
    fn display_is_message_only() {
        let err = AppError::new("io", "读取失败");
        assert_eq!(err.to_string(), "读取失败");
    }
}
