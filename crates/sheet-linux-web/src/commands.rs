use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

use chrono::Local;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sheet_core::io::writer::sanitize_filename;
use sheet_core::{
    CleanConfig, CleanStep, ConvertConfig, InputOptions, MergeConfig, MergeInputItem, PresetItem,
    ReconcileConfig, SplitConfig, SummarizeConfig, ValidateConfig, ValidationExportMode,
    ValidationRule, dry_run_split, execute_clean, execute_convert, execute_merge, execute_reconcile,
    execute_split, execute_summarize, execute_validate, inspect_and_preview_merge, preview_clean,
    preview_convert, preview_reconcile, preview_source, preview_split, preview_summarize,
    preview_validate,
};

use crate::context_menu;
use crate::dialogs;
use crate::state::AppState;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformInfo {
    pub os: String,
    pub arch: String,
    pub is_mobile: bool,
    pub supports_drag_drop: bool,
    pub default_zip_multi_file: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MergeSourceDto {
    path: String,
    display_name: Option<String>,
    options: Option<InputOptions>,
    selected_sheets: Option<Vec<String>>,
}

fn app_data_dir() -> Result<PathBuf, String> {
    let base = if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
        if !xdg.trim().is_empty() {
            PathBuf::from(xdg)
        } else {
            home_dir()?.join(".local/share")
        }
    } else {
        home_dir()?.join(".local/share")
    };
    let dir = base.join("cn.zaneyork.sheetcraft");
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建应用数据目录：{e}"))?;
    Ok(dir)
}

fn app_cache_dir() -> Result<PathBuf, String> {
    let base = if let Ok(xdg) = std::env::var("XDG_CACHE_HOME") {
        if !xdg.trim().is_empty() {
            PathBuf::from(xdg)
        } else {
            home_dir()?.join(".cache")
        }
    } else {
        home_dir()?.join(".cache")
    };
    let dir = base.join("cn.zaneyork.sheetcraft");
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建缓存目录：{e}"))?;
    Ok(dir)
}

fn home_dir() -> Result<PathBuf, String> {
    std::env::var("HOME")
        .map(PathBuf::from)
        .map_err(|_| "无法获取用户 HOME 目录".to_string())
}

fn presets_file_path() -> Result<PathBuf, String> {
    Ok(app_data_dir()?.join("presets.json"))
}

fn read_presets() -> Result<Vec<PresetItem>, String> {
    let path = presets_file_path()?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("读取预设失败：{e}"))?;
    serde_json::from_str(&raw).map_err(|e| format!("解析预设数据失败：{e}"))
}

fn write_presets(presets: &[PresetItem]) -> Result<(), String> {
    let path = presets_file_path()?;
    let serialized =
        serde_json::to_string_pretty(presets).map_err(|e| format!("序列化预设失败：{e}"))?;
    fs::write(&path, serialized).map_err(|e| format!("保存预设失败：{e}"))
}

fn open_readable_file(
    path_str: &str,
    fallback_name: Option<&str>,
) -> Result<(File, String, u64), String> {
    let path = Path::new(path_str);
    let file = File::open(path).map_err(|e| format!("无法打开文件 {path_str}: {e}"))?;
    let size = file.metadata().map(|m| m.len()).unwrap_or(0);
    let name = fallback_name
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .or_else(|| path.file_name().map(|s| s.to_string_lossy().into_owned()))
        .unwrap_or_else(|| "表格文件".to_string());
    Ok((file, name, size))
}

fn is_temp_upload_path(p: &Path) -> bool {
    let tmp = std::env::temp_dir().join("sheetcraft-uploads");
    p.starts_with(&tmp)
}

