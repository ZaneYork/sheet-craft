mod commands;
mod platform;
mod state;

use commands::inspect::{
    cancel_task, delete_preset, export_presets_to_path, get_context_menu_status, get_platform_info,
    import_presets_from_path, install_context_menu, list_presets, preview_file, save_preset,
    take_pending_launch_action, uninstall_context_menu,
};
use commands::ops::{
    copy_output_file_to, dry_run_split_cmd, execute_convert_cmd, execute_merge_cmd,
    execute_split_cmd, inspect_merge_cmd, open_external_url, open_output_location,
    preview_convert_cmd, preview_split_cmd,
};
use commands::ops_m3::{
    execute_clean_cmd, execute_reconcile_cmd, execute_summarize_cmd, execute_validate_cmd,
    preview_clean_cmd, preview_reconcile_cmd, preview_summarize_cmd, preview_validate_cmd,
};
use platform::context_menu::parse_launch_args;
use state::AppState;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn dispatch_desktop_launch_action(app: &tauri::AppHandle, action: state::LaunchAction) {
    use tauri::{Emitter, Manager};

    let state = app.state::<AppState>();
    state.push_launch_action(action);

    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
    let _ = app.emit("launch-action-ready", ());
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let initial_state = AppState::default();
    if let Some(action) = parse_launch_args(std::env::args()) {
        initial_state.push_launch_action(action);
    }

    let builder = tauri::Builder::default().manage(initial_state);

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
        if let Some(action) = parse_launch_args(argv) {
            dispatch_desktop_launch_action(app, action);
        } else {
            use tauri::Manager;
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
        }
    }));

    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            get_platform_info,
            take_pending_launch_action,
            get_context_menu_status,
            install_context_menu,
            uninstall_context_menu,
            preview_file,
            cancel_task,
            list_presets,
            save_preset,
            delete_preset,
            export_presets_to_path,
            import_presets_from_path,
            dry_run_split_cmd,
            preview_split_cmd,
            execute_split_cmd,
            inspect_merge_cmd,
            execute_merge_cmd,
            preview_convert_cmd,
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
        .build(tauri::generate_context!())
        .expect("error while building SheetCraft");

    app.run(|_app_handle, _event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = _event {
            let files: Vec<String> = urls
                .into_iter()
                .filter_map(|u| u.to_file_path().ok())
                .map(|p| p.to_string_lossy().into_owned())
                .collect();
            if !files.is_empty() {
                dispatch_desktop_launch_action(
                    _app_handle,
                    state::LaunchAction {
                        module: None,
                        pick_action: files.len() == 1,
                        files,
                    },
                );
            }
        }
    });
}
