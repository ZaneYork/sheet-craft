use serde::Serialize;

use crate::platform::percent_decode;
use crate::state::LaunchAction;

pub const CONTEXT_MENU_LABEL: &str = "用 SheetCraft 处理";

#[allow(dead_code)]
pub const SUPPORTED_EXTENSIONS: &[&str] = &["xlsx", "xls", "xlsb", "ods", "csv", "txt"];

#[derive(Debug, Clone, Copy)]
#[allow(dead_code)]
pub struct ContextMenuItemSpec {
    pub id: &'static str,
    pub order_prefix: &'static str,
    pub label: &'static str,
}

pub const CONTEXT_MENU_ITEMS: &[ContextMenuItemSpec] = &[
    ContextMenuItemSpec {
        id: "split",
        order_prefix: "01_split",
        label: "智能拆分",
    },
    ContextMenuItemSpec {
        id: "merge",
        order_prefix: "02_merge",
        label: "智能合并（加入队列）",
    },
    ContextMenuItemSpec {
        id: "convert",
        order_prefix: "03_convert",
        label: "格式转换",
    },
    ContextMenuItemSpec {
        id: "clean",
        order_prefix: "04_clean",
        label: "清洗处理",
    },
    ContextMenuItemSpec {
        id: "reconcile",
        order_prefix: "05_reconcile",
        label: "双表核对（作为主表）",
    },
    ContextMenuItemSpec {
        id: "validate",
        order_prefix: "06_validate",
        label: "校验汇总",
    },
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

fn is_valid_module(s: &str) -> bool {
    matches!(
        s,
        "split" | "merge" | "convert" | "clean" | "reconcile" | "validate"
    )
}

fn normalize_cli_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("file://") {
        let decoded = percent_decode(rest);
        // Strip leading slash before Windows drive letter (e.g. /C:/foo.xlsx -> C:/foo.xlsx)
        #[cfg(windows)]
        if decoded.len() >= 3 && decoded.starts_with('/') && decoded.as_bytes()[2] == b':' {
            return decoded[1..].to_string();
        }
        return decoded;
    }
    trimmed.to_string()
}

/// Parse desktop command-line arguments (excluding argv[0]) into an optional `LaunchAction`.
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
        // Ignore macOS LaunchServices process serial number flag & other flags
        if arg.starts_with('-') {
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

// ============================================================================
// Windows: HKCU\Software\Classes\SystemFileAssociations\.ext\shell\SheetCraft
// Cascading submenu with zero admin privileges required.
// ============================================================================
#[cfg(target_os = "windows")]
mod imp {
    use super::*;
    use winreg::RegKey;
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ};

    fn base_key_path(ext: &str) -> String {
        format!(r"Software\Classes\SystemFileAssociations\.{ext}\shell\SheetCraft")
    }

    pub fn status() -> ContextMenuStatus {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let installed = hkcu
            .open_subkey_with_flags(base_key_path("xlsx"), KEY_READ)
            .is_ok();
        ContextMenuStatus {
            supported: true,
            installed,
            platform: "windows".to_string(),
            menu_entry_label: CONTEXT_MENU_LABEL.to_string(),
            sub_items: sub_item_labels(),
            detail: "写入当前用户注册表（无需管理员权限）：在资源管理器右键表格文件显示「用 SheetCraft 处理」级联二级菜单（Windows 11 可在“显示更多选项”或 Shift+右键中查看）。".to_string(),
        }
    }

    pub fn install() -> Result<ContextMenuStatus, String> {
        let exe = std::env::current_exe()
            .map_err(|e| format!("无法获取当前程序路径：{e}"))?;
        let exe_str = exe.to_string_lossy().to_string();
        let icon_val = format!("\"{exe_str}\",0");

        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        for ext in SUPPORTED_EXTENSIONS {
            let root_path = base_key_path(ext);
            // Clean any stale subkeys first so menu order/items stay exact
            let _ = hkcu.delete_subkey_all(&root_path);

            let (root_key, _) = hkcu
                .create_subkey(&root_path)
                .map_err(|e| format!("写入注册表失败 ({ext})：{e}"))?;
            root_key
                .set_value("MUIVerb", &CONTEXT_MENU_LABEL)
                .map_err(|e| format!("设置菜单标题失败：{e}"))?;
            root_key
                .set_value("Icon", &icon_val)
                .map_err(|e| format!("设置菜单图标失败：{e}"))?;
            root_key
                .set_value("SubCommands", &"")
                .map_err(|e| format!("启用二级菜单失败：{e}"))?;

            let (shell_key, _) = root_key
                .create_subkey("shell")
                .map_err(|e| format!("创建二级菜单节点失败：{e}"))?;

            for item in CONTEXT_MENU_ITEMS {
                let (item_key, _) = shell_key
                    .create_subkey(item.order_prefix)
                    .map_err(|e| format!("创建子菜单项失败：{e}"))?;
                item_key
                    .set_value("MUIVerb", &item.label)
                    .map_err(|e| format!("设置子菜单名称失败：{e}"))?;
                item_key
                    .set_value("Icon", &icon_val)
                    .map_err(|e| format!("设置子菜单图标失败：{e}"))?;

                let (cmd_key, _) = item_key
                    .create_subkey("command")
                    .map_err(|e| format!("创建命令节点失败：{e}"))?;
                let cmd = format!("\"{exe_str}\" --module {} \"%1\"", item.id);
                cmd_key
                    .set_value("", &cmd)
                    .map_err(|e| format!("写入启动命令失败：{e}"))?;
            }
        }
        Ok(status())
    }

    pub fn uninstall() -> Result<ContextMenuStatus, String> {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        for ext in SUPPORTED_EXTENSIONS {
            let _ = hkcu.delete_subkey_all(base_key_path(ext));
        }
        Ok(status())
    }
}

