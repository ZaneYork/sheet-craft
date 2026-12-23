use std::fs;
use std::path::{Path, PathBuf};

use chrono::Local;
use serde::Deserialize;
use sheet_core::io::writer::sanitize_filename;
use sheet_core::{
    ConvertConfig, ConvertPreviewResult, InputOptions, MergeConfig, MergeInspection,
    MergeInputItem, SplitConfig, SplitDryRunResult, SplitPreviewResult, TaskResult, dry_run_split,
    execute_convert, execute_merge, execute_split, inspect_and_preview_merge, preview_convert,
    preview_split,
};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::platform::{extract_uri_display_name, open_readable_file};
use crate::state::AppState;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeSourceDto {
    pub path: String,
    pub display_name: Option<String>,
    pub options: Option<InputOptions>,
    pub selected_sheets: Option<Vec<String>>,
}

pub(crate) fn resolve_output_dir(
    app: &AppHandle,
    custom_output_dir: Option<&str>,
    reference_source: &str,
    suffix: &str,
) -> Result<PathBuf, String> {
    let ts = Local::now().format("%Y%m%d_%H%M%S").to_string();

    if let Some(custom) = custom_output_dir.filter(|s| !s.trim().is_empty()) {
        let p = PathBuf::from(custom);
        fs::create_dir_all(&p).map_err(|e| format!("无法创建输出目录：{e}"))?;
        return Ok(p);
    }

    let clean_name = if reference_source.contains("://") {
        extract_uri_display_name(reference_source)
    } else {
        reference_source.to_string()
    };

    let stem = Path::new(&clean_name)
        .file_stem()
        .map(|s| sanitize_filename(&s.to_string_lossy()))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "SheetCraft".to_string());
    let folder_name = format!("{stem}_{suffix}_{ts}");

    #[cfg(not(target_os = "android"))]
    {
        if !reference_source.contains("://") {
            if let Some(parent) = Path::new(reference_source).parent() {
                if !parent.as_os_str().is_empty() && parent.exists() {
                    let target = parent.join(&folder_name);
                    fs::create_dir_all(&target).map_err(|e| format!("无法创建输出目录：{e}"))?;
                    return Ok(target);
                }
            }
        }
    }

    let base = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("无法获取缓存输出目录：{e}"))?;
    let target = base.join("exports").join(&folder_name);
    fs::create_dir_all(&target).map_err(|e| format!("无法创建输出目录：{e}"))?;
    Ok(target)
}

#[tauri::command]
pub async fn dry_run_split_cmd(
    app: AppHandle,
    path: String,
    display_name: Option<String>,
    input_options: Option<InputOptions>,
    config: SplitConfig,
) -> Result<SplitDryRunResult, String> {
    let opts = input_options.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        let (file, name, _) = open_readable_file(&app, &path, display_name.as_deref())?;
        dry_run_split(file, &name, &opts, &config, None).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("预演任务异常：{e}"))?
}

