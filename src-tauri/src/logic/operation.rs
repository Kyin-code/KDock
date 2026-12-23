//! A request id protects a newer capture from a delayed stop command.
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

#[derive(Default)]
struct Registry {
    exiting: bool,
    active: HashMap<&'static str, (String, Arc<AtomicBool>)>,
}

static RUNNING: LazyLock<Mutex<Registry>> = LazyLock::new(Default::default);

pub(super) struct Operation {
    kind: &'static str,
    stopped: Arc<AtomicBool>,
}

impl Operation {
    pub(super) fn begin(kind: &'static str, id: Option<String>) -> Result<Self, String> {
        let id = id.unwrap_or_default();
        if id.len() > 128 || id.chars().any(char::is_control) {
            return Err("无效的逻辑分析请求编号".into());
        }
        let mut registry = RUNNING.lock().map_err(|_| "逻辑分析任务不可用")?;
        if registry.exiting {
            return Err("应用正在退出".into());
        }
        if registry.active.contains_key(kind) {
            return Err(format!("已有 {kind} 任务在运行"));
        }
        let stopped = Arc::new(AtomicBool::new(false));
        registry.active.insert(kind, (id, stopped.clone()));
        Ok(Self { kind, stopped })
    }

    pub(super) fn cancelled(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }
    pub(super) fn check(&self) -> Result<(), String> {
        if self.cancelled() {
            Err("逻辑分析任务已取消".into())
        } else {
            Ok(())
        }
    }
}

impl Drop for Operation {
    fn drop(&mut self) {
        if let Ok(mut registry) = RUNNING.lock() {
            registry.active.remove(self.kind);
        }
    }
}

pub(super) fn cancel(kind: &str, id: &str) -> bool {
    let Ok(registry) = RUNNING.lock() else {
        return false;
    };
    if let Some((active, stopped)) = registry.active.get(kind) {
        if active == id {
            return !stopped.swap(true, Ordering::AcqRel);
        }
    }
    false
}

pub(super) fn shutdown() {
    if let Ok(mut registry) = RUNNING.lock() {
        registry.exiting = true;
        for (_, stop) in registry.active.values() {
            stop.store(true, Ordering::Release);
        }
    }
}

#[test]
fn cancellation_is_bound_to_operation_and_request_id() {
    let kind = "operation-test";
    let first = Operation::begin(kind, Some("old".into())).unwrap();
    assert!(Operation::begin(kind, None).is_err());
    assert!(cancel(kind, "old"));
    assert!(first.check().is_err());
    drop(first);
    let newer = Operation::begin(kind, Some("new".into())).unwrap();
    assert!(!cancel(kind, "old"));
    assert!(!cancel("other", "new"));
    assert!(newer.check().is_ok());
}
