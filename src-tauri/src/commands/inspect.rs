use std::fs;
use std::path::PathBuf;

use sheet_core::{InputOptions, PresetItem, TablePreview, preview_source};
use tauri::{AppHandle, Manager, State};

use crate::platform::{PlatformInfo, current_platform_info, open_readable_file};
use crate::state::AppState;

#[tauri::command]
pub fn get_platform_info() -> PlatformInfo {
    current_platform_info()
}

#[tauri::command]
pub async fn preview_file(
    app: AppHandle,
    path: String,
    display_name: Option<String>,
    options: Option<InputOptions>,
) -> Result<TablePreview, String> {
    let opts = options.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        let (file, name, size) = open_readable_file(&app, &path, display_name.as_deref())?;
        preview_source(file, &name, size, &opts).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("后台预览任务异常：{e}"))?
}

#[tauri::command]
pub fn cancel_task(state: State<'_, AppState>, task_id: String) -> bool {
    state.cancel_task(&task_id)
}

fn presets_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录：{e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建应用数据目录：{e}"))?;
    Ok(dir.join("presets.json"))
}

#[tauri::command]
pub fn list_presets(app: AppHandle) -> Result<Vec<PresetItem>, String> {
    let path = presets_file_path(&app)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("读取预设失败：{e}"))?;
    serde_json::from_str(&raw).map_err(|e| format!("解析预设数据失败：{e}"))
}

#[tauri::command]
pub fn save_preset(app: AppHandle, preset: PresetItem) -> Result<Vec<PresetItem>, String> {
    let path = presets_file_path(&app)?;
    let mut presets = list_presets(app)?;
    if let Some(existing) = presets.iter_mut().find(|p| p.id == preset.id) {
        *existing = preset;
    } else {
        presets.insert(0, preset);
    }
    let serialized =
        serde_json::to_string_pretty(&presets).map_err(|e| format!("序列化预设失败：{e}"))?;
    fs::write(&path, serialized).map_err(|e| format!("保存预设失败：{e}"))?;
    Ok(presets)
}

#[tauri::command]
pub fn delete_preset(app: AppHandle, id: String) -> Result<Vec<PresetItem>, String> {
    let path = presets_file_path(&app)?;
    let mut presets = list_presets(app)?;
    presets.retain(|p| p.id != id);
    let serialized =
        serde_json::to_string_pretty(&presets).map_err(|e| format!("序列化预设失败：{e}"))?;
    fs::write(&path, serialized).map_err(|e| format!("删除预设失败：{e}"))?;
    Ok(presets)
}

#[tauri::command]
pub fn export_presets_to_path(app: AppHandle, target_path: String) -> Result<usize, String> {
    let presets = list_presets(app)?;
    let count = presets.len();
    let serialized =
        serde_json::to_string_pretty(&presets).map_err(|e| format!("序列化预设失败：{e}"))?;
    fs::write(&target_path, serialized).map_err(|e| format!("导出预设文件失败：{e}"))?;
    Ok(count)
}

#[tauri::command]
pub fn import_presets_from_path(
    app: AppHandle,
    source_path: String,
) -> Result<Vec<PresetItem>, String> {
    let raw = fs::read_to_string(&source_path).map_err(|e| format!("读取预设文件失败：{e}"))?;
    let imported: Vec<PresetItem> =
        serde_json::from_str(&raw).map_err(|e| format!("预设 JSON 格式无效：{e}"))?;

    let path = presets_file_path(&app)?;
    let mut current = list_presets(app)?;
    for item in imported {
        if let Some(existing) = current.iter_mut().find(|p| p.id == item.id) {
            *existing = item;
        } else {
            current.insert(0, item);
        }
    }
    let serialized =
        serde_json::to_string_pretty(&current).map_err(|e| format!("序列化预设失败：{e}"))?;
    fs::write(&path, serialized).map_err(|e| format!("写入预设失败：{e}"))?;
    Ok(current)
}