// ============================================================================
// Linux: KDE Plasma ServiceMenu (X-KDE-Submenu) + GNOME Nautilus Scripts folder
//        + FreeDesktop user application entry. Zero root privileges required.
// ============================================================================
#[cfg(target_os = "linux")]
mod imp {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;

    const MIME_TYPES: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;application/vnd.ms-excel;application/vnd.ms-excel.sheet.binary.macroEnabled.12;application/vnd.oasis.opendocument.spreadsheet;text/csv;text/tab-separated-values;text/plain;";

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

    pub fn status() -> ContextMenuStatus {
        let installed = data_home()
            .map(|d| kde6_menu_path(&d).exists() || nautilus_dir(&d).exists())
            .unwrap_or(false);
        ContextMenuStatus {
            supported: true,
            installed,
            platform: "linux".to_string(),
            menu_entry_label: CONTEXT_MENU_LABEL.to_string(),
            sub_items: sub_item_labels(),
            detail: "写入当前用户目录（~/.local/share，无需 root）：支持 KDE Dolphin 级联二级菜单（X-KDE-Submenu）、GNOME Nautilus 脚本二级菜单，以及通用“打开方式”文件关联。".to_string(),
        }
    }

    pub fn install() -> Result<ContextMenuStatus, String> {
        let exe = std::env::current_exe()
            .map_err(|e| format!("无法获取当前程序路径：{e}"))?;
        let exe_str = exe.to_string_lossy().to_string();
        let exe_quoted = shell_single_quote(&exe_str);
        let data = data_home()?;

        // 1. KDE Plasma 5 & 6 Service Menu (single cascading submenu)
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
            let _ = fs::set_permissions(&p, fs::Permissions::from_mode(0o755));
        }

        // 2. GNOME Nautilus cascading scripts submenu
        let n_dir = nautilus_dir(&data);
        fs::create_dir_all(&n_dir).map_err(|e| format!("创建 Nautilus 脚本目录失败：{e}"))?;
        for (idx, item) in CONTEXT_MENU_ITEMS.iter().enumerate() {
            let script_path = n_dir.join(format!("{}-{}", idx + 1, item.label));
            let script = format!(
                "#!/bin/sh\nexec {exe_quoted} --module {} \"$@\"\n",
                item.id
            );
            fs::write(&script_path, script)
                .map_err(|e| format!("写入 Nautilus 脚本失败：{e}"))?;
            fs::set_permissions(&script_path, fs::Permissions::from_mode(0o755))
                .map_err(|e| format!("设置脚本执行权限失败：{e}"))?;
        }

