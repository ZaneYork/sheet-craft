use sheet_core::{
    CleanConfig, CleanPreviewResult, CleanStep, InputOptions, ReconcileConfig, ReconcileSummary,
    SummarizeConfig, SummarizePreviewResult, TaskResult, ValidateConfig, ValidatePreviewResult,
    ValidationExportMode, ValidationRule, execute_clean, execute_reconcile, execute_summarize,
    execute_validate, preview_clean, preview_reconcile, preview_summarize, preview_validate,
};
use tauri::{AppHandle, Emitter, State};

use crate::commands::ops::resolve_output_dir;
use crate::platform::open_readable_file;
use crate::state::AppState;

#[tauri::command]
pub async fn preview_clean_cmd(
    app: AppHandle,
    path: String,
    display_name: Option<String>,
    input_options: Option<InputOptions>,
    steps: Vec<CleanStep>,
    limit: Option<usize>,
) -> Result<CleanPreviewResult, String> {
    let opts = input_options.unwrap_or_default();
    let cap = limit.unwrap_or(150);
    tauri::async_runtime::spawn_blocking(move || {
        let (file, name, _) = open_readable_file(&app, &path, display_name.as_deref())?;
        preview_clean(file, &name, &opts, &steps, cap).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("清洗预览任务异常：{e}"))?
}

#[tauri::command]
pub async fn execute_clean_cmd(
    app: AppHandle,
    state: State<'_, AppState>,
    task_id: String,
    path: String,
    display_name: Option<String>,
    input_options: Option<InputOptions>,
    config: CleanConfig,
    output_dir: Option<String>,
) -> Result<TaskResult, String> {
    let opts = input_options.unwrap_or_default();
    let cancel_token = state.register_task(&task_id);
    let tid = task_id.clone();
    let app_clone = app.clone();

    let result = tauri::async_runtime::spawn_blocking(move || {
        let (file, name, _) = open_readable_file(&app_clone, &path, display_name.as_deref())?;
        let out_dir = resolve_output_dir(&app_clone, output_dir.as_deref(), &path, "清洗")?;
        execute_clean(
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
    .map_err(|e| format!("清洗任务异常：{e}"))?;

    state.remove_task(&task_id);
    result
}

#[tauri::command]
pub async fn preview_reconcile_cmd(
    app: AppHandle,
    main_path: String,
    main_display_name: Option<String>,
    main_options: Option<InputOptions>,
    secondary_path: String,
    secondary_display_name: Option<String>,
    secondary_options: Option<InputOptions>,
    config: ReconcileConfig,
    limit: Option<usize>,
) -> Result<ReconcileSummary, String> {
    let m_opts = main_options.unwrap_or_default();
    let s_opts = secondary_options.unwrap_or_default();
    let cap = limit.unwrap_or(100);
    tauri::async_runtime::spawn_blocking(move || {
        let (m_file, m_name, _) =
            open_readable_file(&app, &main_path, main_display_name.as_deref())?;
        let (s_file, s_name, _) =
            open_readable_file(&app, &secondary_path, secondary_display_name.as_deref())?;
        preview_reconcile(
            m_file, &m_name, &m_opts, s_file, &s_name, &s_opts, &config, cap,
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("核对预览任务异常：{e}"))?
}

#[tauri::command]
pub async fn execute_reconcile_cmd(
    app: AppHandle,
    state: State<'_, AppState>,
    task_id: String,
    main_path: String,
    main_display_name: Option<String>,
    main_options: Option<InputOptions>,
    secondary_path: String,
    secondary_display_name: Option<String>,
    secondary_options: Option<InputOptions>,
    config: ReconcileConfig,
    output_dir: Option<String>,
) -> Result<TaskResult, String> {
    let m_opts = main_options.unwrap_or_default();
    let s_opts = secondary_options.unwrap_or_default();
    let cancel_token = state.register_task(&task_id);
    let tid = task_id.clone();
    let app_clone = app.clone();

    let result = tauri::async_runtime::spawn_blocking(move || {
        let (m_file, m_name, _) =
            open_readable_file(&app_clone, &main_path, main_display_name.as_deref())?;
        let (s_file, s_name, _) =
            open_readable_file(&app_clone, &secondary_path, secondary_display_name.as_deref())?;
        let out_dir = resolve_output_dir(&app_clone, output_dir.as_deref(), &main_path, "核对")?;
        execute_reconcile(
            m_file,
            &m_name,
            &m_opts,
            s_file,
            &s_name,
            &s_opts,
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
    .map_err(|e| format!("核对任务异常：{e}"))?;

    state.remove_task(&task_id);
    result
}

#[tauri::command]
pub async fn preview_validate_cmd(
    app: AppHandle,
    path: String,
    display_name: Option<String>,
    input_options: Option<InputOptions>,
    rules: Vec<ValidationRule>,
    export_mode: Option<ValidationExportMode>,
    limit: Option<usize>,
) -> Result<ValidatePreviewResult, String> {
    let opts = input_options.unwrap_or_default();
    let mode = export_mode.unwrap_or(ValidationExportMode::InvalidOnly);
    let cap = limit.unwrap_or(100);
    tauri::async_runtime::spawn_blocking(move || {
        let (file, name, _) = open_readable_file(&app, &path, display_name.as_deref())?;
        preview_validate(file, &name, &opts, &rules, mode, cap).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("校验预览任务异常：{e}"))?
}

#[tauri::command]
pub async fn execute_validate_cmd(
    app: AppHandle,
    state: State<'_, AppState>,
    task_id: String,
    path: String,
    display_name: Option<String>,
    input_options: Option<InputOptions>,
    config: ValidateConfig,
    output_dir: Option<String>,
) -> Result<TaskResult, String> {
    let opts = input_options.unwrap_or_default();
    let cancel_token = state.register_task(&task_id);
    let tid = task_id.clone();
    let app_clone = app.clone();

    let result = tauri::async_runtime::spawn_blocking(move || {
        let (file, name, _) = open_readable_file(&app_clone, &path, display_name.as_deref())?;
        let out_dir = resolve_output_dir(&app_clone, output_dir.as_deref(), &path, "校验")?;
        execute_validate(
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
    .map_err(|e| format!("校验任务异常：{e}"))?;

    state.remove_task(&task_id);
    result
}

#[tauri::command]
pub async fn preview_summarize_cmd(
    app: AppHandle,
    path: String,
    display_name: Option<String>,
    input_options: Option<InputOptions>,
    config: SummarizeConfig,
) -> Result<SummarizePreviewResult, String> {
    let opts = input_options.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        let (file, name, _) = open_readable_file(&app, &path, display_name.as_deref())?;
        preview_summarize(file, &name, &opts, &config).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("汇总预览任务异常：{e}"))?
}

#[tauri::command]
pub async fn execute_summarize_cmd(
    app: AppHandle,
    state: State<'_, AppState>,
    task_id: String,
    path: String,
    display_name: Option<String>,
    input_options: Option<InputOptions>,
    config: SummarizeConfig,
    output_dir: Option<String>,
) -> Result<TaskResult, String> {
    let opts = input_options.unwrap_or_default();
    let cancel_token = state.register_task(&task_id);
    let tid = task_id.clone();
    let app_clone = app.clone();

    let result = tauri::async_runtime::spawn_blocking(move || {
        let (file, name, _) = open_readable_file(&app_clone, &path, display_name.as_deref())?;
        let out_dir = resolve_output_dir(&app_clone, output_dir.as_deref(), &path, "汇总")?;
        execute_summarize(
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
    .map_err(|e| format!("汇总任务异常：{e}"))?;

    state.remove_task(&task_id);
    result
}
