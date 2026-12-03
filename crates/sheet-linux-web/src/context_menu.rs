use std::fs;
use std::path::PathBuf;

use serde::Serialize;

use crate::state::LaunchAction;

pub const CONTEXT_MENU_LABEL: &str = "用 SheetCraft 处理";

const MIME_TYPES: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;application/vnd.ms-excel;application/vnd.ms-excel.sheet.binary.macroEnabled.12;application/vnd.oasis.opendocument.spreadsheet;text/csv;text/tab-separated-values;text/plain;";

#[derive(Debug, Clone, Copy)]
pub struct ContextMenuItemSpec {
    pub id: &'static str,
    pub label: &'static str,
}

pub const CONTEXT_MENU_ITEMS: &[ContextMenuItemSpec] = &[
    ContextMenuItemSpec { id: "split", label: "智能拆分" },
    ContextMenuItemSpec { id: "merge", label: "智能合并（加入队列）" },
    ContextMenuItemSpec { id: "convert", label: "格式转换" },
    ContextMenuItemSpec { id: "clean", label: "清洗处理" },
    ContextMenuItemSpec { id: "reconcile", label: "双表核对（作为主表）" },
    ContextMenuItemSpec { id: "validate", label: "校验汇总" },
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextMenuStatus {
    pub supported: bool,
    pub installed: bool,
    pub platform: String,
    pub menu_entry_label: String,
    pub sub_items: Vec<String>,
    pub detail: String,
}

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

fn is_valid_module(s: &str) -> bool {
    matches!(
        s,
        "split" | "merge" | "convert" | "clean" | "reconcile" | "validate"
    )
}

fn normalize_cli_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("file://") {
        return percent_decode(rest);
    }
    trimmed.to_string()
}

pub fn parse_launch_args<I: IntoIterator<Item = String>>(args: I) -> Option<LaunchAction> {
    let mut module: Option<String> = None;
    let mut pick_action = false;
    let mut files: Vec<String> = Vec::new();

    let mut iter = args.into_iter().skip(1);
    while let Some(arg) = iter.next() {
        if arg == "--module" || arg == "-m" {
            if let Some(val) = iter.next() {
                let low = val.trim().to_ascii_lowercase();
                if is_valid_module(&low) {
                    module = Some(low);
                }
            }
            continue;
        }
        if let Some(val) = arg.strip_prefix("--module=") {
            let low = val.trim().to_ascii_lowercase();
            if is_valid_module(&low) {
                module = Some(low);
            }
            continue;
        }
        if arg == "--pick-action" {
            pick_action = true;
            continue;
        }
        if arg == "--no-browser" || arg == "--headless" || arg.starts_with('-') {
            continue;
        }
        let cleaned = normalize_cli_path(&arg);
        if !cleaned.is_empty() && !files.contains(&cleaned) {
            files.push(cleaned);
        }
    }

    if files.is_empty() && module.is_none() {
        return None;
    }

    Some(LaunchAction {
        module,
        pick_action,
        files,
    })
}

fn sub_item_labels() -> Vec<String> {
    CONTEXT_MENU_ITEMS
        .iter()
        .map(|i| i.label.to_string())
        .collect()
}

fn data_home() -> Result<PathBuf, String> {
    if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
        if !xdg.trim().is_empty() {
            return Ok(PathBuf::from(xdg));
        }
    }
    let home = std::env::var("HOME").map_err(|_| "无法获取用户 HOME 目录".to_string())?;
    Ok(PathBuf::from(home).join(".local/share"))
}

fn kde6_menu_path(data: &PathBuf) -> PathBuf {
    data.join("kio/servicemenus/sheetcraft.desktop")
}

fn kde5_menu_path(data: &PathBuf) -> PathBuf {
    data.join("kservices5/ServiceMenus/sheetcraft.desktop")
}

fn nautilus_dir(data: &PathBuf) -> PathBuf {
    data.join("nautilus/scripts").join(CONTEXT_MENU_LABEL)
}

fn desktop_app_path(data: &PathBuf) -> PathBuf {
    data.join("applications/cn.zaneyork.sheetcraft.desktop")
}

fn shell_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

pub fn get_context_menu_status() -> ContextMenuStatus {
    let installed = data_home()
        .map(|d| kde6_menu_path(&d).exists() || nautilus_dir(&d).exists() || desktop_app_path(&d).exists())
        .unwrap_or(false);
    ContextMenuStatus {
        supported: true,
        installed,
        platform: "linux".to_string(),
        menu_entry_label: CONTEXT_MENU_LABEL.to_string(),
        sub_items: sub_item_labels(),
        detail: "写入当前用户目录（~/.local/share，无需 root）：支持 KDE Dolphin 级联二级菜单、GNOME Nautilus 脚本二级菜单，以及统信 DDE / 银河麒麟 Peony 通用的“打开方式”文件关联。".to_string(),
    }
}