fn resolve_output_dir(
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

    let stem = Path::new(reference_source)
        .file_stem()
        .map(|s| sanitize_filename(&s.to_string_lossy()))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "SheetCraft".to_string());
    let folder_name = format!("{stem}_{suffix}_{ts}");

    let ref_path = Path::new(reference_source);
    if !is_temp_upload_path(ref_path) {
        if let Some(parent) = ref_path.parent() {
            if !parent.as_os_str().is_empty() && parent.exists() {
                let target = parent.join(&folder_name);
                if fs::create_dir_all(&target).is_ok() {
                    return Ok(target);
                }
            }
        }
    }

    let base = home_dir()
        .map(|h| {
            let downloads = h.join("Downloads");
            if downloads.is_dir() {
                downloads
            } else {
                h
            }
        })
        .or_else(|_| app_cache_dir())?;
    let target = base.join("SheetCraft_Exports").join(&folder_name);
    fs::create_dir_all(&target).map_err(|e| format!("无法创建输出目录：{e}"))?;
    Ok(target)
}

fn parse_args<T: for<'de> Deserialize<'de>>(body: Value) -> Result<T, String> {
    serde_json::from_value(body).map_err(|e| format!("参数解析失败：{e}"))
}

fn to_json<T: Serialize>(val: T) -> Result<Value, String> {
    serde_json::to_value(val).map_err(|e| format!("结果序列化失败：{e}"))
}

fn open_with_system(target: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let cmd = "open";
    #[cfg(not(target_os = "macos"))]
    let cmd = "xdg-open";

    Command::new(cmd)
        .arg(target)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("无法调用 {cmd} 打开 {target}：{e}"))
}