#[tauri::command]
pub async fn preview_split_cmd(
    app: AppHandle,
    path: String,
    display_name: Option<String>,
    input_options: Option<InputOptions>,
    config: SplitConfig,
    max_groups: Option<usize>,
    rows_per_group: Option<usize>,
) -> Result<SplitPreviewResult, String> {
    let opts = input_options.unwrap_or_default();
    let g_cap = max_groups.unwrap_or(12);
    let r_cap = rows_per_group.unwrap_or(20);
    tauri::async_runtime::spawn_blocking(move || {
        let (file, name, _) = open_readable_file(&app, &path, display_name.as_deref())?;
        preview_split(file, &name, &opts, &config, g_cap, r_cap, None).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("拆分预览任务异常：{e}"))?
}

#[tauri::command]
pub async fn execute_split_cmd(
    app: AppHandle,
    state: State<'_, AppState>,
    task_id: String,
    path: String,
    display_name: Option<String>,
    input_options: Option<InputOptions>,
    config: SplitConfig,
    output_dir: Option<String>,
) -> Result<TaskResult, String> {
    let opts = input_options.unwrap_or_default();
    let cancel_token = state.register_task(&task_id);
    let tid = task_id.clone();
    let app_clone = app.clone();

    let result = tauri::async_runtime::spawn_blocking(move || {
        let (file, name, _) = open_readable_file(&app_clone, &path, display_name.as_deref())?;
        let out_dir = resolve_output_dir(&app_clone, output_dir.as_deref(), &path, "拆分")?;
        execute_split(
            file,
            &name,
            &opts,
            &config,
            &out_dir,
            &tid,
            Some(&cancel_token),
            |progress| {
                let _ = app_clone.emit("task-progress", progress);
            },
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("拆分任务异常：{e}"))?;

    state.remove_task(&task_id);
    result
}

#[tauri::command]
pub async fn inspect_merge_cmd(
    app: AppHandle,
    sources: Vec<MergeSourceDto>,
    config: MergeConfig,
    preview_limit: Option<usize>,
) -> Result<MergeInspection, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut items = Vec::with_capacity(sources.len());
        for src in sources {
            let (file, name, _) =
                open_readable_file(&app, &src.path, src.display_name.as_deref())?;
            items.push(MergeInputItem {
                reader: file,
                file_name: name,
                options: src.options.unwrap_or_default(),
                selected_sheets: src.selected_sheets,
            });
        }
        inspect_and_preview_merge(items, &config, preview_limit.unwrap_or(50))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("表头体检任务异常：{e}"))?
}

#[tauri::command]
pub async fn execute_merge_cmd(
    app: AppHandle,
    state: State<'_, AppState>,
    task_id: String,
    sources: Vec<MergeSourceDto>,
    config: MergeConfig,
    output_dir: Option<String>,
) -> Result<TaskResult, String> {
    let cancel_token = state.register_task(&task_id);
    let tid = task_id.clone();
    let app_clone = app.clone();

    let result = tauri::async_runtime::spawn_blocking(move || {
        let first_path = sources
            .first()
            .map(|s| s.path.clone())
            .unwrap_or_else(|| "合并结果".to_string());
        let mut items = Vec::with_capacity(sources.len());
        for src in sources {
            let (file, name, _) =
                open_readable_file(&app_clone, &src.path, src.display_name.as_deref())?;
            items.push(MergeInputItem {
                reader: file,
                file_name: name,
                options: src.options.unwrap_or_default(),
                selected_sheets: src.selected_sheets,
            });
        }
        let out_dir = resolve_output_dir(&app_clone, output_dir.as_deref(), &first_path, "合并")?;
        execute_merge(
            items,
            &config,
            &out_dir,
            &tid,
            Some(&cancel_token),
            |progress| {
                let _ = app_clone.emit("task-progress", progress);
            },
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("合并任务异常：{e}"))?;

    state.remove_task(&task_id);
    result
}

#[tauri::command]
pub async fn preview_convert_cmd(
    app: AppHandle,
    path: String,
    display_name: Option<String>,
    input_options: Option<InputOptions>,
    config: ConvertConfig,
    row_limit: Option<usize>,
) -> Result<ConvertPreviewResult, String> {
    let opts = input_options.unwrap_or_default();
    let cap = row_limit.unwrap_or(50);
    tauri::async_runtime::spawn_blocking(move || {
        let (file, name, _) = open_readable_file(&app, &path, display_name.as_deref())?;
        preview_convert(file, &name, &opts, &config, cap).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("转换预览任务异常：{e}"))?
}

#[tauri::command]
pub async fn execute_convert_cmd(
    app: AppHandle,
    state: State<'_, AppState>,
    task_id: String,
    path: String,
    display_name: Option<String>,
    input_options: Option<InputOptions>,
    config: ConvertConfig,
    output_dir: Option<String>,
) -> Result<TaskResult, String> {
    let opts = input_options.unwrap_or_default();
    let cancel_token = state.register_task(&task_id);
    let tid = task_id.clone();
    let app_clone = app.clone();

    let result = tauri::async_runtime::spawn_blocking(move || {
        let (file, name, _) = open_readable_file(&app_clone, &path, display_name.as_deref())?;
        let out_dir = resolve_output_dir(&app_clone, output_dir.as_deref(), &path, "转换")?;
        execute_convert(
            file,
            &name,
            &opts,
            &config,
            &out_dir,
            &tid,
            Some(&cancel_token),
            |progress| {
                let _ = app_clone.emit("task-progress", progress);
            },
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("转换任务异常：{e}"))?;

    state.remove_task(&task_id);
    result
}

#[tauri::command]
pub fn open_output_location(app: AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;

    let p = Path::new(&path);
    if p.is_file() {
        app.opener()
            .reveal_item_in_dir(p)
            .or_else(|_| {
                if let Some(parent) = p.parent() {
                    app.opener()
                        .open_path(parent.to_string_lossy().into_owned(), None::<&str>)
                } else {
                    app.opener().open_path(path.clone(), None::<&str>)
                }
            })
            .map_err(|e| format!("无法打开输出位置：{e}"))
    } else {
        app.opener()
            .open_path(path, None::<&str>)
            .map_err(|e| format!("无法打开输出文件夹：{e}"))
    }
}

/// Copy a generated file/ZIP to a user-selected target path or Android SAF URI.
#[tauri::command]
pub fn copy_output_file_to(
    app: AppHandle,
    source_path: String,
    target_path: String,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        use std::io::Write;
        use std::str::FromStr;
        use tauri_plugin_fs::{FilePath, FsExt, OpenOptions};

        let bytes = fs::read(&source_path).map_err(|e| format!("读取导出文件失败：{e}"))?;
        let fp = FilePath::from_str(&target_path)
            .map_err(|e| format!("无效的目标路径：{e}"))?;
        let mut opts = OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        let mut out = app
            .fs()
            .open(fp, opts)
            .map_err(|e| format!("无法打开目标保存位置：{e}"))?;
        out.write_all(&bytes)
            .map_err(|e| format!("写入目标文件失败：{e}"))?;
        Ok(())
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        fs::copy(&source_path, &target_path).map_err(|e| format!("另存为失败：{e}"))?;
        Ok(())
    }
}

/// Open an external http/https URL in the system default browser (Desktop & Android).
#[tauri::command]
pub fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;

    let trimmed = url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("仅允许打开 http/https 链接".to_string());
    }
    app.opener()
        .open_url(trimmed, None::<&str>)
        .map_err(|e| format!("无法打开浏览器链接：{e}"))
}
