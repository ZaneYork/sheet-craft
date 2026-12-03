use std::env;
use std::path::Path;
use std::process::Command;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DialogBackend {
    Zenity,
    KDialog,
    Qarma,
}

fn command_exists(bin: &str) -> bool {
    let Some(path_var) = env::var_os("PATH") else {
        return false;
    };
    for dir in env::split_paths(&path_var) {
        let candidate = dir.join(bin);
        if candidate.is_file() {
            return true;
        }
    }
    false
}

fn detect_backend() -> Option<DialogBackend> {
    let desktop = env::var("XDG_CURRENT_DESKTOP")
        .unwrap_or_default()
        .to_ascii_lowercase();
    let prefer_kde = desktop.contains("kde") || desktop.contains("plasma");

    if prefer_kde {
        if command_exists("kdialog") {
            return Some(DialogBackend::KDialog);
        }
        if command_exists("zenity") {
            return Some(DialogBackend::Zenity);
        }
        if command_exists("qarma") {
            return Some(DialogBackend::Qarma);
        }
    } else {
        if command_exists("zenity") {
            return Some(DialogBackend::Zenity);
        }
        if command_exists("kdialog") {
            return Some(DialogBackend::KDialog);
        }
        if command_exists("qarma") {
            return Some(DialogBackend::Qarma);
        }
    }
    None
}

fn default_start_dir() -> String {
    env::var("HOME").unwrap_or_else(|_| "/".to_string())
}

pub fn pick_open_files(
    title: &str,
    multiple: bool,
    filter_name: &str,
    extensions: &[String],
) -> Result<Vec<String>, String> {
    let backend = detect_backend().ok_or_else(|| "NO_NATIVE_DIALOG".to_string())?;

    let output = match backend {
        DialogBackend::Zenity | DialogBackend::Qarma => {
            let bin = if backend == DialogBackend::Zenity { "zenity" } else { "qarma" };
            let mut cmd = Command::new(bin);
            cmd.arg("--file-selection").arg(format!("--title={title}"));
            if multiple {
                cmd.arg("--multiple").arg("--separator=\n");
            }
            if !extensions.is_empty() {
                let patterns: Vec<String> = extensions
                    .iter()
                    .map(|e| format!("*.{} *.{}", e.to_ascii_lowercase(), e.to_ascii_uppercase()))
                    .collect();
                cmd.arg(format!("--file-filter={filter_name} | {}", patterns.join(" ")));
                cmd.arg("--file-filter=所有文件 | *");
            }
            cmd.output().map_err(|e| format!("启动系统文件选择器失败：{e}"))?
        }
        DialogBackend::KDialog => {
            let mut cmd = Command::new("kdialog");
            cmd.arg("--title").arg(title);
            if multiple {
                cmd.arg("--getopenfilename")
                    .arg("--multiple")
                    .arg("--separate-output");
            } else {
                cmd.arg("--getopenfilename");
            }
            cmd.arg(default_start_dir());
            if !extensions.is_empty() {
                let patterns: Vec<String> = extensions
                    .iter()
                    .map(|e| format!("*.{}", e.to_ascii_lowercase()))
                    .collect();
                cmd.arg(format!("{filter_name} ({})", patterns.join(" ")));
            }
            cmd.output().map_err(|e| format!("启动系统文件选择器失败：{e}"))?
        }
    };

    if !output.status.success() {
        // Exit code 1 means user cancelled the dialog.
        return Ok(Vec::new());
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let paths: Vec<String> = stdout
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .map(|l| l.to_string())
        .collect();
    Ok(paths)
}

pub fn pick_directory(title: &str) -> Result<Option<String>, String> {
    let backend = detect_backend().ok_or_else(|| "NO_NATIVE_DIALOG".to_string())?;

    let output = match backend {
        DialogBackend::Zenity | DialogBackend::Qarma => {
            let bin = if backend == DialogBackend::Zenity { "zenity" } else { "qarma" };
            Command::new(bin)
                .arg("--file-selection")
                .arg("--directory")
                .arg(format!("--title={title}"))
                .output()
                .map_err(|e| format!("启动系统文件夹选择器失败：{e}"))?
        }
        DialogBackend::KDialog => Command::new("kdialog")
            .arg("--title")
            .arg(title)
            .arg("--getexistingdirectory")
            .arg(default_start_dir())
            .output()
            .map_err(|e| format!("启动系统文件夹选择器失败：{e}"))?,
    };

    if !output.status.success() {
        return Ok(None);
    }

    let selected = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if selected.is_empty() {
        Ok(None)
    } else {
        Ok(Some(selected))
    }
}

pub fn pick_save_file(
    title: &str,
    default_name: &str,
    extensions: &[String],
) -> Result<Option<String>, String> {
    let backend = detect_backend().ok_or_else(|| "NO_NATIVE_DIALOG".to_string())?;
    let default_path = Path::new(&default_start_dir()).join(default_name);
    let default_str = default_path.to_string_lossy().to_string();

    let output = match backend {
        DialogBackend::Zenity | DialogBackend::Qarma => {
            let bin = if backend == DialogBackend::Zenity { "zenity" } else { "qarma" };
            let mut cmd = Command::new(bin);
            cmd.arg("--file-selection")
                .arg("--save")
                .arg("--confirm-overwrite")
                .arg(format!("--title={title}"))
                .arg(format!("--filename={default_str}"));
            if !extensions.is_empty() {
                let patterns: Vec<String> = extensions
                    .iter()
                    .map(|e| format!("*.{}", e.to_ascii_lowercase()))
                    .collect();
                cmd.arg(format!("--file-filter=目标文件 | {}", patterns.join(" ")));
            }
            cmd.output().map_err(|e| format!("启动系统保存框失败：{e}"))?
        }
        DialogBackend::KDialog => {
            let mut cmd = Command::new("kdialog");
            cmd.arg("--title")
                .arg(title)
                .arg("--getsavefilename")
                .arg(&default_str);
            if !extensions.is_empty() {
                let patterns: Vec<String> = extensions
                    .iter()
                    .map(|e| format!("*.{}", e.to_ascii_lowercase()))
                    .collect();
                cmd.arg(format!("目标文件 ({})", patterns.join(" ")));
            }
            cmd.output().map_err(|e| format!("启动系统保存框失败：{e}"))?
        }
    };

    if !output.status.success() {
        return Ok(None);
    }

    let selected = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if selected.is_empty() {
        Ok(None)
    } else {
        Ok(Some(selected))
    }
}