pub fn dispatch(command: &str, body: Value, state: &Arc<AppState>) -> Result<Value, String> {
    match command {
        "get_platform_info" => to_json(PlatformInfo {
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            is_mobile: false,
            supports_drag_drop: true,
            default_zip_multi_file: false,
        }),
        "take_pending_launch_action" => to_json(state.take_launch_action()),
        "get_context_menu_status" => to_json(context_menu::get_context_menu_status()),
        "install_context_menu" => to_json(context_menu::install_context_menu()?),
        "uninstall_context_menu" => to_json(context_menu::uninstall_context_menu()?),
        "cancel_task" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                task_id: String,
            }
            let args: Args = parse_args(body)?;
            to_json(state.cancel_task(&args.task_id))
        }
        "list_presets" => to_json(read_presets()?),
        "save_preset" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                preset: PresetItem,
            }
            let args: Args = parse_args(body)?;
            let mut presets = read_presets()?;
            if let Some(existing) = presets.iter_mut().find(|p| p.id == args.preset.id) {
                *existing = args.preset;
            } else {
                presets.insert(0, args.preset);
            }
            write_presets(&presets)?;
            to_json(presets)
        }
        "delete_preset" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                id: String,
            }
            let args: Args = parse_args(body)?;
            let mut presets = read_presets()?;
            presets.retain(|p| p.id != args.id);
            write_presets(&presets)?;
            to_json(presets)
        }
        "export_presets_to_path" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                target_path: String,
            }
            let args: Args = parse_args(body)?;
            let presets = read_presets()?;
            let count = presets.len();
            let serialized = serde_json::to_string_pretty(&presets)
                .map_err(|e| format!("序列化预设失败：{e}"))?;
            fs::write(&args.target_path, serialized)
                .map_err(|e| format!("导出预设文件失败：{e}"))?;
            to_json(count)
        }
        "import_presets_from_path" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                source_path: String,
            }
            let args: Args = parse_args(body)?;
            let raw = fs::read_to_string(&args.source_path)
                .map_err(|e| format!("读取预设文件失败：{e}"))?;
            let imported: Vec<PresetItem> =
                serde_json::from_str(&raw).map_err(|e| format!("预设 JSON 格式无效：{e}"))?;
            let mut current = read_presets()?;
            for item in imported {
                if let Some(existing) = current.iter_mut().find(|p| p.id == item.id) {
                    *existing = item;
                } else {
                    current.insert(0, item);
                }
            }
            write_presets(&current)?;
            to_json(current)
        }
        "preview_file" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                path: String,
                display_name: Option<String>,
                options: Option<InputOptions>,
            }
            let args: Args = parse_args(body)?;
            let opts = args.options.unwrap_or_default();
            let (file, name, size) = open_readable_file(&args.path, args.display_name.as_deref())?;
            let preview = preview_source(file, &name, size, &opts).map_err(|e| e.to_string())?;
            to_json(preview)
        }
        "dry_run_split_cmd" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                path: String,
                display_name: Option<String>,
                input_options: Option<InputOptions>,
                config: SplitConfig,
            }
            let args: Args = parse_args(body)?;
            let opts = args.input_options.unwrap_or_default();
            let (file, name, _) = open_readable_file(&args.path, args.display_name.as_deref())?;
            let res = dry_run_split(file, &name, &opts, &args.config, None)
                .map_err(|e| e.to_string())?;
            to_json(res)
        }
        "preview_split_cmd" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                path: String,
                display_name: Option<String>,
                input_options: Option<InputOptions>,
                config: SplitConfig,
                max_groups: Option<usize>,
                rows_per_group: Option<usize>,
            }
            let args: Args = parse_args(body)?;
            let opts = args.input_options.unwrap_or_default();
            let (file, name, _) = open_readable_file(&args.path, args.display_name.as_deref())?;
            let res = preview_split(
                file,
                &name,
                &opts,
                &args.config,
                args.max_groups.unwrap_or(12),
                args.rows_per_group.unwrap_or(20),
                None,
            )
            .map_err(|e| e.to_string())?;
            to_json(res)
        }
        "execute_split_cmd" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                task_id: String,
                path: String,
                display_name: Option<String>,
                input_options: Option<InputOptions>,
                config: SplitConfig,
                output_dir: Option<String>,
            }
            let args: Args = parse_args(body)?;
            let opts = args.input_options.unwrap_or_default();
            let cancel = state.register_task(&args.task_id);
            let res = (|| {
                let (file, name, _) = open_readable_file(&args.path, args.display_name.as_deref())?;
                let out_dir = resolve_output_dir(args.output_dir.as_deref(), &args.path, "拆分")?;
                execute_split(
                    file,
                    &name,
                    &opts,
                    &args.config,
                    &out_dir,
                    &args.task_id,
                    Some(&cancel),
                    |progress| {
                        if let Ok(json_str) = serde_json::to_string(&progress) {
                            state.emit_sse("task-progress", &json_str);
                        }
                    },
                )
                .map_err(|e| e.to_string())
            })();
            state.remove_task(&args.task_id);
            to_json(res?)
        }
        "inspect_merge_cmd" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                sources: Vec<MergeSourceDto>,
                config: MergeConfig,
                preview_limit: Option<usize>,
            }
            let args: Args = parse_args(body)?;
            let mut items = Vec::with_capacity(args.sources.len());
            for src in args.sources {
                let (file, name, _) = open_readable_file(&src.path, src.display_name.as_deref())?;
                items.push(MergeInputItem {
                    reader: file,
                    file_name: name,
                    options: src.options.unwrap_or_default(),
                    selected_sheets: src.selected_sheets,
                });
            }
            let inspection =
                inspect_and_preview_merge(items, &args.config, args.preview_limit.unwrap_or(50))
                    .map_err(|e| e.to_string())?;
            to_json(inspection)
        }
        "execute_merge_cmd" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                task_id: String,
                sources: Vec<MergeSourceDto>,
                config: MergeConfig,
                output_dir: Option<String>,
            }
            let args: Args = parse_args(body)?;
            let cancel = state.register_task(&args.task_id);
            let res = (|| {
                let first_path = args
                    .sources
                    .first()
                    .map(|s| s.path.clone())
                    .unwrap_or_else(|| "合并结果".to_string());
                let mut items = Vec::with_capacity(args.sources.len());
                for src in args.sources {
                    let (file, name, _) =
                        open_readable_file(&src.path, src.display_name.as_deref())?;
                    items.push(MergeInputItem {
                        reader: file,
                        file_name: name,
                        options: src.options.unwrap_or_default(),
                        selected_sheets: src.selected_sheets,
                    });
                }
                let out_dir =
                    resolve_output_dir(args.output_dir.as_deref(), &first_path, "合并")?;
                execute_merge(
                    items,
                    &args.config,
                    &out_dir,
                    &args.task_id,
                    Some(&cancel),
                    |progress| {
                        if let Ok(json_str) = serde_json::to_string(&progress) {
                            state.emit_sse("task-progress", &json_str);
                        }
                    },
                )
                .map_err(|e| e.to_string())
            })();
            state.remove_task(&args.task_id);
            to_json(res?)
        }
        "preview_convert_cmd" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                path: String,
                display_name: Option<String>,
                input_options: Option<InputOptions>,
                config: ConvertConfig,
                row_limit: Option<usize>,
            }
            let args: Args = parse_args(body)?;
            let opts = args.input_options.unwrap_or_default();
            let (file, name, _) = open_readable_file(&args.path, args.display_name.as_deref())?;
            let res = preview_convert(file, &name, &opts, &args.config, args.row_limit.unwrap_or(50))
                .map_err(|e| e.to_string())?;
            to_json(res)
        }
        "execute_convert_cmd" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                task_id: String,
                path: String,
                display_name: Option<String>,
                input_options: Option<InputOptions>,
                config: ConvertConfig,
                output_dir: Option<String>,
            }
            let args: Args = parse_args(body)?;
            let opts = args.input_options.unwrap_or_default();
            let cancel = state.register_task(&args.task_id);
            let res = (|| {
                let (file, name, _) = open_readable_file(&args.path, args.display_name.as_deref())?;
                let out_dir = resolve_output_dir(args.output_dir.as_deref(), &args.path, "转换")?;
                execute_convert(
                    file,
                    &name,
                    &opts,
                    &args.config,
                    &out_dir,
                    &args.task_id,
                    Some(&cancel),
                    |progress| {
                        if let Ok(json_str) = serde_json::to_string(&progress) {
                            state.emit_sse("task-progress", &json_str);
                        }
                    },
                )
                .map_err(|e| e.to_string())
            })();
            state.remove_task(&args.task_id);
            to_json(res?)
        }
        "preview_clean_cmd" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                path: String,
                display_name: Option<String>,
                input_options: Option<InputOptions>,
                steps: Vec<CleanStep>,
                limit: Option<usize>,
            }
            let args: Args = parse_args(body)?;
            let opts = args.input_options.unwrap_or_default();
            let (file, name, _) = open_readable_file(&args.path, args.display_name.as_deref())?;
            let res = preview_clean(file, &name, &opts, &args.steps, args.limit.unwrap_or(150))
                .map_err(|e| e.to_string())?;
            to_json(res)
        }
        "execute_clean_cmd" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                task_id: String,
                path: String,
                display_name: Option<String>,
                input_options: Option<InputOptions>,
                config: CleanConfig,
                output_dir: Option<String>,
            }
            let args: Args = parse_args(body)?;
            let opts = args.input_options.unwrap_or_default();
            let cancel = state.register_task(&args.task_id);
            let res = (|| {
                let (file, name, _) = open_readable_file(&args.path, args.display_name.as_deref())?;
                let out_dir = resolve_output_dir(args.output_dir.as_deref(), &args.path, "清洗")?;
                execute_clean(
                    file,
                    &name,
                    &opts,
                    &args.config,
                    &out_dir,
                    &args.task_id,
                    Some(&cancel),
                    |progress| {
                        if let Ok(json_str) = serde_json::to_string(&progress) {
                            state.emit_sse("task-progress", &json_str);
                        }
                    },
                )
                .map_err(|e| e.to_string())
            })();
            state.remove_task(&args.task_id);
            to_json(res?)
        }
        "preview_reconcile_cmd" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                main_path: String,
                main_display_name: Option<String>,
                main_options: Option<InputOptions>,
                secondary_path: String,
                secondary_display_name: Option<String>,
                secondary_options: Option<InputOptions>,
                config: ReconcileConfig,
                limit: Option<usize>,
            }
            let args: Args = parse_args(body)?;
            let m_opts = args.main_options.unwrap_or_default();
            let s_opts = args.secondary_options.unwrap_or_default();
            let (m_file, m_name, _) =
                open_readable_file(&args.main_path, args.main_display_name.as_deref())?;
            let (s_file, s_name, _) =
                open_readable_file(&args.secondary_path, args.secondary_display_name.as_deref())?;
            let res = preview_reconcile(
                m_file,
                &m_name,
                &m_opts,
                s_file,
                &s_name,
                &s_opts,
                &args.config,
                args.limit.unwrap_or(100),
            )
            .map_err(|e| e.to_string())?;
            to_json(res)
        }
        "execute_reconcile_cmd" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                task_id: String,
                main_path: String,
                main_display_name: Option<String>,
                main_options: Option<InputOptions>,
                secondary_path: String,
                secondary_display_name: Option<String>,
                secondary_options: Option<InputOptions>,
                config: ReconcileConfig,
                output_dir: Option<String>,
            }
            let args: Args = parse_args(body)?;
            let m_opts = args.main_options.unwrap_or_default();
            let s_opts = args.secondary_options.unwrap_or_default();
            let cancel = state.register_task(&args.task_id);
            let res = (|| {
                let (m_file, m_name, _) =
                    open_readable_file(&args.main_path, args.main_display_name.as_deref())?;
                let (s_file, s_name, _) = open_readable_file(
                    &args.secondary_path,
                    args.secondary_display_name.as_deref(),
                )?;
                let out_dir =
                    resolve_output_dir(args.output_dir.as_deref(), &args.main_path, "核对")?;
                execute_reconcile(
                    m_file,
                    &m_name,
                    &m_opts,
                    s_file,
                    &s_name,
                    &s_opts,
                    &args.config,
                    &out_dir,
                    &args.task_id,
                    Some(&cancel),
                    |progress| {
                        if let Ok(json_str) = serde_json::to_string(&progress) {
                            state.emit_sse("task-progress", &json_str);
                        }
                    },
                )
                .map_err(|e| e.to_string())
            })();
            state.remove_task(&args.task_id);
            to_json(res?)
        }
        "preview_validate_cmd" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                path: String,
                display_name: Option<String>,
                input_options: Option<InputOptions>,
                rules: Vec<ValidationRule>,
                export_mode: Option<ValidationExportMode>,
                limit: Option<usize>,
            }
            let args: Args = parse_args(body)?;
            let opts = args.input_options.unwrap_or_default();
            let mode = args.export_mode.unwrap_or(ValidationExportMode::InvalidOnly);
            let (file, name, _) = open_readable_file(&args.path, args.display_name.as_deref())?;
            let res = preview_validate(
                file,
                &name,
                &opts,
                &args.rules,
                mode,
                args.limit.unwrap_or(100),
            )
            .map_err(|e| e.to_string())?;
            to_json(res)
        }
        "execute_validate_cmd" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                task_id: String,
                path: String,
                display_name: Option<String>,
                input_options: Option<InputOptions>,
                config: ValidateConfig,
                output_dir: Option<String>,
            }
            let args: Args = parse_args(body)?;
            let opts = args.input_options.unwrap_or_default();
            let cancel = state.register_task(&args.task_id);
            let res = (|| {
                let (file, name, _) = open_readable_file(&args.path, args.display_name.as_deref())?;
                let out_dir = resolve_output_dir(args.output_dir.as_deref(), &args.path, "校验")?;
                execute_validate(
                    file,
                    &name,
                    &opts,
                    &args.config,
                    &out_dir,
                    &args.task_id,
                    Some(&cancel),
                    |progress| {
                        if let Ok(json_str) = serde_json::to_string(&progress) {
                            state.emit_sse("task-progress", &json_str);
                        }
                    },
                )
                .map_err(|e| e.to_string())
            })();
            state.remove_task(&args.task_id);
            to_json(res?)
        }
        "preview_summarize_cmd" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                path: String,
                display_name: Option<String>,
                input_options: Option<InputOptions>,
                config: SummarizeConfig,
            }
            let args: Args = parse_args(body)?;
            let opts = args.input_options.unwrap_or_default();
            let (file, name, _) = open_readable_file(&args.path, args.display_name.as_deref())?;
            let res = preview_summarize(file, &name, &opts, &args.config)
                .map_err(|e| e.to_string())?;
            to_json(res)
        }
        "execute_summarize_cmd" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                task_id: String,
                path: String,
                display_name: Option<String>,
                input_options: Option<InputOptions>,
                config: SummarizeConfig,
                output_dir: Option<String>,
            }
            let args: Args = parse_args(body)?;
            let opts = args.input_options.unwrap_or_default();
            let cancel = state.register_task(&args.task_id);
            let res = (|| {
                let (file, name, _) = open_readable_file(&args.path, args.display_name.as_deref())?;
                let out_dir = resolve_output_dir(args.output_dir.as_deref(), &args.path, "汇总")?;
                execute_summarize(
                    file,
                    &name,
                    &opts,
                    &args.config,
                    &out_dir,
                    &args.task_id,
                    Some(&cancel),
                    |progress| {
                        if let Ok(json_str) = serde_json::to_string(&progress) {
                            state.emit_sse("task-progress", &json_str);
                        }
                    },
                )
                .map_err(|e| e.to_string())
            })();
            state.remove_task(&args.task_id);
            to_json(res?)
        }
        "open_output_location" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                path: String,
            }
            let args: Args = parse_args(body)?;
            let p = Path::new(&args.path);
            let target = if p.is_file() {
                p.parent()
                    .map(|d| d.to_string_lossy().into_owned())
                    .unwrap_or(args.path)
            } else {
                args.path
            };
            open_with_system(&target)?;
            Ok(json!(null))
        }
        "copy_output_file_to" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                source_path: String,
                target_path: String,
            }
            let args: Args = parse_args(body)?;
            fs::copy(&args.source_path, &args.target_path)
                .map_err(|e| format!("另存为失败：{e}"))?;
            Ok(json!(null))
        }
        "open_external_url" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                url: String,
            }
            let args: Args = parse_args(body)?;
            let trimmed = args.url.trim();
            if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
                return Err("仅允许打开 http/https 链接".to_string());
            }
            open_with_system(trimmed)?;
            Ok(json!(null))
        }
        "pick_open_files" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                title: String,
                multiple: bool,
                filter_name: String,
                extensions: Vec<String>,
            }
            let args: Args = parse_args(body)?;
            let files = dialogs::pick_open_files(
                &args.title,
                args.multiple,
                &args.filter_name,
                &args.extensions,
            )?;
            to_json(files)
        }
        "pick_directory" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                title: String,
            }
            let args: Args = parse_args(body)?;
            to_json(dialogs::pick_directory(&args.title)?)
        }
        "pick_save_file" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                title: String,
                default_name: String,
                extensions: Vec<String>,
            }
            let args: Args = parse_args(body)?;
            to_json(dialogs::pick_save_file(
                &args.title,
                &args.default_name,
                &args.extensions,
            )?)
        }
        other => Err(format!("未知命令：{other}")),
    }
}
