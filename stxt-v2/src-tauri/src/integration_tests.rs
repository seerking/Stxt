//! 跨模块集成测试（仅 #[cfg(test)] 编译）。
//!
//! CI 现有门禁只跑 `cargo test --lib`，因此集成测试放在 lib 内以模块形式
//! 注册，而不是 tests/ 目录（那样需要改 workflow 才能跑，而 workflow 改动
//! 无法经 GitHub App 推送）。覆盖：编码语料往返与自动检测、文件读写
//! 全链路（原子写 + 编码 + EOL）、删除保护、vault 篡改检测。
//! SFTP 真协议集成测试需要本地 SSH 服务端（russh server + SFTP 子系统
//! 需自研 handler），成本高且易 flaky，暂不在本层覆盖，见 PR 说明。

#[cfg(test)]
mod tests {
    use crate::fs_ops::{
        atomic_write_bytes, decode_bytes_auto, decode_bytes_with_encoding, encode_text_lossless,
        read_text_file, write_text_file,
    };
    use crate::sftp::local_fs::is_protected_delete_path;
    use crate::sftp::vault::{SiteSaveInput, VaultStore};
    use std::fs;
    use std::path::{Path, PathBuf};

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "stxt-integration-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 编码语料：样本在代码内生成，不入库二进制文件。
    /// 每种编码断言「编码 -> 按指定编码解码」无损往返。
    #[test]
    fn encoding_corpus_roundtrip_lossless() {
        let cases: &[(&str, &str)] = &[
            ("UTF-8", "Hello 世界 😀\n第二行"),
            ("UTF-8 BOM", "带 BOM 的中文文档\n"),
            ("UTF-16LE", "中文😀 UTF-16LE"),
            ("UTF-16BE", "中文😀 UTF-16BE"),
            ("GBK", "简体中文测试，这是中国的文字内容，学习与阅读。"),
            ("GB18030", "简体中文与 emoji 😀 混合"),
            ("Big5", "繁體中文測試，這是台灣的文字內容，學習與閱讀。"),
            (
                "Shift_JIS",
                "これは日本語のテストです。東京は日本の首都です。",
            ),
        ];
        for (label, text) in cases {
            let bytes = encode_text_lossless(text, label)
                .unwrap_or_else(|e| panic!("{label} 编码失败: {e}"));
            let (decoded, _) = decode_bytes_with_encoding(&bytes, label);
            assert_eq!(&decoded, text, "{label} 往返不一致");
            // 再次编码应得到相同字节（无损且稳定）
            let bytes2 = encode_text_lossless(&decoded, label).unwrap();
            assert_eq!(bytes2, bytes, "{label} 二次编码字节不一致");
        }
    }

    /// 自动检测：BOM 类靠魔数精确识别；无 BOM 的 GBK/Big5/Shift_JIS
    /// 用足够长的特征文本断言解码文本正确（标签允许同族别名）。
    #[test]
    fn encoding_auto_detection_corpus() {
        let bom_cases: &[(&str, &str)] = &[
            ("UTF-8", "plain ascii and 中文"),
            ("UTF-8 BOM", "BOM 中文"),
            ("UTF-16LE", "UTF-16LE 中文"),
            ("UTF-16BE", "UTF-16BE 中文"),
        ];
        for (label, text) in bom_cases {
            let bytes = encode_text_lossless(text, label).unwrap();
            let (decoded, detected) = decode_bytes_auto(&bytes);
            assert_eq!(&decoded, text, "{label} 自动检测文本不一致");
            assert_eq!(&detected, label, "{label} 自动检测标签不一致");
        }

        let legacy_cases: &[(&str, &str)] = &[
            (
                "GBK",
                "简体中文测试，这是中国的文字内容。学习中文需要阅读大量文章，\
                 理解汉字的结构与含义。北京是中国的首都，上海是重要的经济中心。",
            ),
            (
                "Big5",
                "繁體中文測試，這是台灣的文字內容。學習中文需要閱讀大量文章，\
                 理解漢字的結構與含義。臺北是台灣的政治中心，高雄是重要的港口城市。",
            ),
            (
                "Shift_JIS",
                "これは日本語のテストです。東京は日本の首都です。\
                 日本語を勉強するには、たくさんの文章を読む必要があります。\
                 漢字とひらがなとカタカナを使います。",
            ),
        ];
        for (label, text) in legacy_cases {
            let repeated = text.repeat(8);
            let bytes = encode_text_lossless(&repeated, label).unwrap();
            let (decoded, detected) = decode_bytes_auto(&bytes);
            assert_eq!(
                decoded, repeated,
                "{label} 自动检测文本不一致（检测为 {detected}）"
            );
        }
    }