        // 3. FreeDesktop user .desktop entry for "Open With"
        let app_desktop_path = desktop_app_path(&data);
        if let Some(parent) = app_desktop_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建应用目录失败：{e}"))?;
        }
        let app_desktop = format!(
            "[Desktop Entry]\nType=Application\nName=SheetCraft\nComment=跨平台离线表格处理工具\nExec=\"{exe_str}\" --pick-action %F\nIcon=cn.zaneyork.sheetcraft\nTerminal=false\nCategories=Office;Spreadsheet;Utility;\nMimeType={MIME_TYPES}\n"
        );
        fs::write(&app_desktop_path, app_desktop)
            .map_err(|e| format!("写入 .desktop 文件失败：{e}"))?;

        Ok(status())
    }

    pub fn uninstall() -> Result<ContextMenuStatus, String> {
        let data = data_home()?;
        let _ = fs::remove_file(kde6_menu_path(&data));
        let _ = fs::remove_file(kde5_menu_path(&data));
        let _ = fs::remove_dir_all(nautilus_dir(&data));
        let _ = fs::remove_file(desktop_app_path(&data));
        Ok(status())
    }
}

// ============================================================================
// macOS: Finder Quick Action bundle in ~/Library/Services/用 SheetCraft 处理.workflow
//        (single entry in Finder right-click -> 快速操作, opens 6-module quick picker)
// ============================================================================
#[cfg(target_os = "macos")]
mod imp {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    fn workflow_dir() -> Result<PathBuf, String> {
        let home = std::env::var("HOME").map_err(|_| "无法获取用户 HOME 目录".to_string())?;
        Ok(PathBuf::from(home)
            .join("Library/Services")
            .join(format!("{CONTEXT_MENU_LABEL}.workflow")))
    }

    fn xml_escape(s: &str) -> String {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
    }

    fn resolve_launch_command() -> Result<String, String> {
        let exe = std::env::current_exe()
            .map_err(|e| format!("无法获取当前程序路径：{e}"))?;
        // If running inside SheetCraft.app/Contents/MacOS/sheet-craft, use `open -a <app_bundle>`
        if let Some(macos_dir) = exe.parent() {
            if macos_dir.file_name().and_then(|n| n.to_str()) == Some("MacOS") {
                if let Some(contents_dir) = macos_dir.parent() {
                    if let Some(app_bundle) = contents_dir.parent() {
                        if app_bundle
                            .extension()
                            .and_then(|e| e.to_str())
                            .map(|e| e.eq_ignore_ascii_case("app"))
                            .unwrap_or(false)
                        {
                            let bundle_escaped =
                                app_bundle.to_string_lossy().replace('\'', "'\\''");
                            return Ok(format!(
                                "open -a '{bundle_escaped}' --args --pick-action \"$@\""
                            ));
                        }
                    }
                }
            }
        }
        let exe_escaped = exe.to_string_lossy().replace('\'', "'\\''");
        Ok(format!("'{exe_escaped}' --pick-action \"$@\" >/dev/null 2>&1 &"))
    }

    pub fn status() -> ContextMenuStatus {
        let installed = workflow_dir().map(|d| d.exists()).unwrap_or(false);
        ContextMenuStatus {
            supported: true,
            installed,
            platform: "macos".to_string(),
            menu_entry_label: CONTEXT_MENU_LABEL.to_string(),
            sub_items: sub_item_labels(),
            detail: "在 ~/Library/Services 注册访达「快速操作 → 用 SheetCraft 处理」（单一入口），选中一个或多个表格文件右键即可唤起 6 大功能快捷菜单；同时支持访达「打开方式」。".to_string(),
        }
    }

