pub mod context_menu;

use std::fs::File;
use std::path::Path;

use serde::Serialize;
use tauri::AppHandle;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformInfo {
    pub os: String,
    pub arch: String,
    pub is_mobile: bool,
    pub supports_drag_drop: bool,
    pub default_zip_multi_file: bool,
}

pub fn current_platform_info() -> PlatformInfo {
    let os = std::env::consts::OS.to_string();
    let arch = std::env::consts::ARCH.to_string();
    let is_mobile = matches!(os.as_str(), "android" | "ios");
    PlatformInfo {
        os,
        arch,
        is_mobile,
        supports_drag_drop: !is_mobile,
        default_zip_multi_file: is_mobile,
    }
}

/// Percent-decode a UTF-8 URI segment safely (e.g. `msf%3A100005798` -> `msf:100005798`).
pub fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Extract a clean human-readable display name from an Android SAF `content://` URI.
pub fn extract_uri_display_name(uri: &str) -> String {
    let decoded = percent_decode(uri);
    let tail = decoded
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim();

    if tail.is_empty() {
        return "表格文件".to_string();
    }

    // Handle SAF document IDs like `msf:100005798`, `document:1234`, `primary:95.xlsx`
    if let Some((_, after_colon)) = tail.rsplit_once(':') {
        let trimmed = after_colon.trim();
        if trimmed.contains('.') && !trimmed.starts_with('.') {
            return trimmed.to_string();
        }
        if !trimmed.is_empty() {
            return format!("表格_{trimmed}");
        }
    }

    tail.to_string()
}

/// Open a local path (Desktop) or content:// URI (Android SAF) as a standard `std::fs::File`.
pub fn open_readable_file(
    app: &AppHandle,
    path_or_uri: &str,
    fallback_name: Option<&str>,
) -> Result<(File, String, u64), String> {
    #[cfg(target_os = "android")]
    {
        use std::str::FromStr;
        use tauri_plugin_fs::{FilePath, FsExt, OpenOptions};

        // Local cached files (e.g. copied from Android Intent ACTION_VIEW / ACTION_SEND into cacheDir)
        if !path_or_uri.contains("://") {
            let path = Path::new(path_or_uri);
            let file = File::open(path).map_err(|e| format!("无法打开所选文件：{e}"))?;
            let size = file.metadata().map(|m| m.len()).unwrap_or(0);
            let name = fallback_name
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .or_else(|| path.file_name().map(|s| s.to_string_lossy().into_owned()))
                .unwrap_or_else(|| "表格文件".to_string());
            return Ok((file, name, size));
        }

        let fp = FilePath::from_str(path_or_uri)
            .map_err(|e| format!("无效的文件路径：{e}"))?;
        let mut opts = OpenOptions::new();
        opts.read(true);
        let file = app
            .fs()
            .open(fp, opts)
            .map_err(|e| format!("无法打开所选文件：{e}"))?;
        let size = file.metadata().map(|m| m.len()).unwrap_or(0);
        let name = fallback_name
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| extract_uri_display_name(path_or_uri));
        Ok((file, name, size))
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        let path = Path::new(path_or_uri);
        let file = File::open(path).map_err(|e| format!("无法打开文件 {}: {e}", path_or_uri))?;
        let size = file.metadata().map(|m| m.len()).unwrap_or(0);
        let name = fallback_name
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .or_else(|| path.file_name().map(|s| s.to_string_lossy().into_owned()))
            .unwrap_or_else(|| "表格文件".to_string());
        Ok((file, name, size))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_android_saf_display_names() {
        assert_eq!(
            extract_uri_display_name(
                "content://com.android.providers.downloads.documents/document/msf%3A100005798"
            ),
            "表格_100005798"
        );
        assert_eq!(
            extract_uri_display_name(
                "content://com.android.externalstorage.documents/document/primary%3ADownload%2F95.xlsx"
            ),
            "95.xlsx"
        );
        assert_eq!(
            extract_uri_display_name(
                "content://com.android.providers.downloads.documents/document/raw%3A%2Fstorage%2Femulated%2F0%2FDownload%2F%E6%B5%8B%E8%AF%95.xlsx"
            ),
            "测试.xlsx"
        );
    }
}