    /// 文件全链路：GBK 字节落盘 -> read_text_file 检测解码 ->
    /// 修改后 write_text_file 以原编码 + CRLF 写回 -> 字节级复核。
    #[test]
    fn file_read_write_roundtrip_gbk_crlf() {
        let dir = temp_dir("gbk-roundtrip");
        let path = dir.join("note.txt");
        let original = "第一行\r\n第二行\r\n";
        let bytes = encode_text_lossless(original, "GBK").unwrap();
        atomic_write_bytes(&path, &bytes).unwrap();

        let path_str = path.to_string_lossy().into_owned();
        let read = tauri::async_runtime::block_on(read_text_file(path_str.clone())).unwrap();
        assert_eq!(read.content, original);
        assert_eq!(read.eol, "CRLF");
        assert!(
            read.encoding == "GBK" || read.encoding == "GB18030",
            "期望 GBK 族，实际 {}",
            read.encoding
        );

        let edited = "第一行\n第二行\n新增第三行\n";
        tauri::async_runtime::block_on(write_text_file(
            path_str,
            edited.to_string(),
            "GBK".to_string(),
            Some("CRLF".to_string()),
        ))
        .unwrap();
        let on_disk = fs::read(&path).unwrap();
        let (decoded, _) = decode_bytes_with_encoding(&on_disk, "GBK");
        assert_eq!(decoded, "第一行\r\n第二行\r\n新增第三行\r\n");
        let _ = fs::remove_dir_all(&dir);
    }

    /// 原子写失败（目标目录不存在）应报错且不产生临时文件残留；
    /// 成功写后目录内不应残留 .stxt-tmp 文件。
    #[test]
    fn atomic_write_failure_and_no_temp_residue() {
        let dir = temp_dir("atomic");
        let target = dir.join("a.txt");
        atomic_write_bytes(&target, b"v1").unwrap();
        atomic_write_bytes(&target, b"v2-longer").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"v2-longer");
        let residue: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains("stxt-tmp"))
            .collect();
        assert!(residue.is_empty(), "原子写后不应残留临时文件");

        let bad = dir.join("no-such-dir").join("b.txt");
        assert!(atomic_write_bytes(&bad, b"x").is_err());
        assert!(!bad.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    /// 删除保护：系统/主目录拒绝，普通用户文件允许（跨平台断言子集）。
    #[test]
    fn delete_protection_integration() {
        let home = Path::new("/home/tester");
        let roots: Vec<PathBuf> = Vec::new();
        assert!(is_protected_delete_path(Path::new("/"), Some(home), &roots));
        assert!(is_protected_delete_path(home, Some(home), &roots));
        assert!(!is_protected_delete_path(
            Path::new("/home/tester/Documents/report.md"),
            Some(home),
            &roots
        ));
    }

    /// vault 篡改检测：密文被改动后解锁必须失败，而不是返回损坏数据。
    #[test]
    fn vault_tamper_detection() {
        let dir = temp_dir("vault-tamper");
        let mut store = VaultStore::default();
        store.init(&dir, "master-pass-2026").unwrap();
        store
            .save_site(
                &dir,
                SiteSaveInput {
                    id: None,
                    name: "Srv".into(),
                    group: String::new(),
                    host: "example.com".into(),
                    port: 22,
                    username: "u".into(),
                    password: Some("pw-secret".into()),
                    private_key: None,
                    passphrase: None,
                    default_local_dir: String::new(),
                    default_remote_dir: String::new(),
                },
            )
            .unwrap();
        store.lock();

        // 篡改磁盘上的密文（翻转 base64 中间字符）
        let vault_file = dir.join("sftp-vault.json");
        let mut raw = fs::read_to_string(&vault_file).unwrap();
        let marker = "\"ciphertext_b64\": \"";
        let start = raw.find(marker).unwrap() + marker.len() + 4;
        let orig = raw.as_bytes()[start] as char;
        let flipped = if orig == 'A' { 'B' } else { 'A' };
        raw.replace_range(start..start + 1, &flipped.to_string());
        fs::write(&vault_file, raw).unwrap();

        assert!(
            store.unlock(&dir, "master-pass-2026").is_err(),
            "篡改密文后解锁必须失败"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