    pub fn install() -> Result<ContextMenuStatus, String> {
        let wf_dir = workflow_dir()?;
        let contents_dir = wf_dir.join("Contents");
        fs::create_dir_all(&contents_dir)
            .map_err(|e| format!("创建快速操作目录失败：{e}"))?;

        let launch_cmd = resolve_launch_command()?;
        let launch_cmd_xml = xml_escape(&launch_cmd);
        let menu_label_xml = xml_escape(CONTEXT_MENU_LABEL);

        let info_plist = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>NSServices</key>
	<array>
		<dict>
			<key>NSBackgroundColorName</key>
			<string>background</string>
			<key>NSIconName</key>
			<string>NSActionTemplate</string>
			<key>NSMenuItem</key>
			<dict>
				<key>default</key>
				<string>{menu_label_xml}</string>
			</dict>
			<key>NSMessage</key>
			<string>runWorkflowAsService</string>
			<key>NSSendFileTypes</key>
			<array>
				<string>public.item</string>
			</array>
		</dict>
	</array>
</dict>
</plist>
"#
        );

        let document_wflow = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>AMApplicationBuild</key>
	<string>523</string>
	<key>AMApplicationVersion</key>
	<string>2.10</string>
	<key>AMDocumentVersion</key>
	<string>2</string>
	<key>actions</key>
	<array>
		<dict>
			<key>action</key>
			<dict>
				<key>AMAccepts</key>
				<dict>
					<key>Container</key>
					<string>List</string>
					<key>Optional</key>
					<true/>
					<key>Types</key>
					<array>
						<string>com.apple.cocoa.string</string>
					</array>
				</dict>
				<key>AMActionVersion</key>
				<string>2.0.3</string>
				<key>AMApplication</key>
				<array>
					<string>Automator</string>
				</array>
				<key>AMParameterProperties</key>
				<dict>
					<key>COMMAND_STRING</key>
					<dict/>
					<key>CheckedForUserDefaultShell</key>
					<dict/>
					<key>inputMethod</key>
					<dict/>
					<key>shell</key>
					<dict/>
					<key>source</key>
					<dict/>
				</dict>
				<key>AMProvides</key>
				<dict>
					<key>Container</key>
					<string>List</string>
					<key>Types</key>
					<array>
						<string>com.apple.cocoa.string</string>
					</array>
				</dict>
				<key>ActionBundlePath</key>
				<string>/System/Library/Automator/Run Shell Script.action</string>
				<key>ActionName</key>
				<string>Run Shell Script</string>
				<key>ActionParameters</key>
				<dict>
					<key>COMMAND_STRING</key>
					<string>{launch_cmd_xml}</string>
					<key>CheckedForUserDefaultShell</key>
					<true/>
					<key>inputMethod</key>
					<integer>1</integer>
					<key>shell</key>
					<string>/bin/zsh</string>
					<key>source</key>
					<string></string>
				</dict>
				<key>BundleIdentifier</key>
				<string>com.apple.RunShellScript</string>
				<key>CFBundleVersion</key>
				<string>2.0.3</string>
				<key>CanShowSelectedItemsWhenRun</key>
				<false/>
				<key>CanShowWhenRun</key>
				<true/>
				<key>Category</key>
				<array>
					<string>AMCategoryUtilities</string>
				</array>
				<key>Class Name</key>
				<string>RunShellScriptAction</string>
				<key>InputUUID</key>
				<string>B6C8D3E1-2B7C-4F5B-8B70-1E92A481E101</string>
				<key>Keywords</key>
				<array>
					<string>Shell</string>
					<string>Script</string>
					<string>Command</string>
				</array>
				<key>OutputUUID</key>
				<string>A4D9F2C0-6E1A-4D2B-9A31-7F83B192D202</string>
				<key>UUID</key>
				<string>D1E2F3A4-5B6C-47D8-9E0F-123456789ABC</string>
				<key>UnlocalizedApplications</key>
				<array>
					<string>Automator</string>
				</array>
			</dict>
		</dict>
	</array>
	<key>connectors</key>
	<dict/>
	<key>workflowMetaData</key>
	<dict>
		<key>applicationBundleID</key>
		<string>com.apple.finder</string>
		<key>applicationBundleIDsByPath</key>
		<dict>
			<key>/System/Library/CoreServices/Finder.app</key>
			<string>com.apple.finder</string>
		</dict>
		<key>applicationPath</key>
		<string>/System/Library/CoreServices/Finder.app</string>
		<key>applicationPaths</key>
		<array>
			<string>/System/Library/CoreServices/Finder.app</string>
		</array>
		<key>inputTypeIdentifier</key>
		<string>com.apple.Automator.fileSystemObject</string>
		<key>outputTypeIdentifier</key>
		<string>com.apple.Automator.nothing</string>
		<key>presentationMode</key>
		<integer>15</integer>
		<key>processesInput</key>
		<integer>0</integer>
		<key>serviceApplicationBundleID</key>
		<string>com.apple.finder</string>
		<key>serviceApplicationPath</key>
		<string>/System/Library/CoreServices/Finder.app</string>
		<key>serviceInputTypeIdentifier</key>
		<string>com.apple.Automator.fileSystemObject</string>
		<key>serviceOutputTypeIdentifier</key>
		<string>com.apple.Automator.nothing</string>
		<key>serviceProcessesInput</key>
		<integer>0</integer>
		<key>workflowTypeIdentifier</key>
		<string>com.apple.Automator.servicesMenu</string>
	</dict>
</dict>
</plist>
"#
        );

        fs::write(contents_dir.join("Info.plist"), info_plist)
            .map_err(|e| format!("写入 Info.plist 失败：{e}"))?;
        fs::write(contents_dir.join("document.wflow"), document_wflow)
            .map_err(|e| format!("写入 document.wflow 失败：{e}"))?;

        // Refresh macOS Services cache (best-effort)
        let _ = std::process::Command::new("/System/Library/CoreServices/pbs")
            .arg("-update")
            .status();

        Ok(status())
    }

    pub fn uninstall() -> Result<ContextMenuStatus, String> {
        let wf_dir = workflow_dir()?;
        if wf_dir.exists() {
            fs::remove_dir_all(&wf_dir)
                .map_err(|e| format!("移除访达快速操作失败：{e}"))?;
        }
        let _ = std::process::Command::new("/System/Library/CoreServices/pbs")
            .arg("-update")
            .status();
        Ok(status())
    }
}

