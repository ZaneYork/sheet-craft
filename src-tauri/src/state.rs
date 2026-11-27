use std::collections::HashMap;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

#[derive(Default)]
pub struct AppState {
    pub cancel_tokens: Mutex<HashMap<String, Arc<AtomicBool>>>,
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
}
