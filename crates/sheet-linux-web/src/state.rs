use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LaunchAction {
    pub module: Option<String>,
    pub pick_action: bool,
    pub files: Vec<String>,
}

pub struct AppState {
    pub auth_token: String,
    pub cancel_tokens: Mutex<HashMap<String, Arc<AtomicBool>>>,
    pub pending_launch: Mutex<Option<LaunchAction>>,
    pub active_tasks: AtomicUsize,
    pub active_sse_clients: AtomicUsize,
    pub ever_connected: AtomicBool,
    pub last_client_disconnect: Mutex<Option<Instant>>,
    pub shutdown_requested: AtomicBool,
    pub sse_subscribers: Mutex<Vec<Sender<String>>>,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            auth_token: generate_session_token(),
            cancel_tokens: Mutex::new(HashMap::new()),
            pending_launch: Mutex::new(None),
            active_tasks: AtomicUsize::new(0),
            active_sse_clients: AtomicUsize::new(0),
            ever_connected: AtomicBool::new(false),
            last_client_disconnect: Mutex::new(None),
            shutdown_requested: AtomicBool::new(false),
            sse_subscribers: Mutex::new(Vec::new()),
        }
    }

    pub fn register_task(&self, task_id: &str) -> Arc<AtomicBool> {
        self.active_tasks.fetch_add(1, Ordering::SeqCst);
        let token = Arc::new(AtomicBool::new(false));
        if let Ok(mut map) = self.cancel_tokens.lock() {
            map.insert(task_id.to_string(), Arc::clone(&token));
        }
        token
    }

    pub fn cancel_task(&self, task_id: &str) -> bool {
        if let Ok(map) = self.cancel_tokens.lock() {
            if let Some(token) = map.get(task_id) {
                token.store(true, Ordering::SeqCst);
                return true;
            }
        }
        false
    }

    pub fn remove_task(&self, task_id: &str) {
        if let Ok(mut map) = self.cancel_tokens.lock() {
            if map.remove(task_id).is_some() {
                self.active_tasks.fetch_sub(1, Ordering::SeqCst);
            }
        }
    }

    pub fn has_active_tasks(&self) -> bool {
        self.active_tasks.load(Ordering::SeqCst) > 0
    }

    pub fn push_launch_action(&self, action: LaunchAction) {
        if action.files.is_empty() && action.module.is_none() {
            return;
        }
        if let Ok(mut guard) = self.pending_launch.lock() {
            if let Some(existing) = guard.as_mut() {
                if action.module.is_some() {
                    existing.module = action.module;
                }
                existing.pick_action = existing.pick_action || action.pick_action;
                for f in action.files {
                    if !existing.files.contains(&f) {
                        existing.files.push(f);
                    }
                }
            } else {
                *guard = Some(action);
            }
        }
        self.emit_sse("launch-action-ready", "{}");
    }

    pub fn take_launch_action(&self) -> Option<LaunchAction> {
        self.pending_launch.lock().ok().and_then(|mut g| g.take())
    }

    pub fn on_sse_connect(&self, tx: Sender<String>) {
        self.ever_connected.store(true, Ordering::SeqCst);
        self.active_sse_clients.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut guard) = self.last_client_disconnect.lock() {
            *guard = None;
        }
        if let Ok(mut subs) = self.sse_subscribers.lock() {
            subs.push(tx);
        }
    }

    pub fn on_sse_disconnect(&self) {
        let prev = self.active_sse_clients.fetch_sub(1, Ordering::SeqCst);
        if prev <= 1 {
            if let Ok(mut guard) = self.last_client_disconnect.lock() {
                *guard = Some(Instant::now());
            }
        }
    }

    pub fn emit_sse(&self, event_name: &str, json_data: &str) {
        let payload = format!("event: {event_name}\ndata: {json_data}\n\n");
        if let Ok(mut subs) = self.sse_subscribers.lock() {
            subs.retain(|tx| tx.send(payload.clone()).is_ok());
        }
    }

    pub fn request_shutdown(&self) {
        self.shutdown_requested.store(true, Ordering::SeqCst);
    }

    pub fn is_shutdown_requested(&self) -> bool {
        self.shutdown_requested.load(Ordering::SeqCst)
    }
}

fn generate_session_token() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id() as u128;
    let stack_addr = (&nanos as *const u128) as usize as u128;
    let mixed_a = nanos
        .wrapping_mul(6364136223846793005)
        .wrapping_add(pid << 32)
        ^ (stack_addr.wrapping_mul(1442695040888963407));
    let mixed_b = (mixed_a ^ (mixed_a >> 33))
        .wrapping_mul(0xff51afd7ed558ccd_u128)
        .wrapping_add(nanos ^ stack_addr);
    format!("{:016x}{:016x}", mixed_a as u64, mixed_b as u64)
}