// ============================================================================
// Mobile (Android / iOS): Uses system Intent filters / Share sheet instead
// ============================================================================
#[cfg(any(target_os = "android", target_os = "ios"))]
mod imp {
    use super::*;

    pub fn status() -> ContextMenuStatus {
        ContextMenuStatus {
            supported: false,
            installed: false,
            platform: std::env::consts::OS.to_string(),
            menu_entry_label: CONTEXT_MENU_LABEL.to_string(),
            sub_items: sub_item_labels(),
            detail: "移动端已通过系统 Intent（打开方式 / 分享给 SheetCraft）自动集成，无需手动注册。".to_string(),
        }
    }

    pub fn install() -> Result<ContextMenuStatus, String> {
        Err("当前移动平台无需手动注册桌面右键菜单".to_string())
    }

    pub fn uninstall() -> Result<ContextMenuStatus, String> {
        Err("当前移动平台无需卸载桌面右键菜单".to_string())
    }
}

pub fn get_context_menu_status() -> ContextMenuStatus {
    imp::status()
}

pub fn install_context_menu() -> Result<ContextMenuStatus, String> {
    imp::install()
}

pub fn uninstall_context_menu() -> Result<ContextMenuStatus, String> {
    imp::uninstall()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_context_menu_cli_arguments() {
        let parsed = parse_launch_args(vec![
            "sheet-craft".into(),
            "--module".into(),
            "clean".into(),
            "/tmp/data.xlsx".into(),
        ])
        .unwrap();
        assert_eq!(parsed.module.as_deref(), Some("clean"));
        assert!(!parsed.pick_action);
        assert_eq!(parsed.files, vec!["/tmp/data.xlsx"]);

        let multi = parse_launch_args(vec![
            "sheet-craft".into(),
            "-psn_0_12345".into(),
            "--pick-action".into(),
            "file:///tmp/%E6%B5%8B%E8%AF%95.xlsx".into(),
            "/tmp/b.csv".into(),
        ])
        .unwrap();
        assert_eq!(multi.module, None);
        assert!(multi.pick_action);
        assert_eq!(multi.files, vec!["/tmp/测试.xlsx", "/tmp/b.csv"]);

        assert!(parse_launch_args(vec!["sheet-craft".into(), "-psn_0_1".into()]).is_none());
    }
}
