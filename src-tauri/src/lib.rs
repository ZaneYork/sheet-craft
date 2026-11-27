mod commands;
mod platform;
mod state;

use commands::inspect::{
    cancel_task, delete_preset, export_presets_to_path, get_platform_info,
    import_presets_from_path, list_presets, preview_file, save_preset,
};
use commands::ops::{
    copy_output_file_to, dry_run_split_cmd, execute_convert_cmd, execute_merge_cmd,
    execute_split_cmd, inspect_merge_cmd, open_external_url, open_output_location,
};
use commands::ops_m3::{
    execute_clean_cmd, execute_reconcile_cmd, execute_summarize_cmd, execute_validate_cmd,
    preview_clean_cmd, preview_reconcile_cmd, preview_summarize_cmd, preview_validate_cmd,
};
use state::AppState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            get_platform_info,
            preview_file,
            cancel_task,
            list_presets,
            save_preset,
            delete_preset,
            export_presets_to_path,
            import_presets_from_path,
            dry_run_split_cmd,
            execute_split_cmd,
            inspect_merge_cmd,
            execute_merge_cmd,
            execute_convert_cmd,
            open_output_location,
            copy_output_file_to,
            open_external_url,
            preview_clean_cmd,
            execute_clean_cmd,
            preview_reconcile_cmd,
            execute_reconcile_cmd,
            preview_validate_cmd,
            execute_validate_cmd,
            preview_summarize_cmd,
            execute_summarize_cmd,
        ])
        .run(tauri::generate_context!())
        .expect("error while running SheetCraft");
}