pub fn install_context_menu() -> Result<ContextMenuStatus, String> {
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    let exe = std::env::current_exe().map_err(|e| format!("无法获取当前程序路径：{e}"))?;
    let exe_str = exe.to_string_lossy().to_string();
    let exe_quoted = shell_single_quote(&exe_str);
    let data = data_home()?;

    let actions_list: String = CONTEXT_MENU_ITEMS
        .iter()
        .map(|i| i.id)
        .collect::<Vec<_>>()
        .join(";");

    let mut kde_desktop = format!(
        "[Desktop Entry]\nType=Service\nMimeType={MIME_TYPES}\nActions={actions_list};\nX-KDE-Submenu={CONTEXT_MENU_LABEL}\nIcon=cn.zaneyork.sheetcraft\n\n"
    );
    for item in CONTEXT_MENU_ITEMS {
        let arg_placeholder = if item.id == "merge" { "%F" } else { "%f" };
        kde_desktop.push_str(&format!(
            "[Desktop Action {}]\nName={}\nIcon=cn.zaneyork.sheetcraft\nExec=\"{}\" --module {} {}\n\n",
            item.id, item.label, exe_str, item.id, arg_placeholder
        ));
    }

    for p in [kde6_menu_path(&data), kde5_menu_path(&data)] {
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建菜单目录失败：{e}"))?;
        }
        fs::write(&p, &kde_desktop).map_err(|e| format!("写入 KDE 服务菜单失败：{e}"))?;
        #[cfg(unix)]
        let _ = fs::set_permissions(&p, fs::Permissions::from_mode(0o755));
    }

    let n_dir = nautilus_dir(&data);
    fs::create_dir_all(&n_dir).map_err(|e| format!("创建 Nautilus 脚本目录失败：{e}"))?;
    for (idx, item) in CONTEXT_MENU_ITEMS.iter().enumerate() {
        let script_path = n_dir.join(format!("{}-{}", idx + 1, item.label));
        let script = format!("#!/bin/sh\nexec {exe_quoted} --module {} \"$@\"\n", item.id);
        fs::write(&script_path, script).map_err(|e| format!("写入 Nautilus 脚本失败：{e}"))?;
        #[cfg(unix)]
        fs::set_permissions(&script_path, fs::Permissions::from_mode(0o755))
            .map_err(|e| format!("设置脚本执行权限失败：{e}"))?;
    }

    let app_desktop_path = desktop_app_path(&data);
    if let Some(parent) = app_desktop_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建应用目录失败：{e}"))?;
    }
    let app_desktop = format!(
        "[Desktop Entry]\nType=Application\nName=SheetCraft\nComment=跨平台离线表格处理工具\nExec=\"{exe_str}\" --pick-action %F\nIcon=cn.zaneyork.sheetcraft\nTerminal=false\nCategories=Office;Spreadsheet;Utility;\nMimeType={MIME_TYPES}\n"
    );
    fs::write(&app_desktop_path, app_desktop).map_err(|e| format!("写入 .desktop 文件失败：{e}"))?;

    Ok(get_context_menu_status())
}

pub fn uninstall_context_menu() -> Result<ContextMenuStatus, String> {
    let data = data_home()?;
    let _ = fs::remove_file(kde6_menu_path(&data));
    let _ = fs::remove_file(kde5_menu_path(&data));
    let _ = fs::remove_dir_all(nautilus_dir(&data));
    let _ = fs::remove_file(desktop_app_path(&data));
    Ok(get_context_menu_status())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_launch_args_and_file_uris() {
        let action = parse_launch_args(vec![
            "sheet-craft".into(),
            "--module".into(),
            "merge".into(),
            "file:///tmp/%E6%B5%8B%E8%AF%95.xlsx".into(),
            "/data/a.csv".into(),
            "--pick-action".into(),
        ])
        .expect("should parse action");

        assert_eq!(action.module.as_deref(), Some("merge"));
        assert!(action.pick_action);
        assert_eq!(action.files, vec!["/tmp/测试.xlsx", "/data/a.csv"]);
    }

    #[test]
    fn ignores_empty_invocation() {
        assert!(parse_launch_args(vec!["sheet-craft".into(), "--headless".into()]).is_none());
    }
}
