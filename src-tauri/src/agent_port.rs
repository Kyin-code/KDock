//! Freeze the exact slot and reader generation *before* user approval. Never
//! keep a lifecycle/slot lock while waiting on the UI or on transport I/O.
use super::{AppHandle, AppState, Endpoint, MainLinks, WriteAck, WriteTarget};
use serde_json::{json, Value};
use std::sync::{atomic::Ordering, Arc};
use tauri::{Emitter, Manager};

const STALE: &str = "审批期间主连接或活动标签已变化，请重新确认";

impl MainLinks {
    pub(crate) fn existing(&self, slot_id: Option<u32>) -> Result<Arc<AppState>, String> {
        let slots = self.slots.lock().map_err(|_| "标签页不可用")?;
        let id = slot_id.unwrap_or_else(|| self.active_id());
        slots
            .get(&id)
            .cloned()
            .ok_or_else(|| format!("主连接 #{id} 不存在"))
    }
}

pub(crate) struct Target {
    pool: Arc<MainLinks>,
    slot: Arc<AppState>,
    generation: String,
    active_epoch: Option<u64>,
}

impl Target {
    pub(crate) fn for_tool(
        app: &AppHandle,
        tool: &str,
        args: &Value,
    ) -> Result<Option<Self>, String> {
        if !matches!(tool, "port_write" | "port_close" | "port_open") {
            return Ok(None);
        }
        let id = args
            .get("slot_id")
            .map(|v| {
                v.as_u64()
                    .and_then(|id| u32::try_from(id).ok())
                    .filter(|i| *i != 0)
                    .ok_or("槽位编号无效")
            })
            .transpose()?;
        Self::freeze(app.state::<Arc<MainLinks>>().inner().clone(), id).map(Some)
    }
    fn freeze(pool: Arc<MainLinks>, id: Option<u32>) -> Result<Self, String> {
        let slot = pool.existing(id)?;
        let _life = slot.lifecycle.try_lock().map_err(|_| STALE)?;
        let target = Self {
            active_epoch: id
                .is_none()
                .then(|| pool.active_epoch.load(Ordering::Acquire)),
            generation: slot.connection_id(),
            slot: slot.clone(),
            pool,
        };
        target.check(&slot)?;
        Ok(target)
    }
    pub(crate) fn id(&self) -> u32 {
        self.slot.slot_id
    }
    pub(crate) fn display(&self, args: &Value) -> Value {
        let mut out = args.clone();
        out["slot_id"] = json!(self.id());
        out["connection_id"] = json!(self.generation);
        out
    }
    // Caller holds lifecycle. Activation only uses the slots lock.
    pub(super) fn check(&self, slot: &Arc<AppState>) -> Result<(), String> {
        let slots = self.pool.slots.lock().map_err(|_| STALE)?;
        if !Arc::ptr_eq(slot, &self.slot)
            || !slots.get(&self.id()).is_some_and(|s| Arc::ptr_eq(s, slot))
            || slot.closing.load(Ordering::Acquire)
            || slot.connection_id() != self.generation
            || self.active_epoch.is_some_and(|e| {
                self.pool.active_id() != self.id()
                    || self.pool.active_epoch.load(Ordering::Acquire) != e
            })
        {
            return Err(STALE.into());
        }
        Ok(())
    }
    fn writer(&self) -> Result<WriteTarget, String> {
        let _life = self.slot.lifecycle.try_lock().map_err(|_| STALE)?;
        self.check(&self.slot)?;
        Ok(WriteTarget::capture(self.slot.clone()))
    }
    pub(crate) fn write(&self, data: &str, mode: &str, ending: &str) -> Result<WriteAck, String> {
        super::write_to_target(self.writer()?, data, mode, ending, false)
    }
    pub(crate) fn open(&self, app: &AppHandle, endpoint: Endpoint) -> Result<String, String> {
        let ep_json = serde_json::to_value(&endpoint).unwrap_or_default();
        let msg = super::open_main_inner(app, self.slot.clone(), endpoint, Some(self))?;
        let _ = app.emit(
            "main://opened",
            json!({"slot_id":self.id(),"by":"agent","endpoint":ep_json}),
        );
        Ok(msg)
    }
    pub(crate) fn close(&self, app: &AppHandle) -> Result<String, String> {
        super::close_main_checked(app, self.slot.clone(), Some(self))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pending_approval_cannot_follow_an_active_tab_switch() {
        let pool = Arc::new(MainLinks::new());
        let target = Target::freeze(pool.clone(), None).unwrap();
        let shown = target.display(&json!({"data":"hello"}));
        assert_eq!(shown["slot_id"], 1);
        assert_eq!(shown["connection_id"], target.slot.connection_id());
        pool.activate(2);
        assert!(target.writer().is_err());
        pool.activate(1);
        assert!(target.writer().is_err());
    }
    #[test]
    fn replaced_reader_or_recreated_slot_invalidates_explicit_target() {
        let pool = Arc::new(MainLinks::new());
        let target = Target::freeze(pool.clone(), Some(1)).unwrap();
        assert!(target.writer().is_ok());
        target.slot.reader_seq.fetch_add(1, Ordering::SeqCst);
        assert!(target.writer().is_err());
        let newer = Target::freeze(pool.clone(), Some(1)).unwrap();
        newer.slot.link_session.fetch_add(1, Ordering::SeqCst);
        assert!(newer.writer().is_err());
        let before = Target::freeze(pool.clone(), Some(1)).unwrap();
        pool.remove(1);
        assert!(before.writer().is_err());
        assert!(pool.existing(Some(44)).is_err());
        assert!(Target::freeze(pool.clone(), Some(44)).is_err());
        assert_eq!(pool.list_summaries().len(), 1);
    }
}
