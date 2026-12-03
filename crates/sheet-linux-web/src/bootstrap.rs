use std::env;
use std::sync::Arc;

use crate::context_menu::parse_launch_args;
use crate::http;
use crate::launcher;
use crate::state::AppState;

pub fn start() {
    let raw_args: Vec<String> = env::args().collect();
    let initial_action = parse_launch_args(raw_args);

    if launcher::try_forward_to_existing(initial_action.as_ref()) {
        return;
    }

    let state = Arc::new(AppState::new());
    if let Some(action) = initial_action {
        state.push_launch_action(action);
    }

    let port = match http::start_server(Arc::clone(&state)) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("SheetCraft 本地服务启动失败：{e}");
            return;
        }
    };

    launcher::write_instance_lock(port, &state.auth_token);
    let host = "127.0.0.1";
    let url = format!("http://{host}:{port}/");
    let browser = launcher::launch_browser_window(&url);
    launcher::run_lifecycle_watchdog(state, browser);
}
