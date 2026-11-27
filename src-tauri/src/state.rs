use std::collections::HashMap;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LaunchAction {
    pub module: Option<String>,
    pub pick_action: bool,
    pub files: Vec<String>,
}

#[derive(Default)]
pub struct AppState {
    pub cancel_tokens: Mutex<HashMap<String, Arc<AtomicBool>>>,
    pub pending_launch: Mutex<Option<LaunchAction>>,
}

#[allow(dead_code)]
impl AppState {
    pub fn register_task(&self, task_id: &str) -> Arc<AtomicBool> {
        let token = Arc::new(AtomicBool::new(false));
        if let Ok(mut map) = self.cancel_tokens.lock() {
            map.insert(task_id.to_string(), Arc::clone(&token));
        }
        token
    }

    pub fn cancel_task(&self, task_id: &str) -> bool {
        if let Ok(map) = self.cancel_tokens.lock() {
            if let Some(token) = map.get(task_id) {
                token.store(true, std::sync::atomic::Ordering::SeqCst);
                return true;
            }
        }
        false
    }

    pub fn remove_task(&self, task_id: &str) {
        if let Ok(mut map) = self.cancel_tokens.lock() {
            map.remove(task_id);
        }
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
    }

    pub fn take_launch_action(&self) -> Option<LaunchAction> {
        self.pending_launch.lock().ok().and_then(|mut g| g.take())
    }
}
