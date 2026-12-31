//! Bind approval replies and remembered grants to their originating waiter.
use super::{allow_cmd_matches, store, CURRENT_STOP};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc::Sender,
    Arc, Mutex,
};

pub(super) struct Pending {
    pub sid: String,
    pub tool: String,
    cmd: Option<String>,
    expires: std::time::Instant,
    stop: Option<Arc<AtomicBool>>,
    tx: Sender<bool>,
    followers: Vec<Sender<bool>>,
    epoch: u64,
    shared_args: Option<Value>,
}

pub(super) type Waiters = HashMap<u64, Pending>;

#[derive(Default)]
pub(super) struct Events(VecDeque<(&'static str, Value)>);

impl Events {
    pub(super) fn requested(&mut self, event: Value) {
        self.0.push_back(("agent://approval", event));
    }

    pub(super) fn resolved(&mut self, event: Value) {
        self.0.push_back(("agent://approval-resolved", event));
    }
}

#[derive(Default)]
pub(super) struct Inbox {
    pending: Waiters,
    events: Events,
    draining: bool,
}

// A single caller drains the FIFO. Concurrent edits and reentrant listeners only
// append to it. Checking for an empty queue and relinquishing ownership are atomic.
pub(super) fn update<T>(
    inbox: &Mutex<Inbox>,
    edit: impl FnOnce(&mut Waiters, &mut Events) -> Result<T, String>,
    mut deliver: impl FnMut(&'static str, Value),
) -> Result<T, String> {
    let mut guard = inbox.lock().map_err(|_| "审批不可用")?;
    let Inbox {
        pending, events, ..
    } = &mut *guard;
    let result = edit(pending, events);
    if guard.draining || guard.events.0.is_empty() {
        return result;
    }
    guard.draining = true;
    while let Some((name, event)) = guard.events.0.pop_front() {
        drop(guard);
        deliver(name, event);
        guard = inbox.lock().map_err(|_| "审批不可用")?;
    }
    guard.draining = false;
    result
}

fn command_tool(tool: &str) -> bool {
    matches!(
        tool,
        "local_run" | "workspace_run" | "workspace_test" | "ssh_run"
    )
}

impl Pending {
    pub fn new(sid: &str, tool: &str, args: &Value, tx: Sender<bool>) -> Self {
        Self {
            sid: sid.into(),
            expires: std::time::Instant::now() + std::time::Duration::from_secs(300),
            tool: tool.into(),
            cmd: args.get("cmd").and_then(Value::as_str).map(str::to_owned),
            stop: CURRENT_STOP.with(|s| s.borrow().clone()),
            tx,
            followers: Vec::new(),
            epoch: 0,
            shared_args: None,
        }
    }

    pub(super) fn current(&self, meta: &store::SessionMeta) -> bool {
        self.sid == meta.id && self.epoch == meta.approval_epoch
    }

    pub(super) fn bind(
        mut self, meta: &store::SessionMeta, args: &Value, unchanged: bool,
    ) -> Self {
        self.epoch = meta.approval_epoch;
        // Never reuse approval of a redacted payload, a host/remote action,
        // arbitrary shell script, or a command outside the local sandbox.
        if unchanged && meta.sandbox_mode == "workspace" && !meta.sandbox_network
            && !meta.workspace.trim().is_empty() && meta.perm == "ask"
            && matches!(self.tool.as_str(), "workspace_test" | "workspace_check" | "workspace_run")
            && args.get("script").is_none() && args.get("shell").is_none()
            && args.get("cwd").is_none_or(|cwd| cwd == ".")
            && match args.get("cmd") {
                None => self.tool != "workspace_run",
                Some(cmd) => matches!(cmd.as_str(), Some("cargo test" | "cargo check" | "npm test" | "git status" | "git diff")),
            }
        {
            self.shared_args = Some(args.clone());
        }
        self
    }

    pub(super) fn join_or_insert(self, pending: &mut Waiters, id: u64) -> bool {
        if self.shared_args.is_some() && !self.cancelled() {
            let same_run = |other: &Self| match (&self.stop, &other.stop) {
                (Some(left), Some(right)) => Arc::ptr_eq(left, right),
                (None, None) => true,
                _ => false,
            };
            if let Some(other) = pending.values_mut().find(|p| {
                p.sid == self.sid && p.epoch == self.epoch && p.tool == self.tool
                    && p.shared_args == self.shared_args && same_run(p) && !p.cancelled()
            }) {
                other.followers.push(self.tx);
                return false;
            }
        }
        pending.insert(id, self);
        true
    }

    /// Only the owner removed from Waiters can publish the terminal event.
    pub(super) fn finish(
        self,
        id: u64,
        reason: &str,
        allow: bool,
        notify: impl FnOnce(Value),
    ) -> bool {
        let allowed = self.tx.send(allow).is_ok() && allow;
        for tx in self.followers {
            let _ = tx.send(allowed);
        }
        notify(serde_json::json!({
            "id":id, "session":self.sid, "reason":reason, "allowed":allowed
        }));
        allowed
    }

    pub(super) fn cancel_reason(&self) -> Option<&'static str> {
        if self
            .stop
            .as_ref()
            .is_some_and(|s| s.load(Ordering::Acquire))
        {
            Some("stopped")
        } else if std::time::Instant::now() >= self.expires {
            Some("timeout")
        } else {
            None
        }
    }

    pub fn cancelled(&self) -> bool {
        self.cancel_reason().is_some()
    }
    fn matches(&self, sid: Option<&str>, grant: Option<&str>) -> bool {
        if sid.is_some_and(|s| s != self.sid) {
            return false;
        }
        let Some(grant) = grant else {
            return true;
        };
        if grant == self.tool {
            return true;
        }
        let Some(prefix) = grant.strip_prefix("cmd:") else {
            return false;
        };
        command_tool(&self.tool)
            && self
                .cmd
                .as_deref()
                .is_some_and(|cmd| allow_cmd_matches(cmd, prefix))
    }
    pub fn remember(&self, meta: &mut store::SessionMeta, grant: &str) {
        if let Some(prefix) = grant.strip_prefix("cmd:") {
            let scoped = format!("{}\0{}", self.tool, prefix.trim());
            if !meta.allow_cmd.contains(&scoped) {
                meta.allow_cmd.push(scoped);
            }
        } else if !meta.allow.contains(&self.tool) {
            meta.allow.push(self.tool.clone());
        }
    }
}

pub(super) fn allowed(meta: &store::SessionMeta, tool: &str, args: &Value) -> bool {
    if meta.perm == "read" {
        return false;
    }
    if meta.allow.iter().any(|t| t == tool) {
        return true;
    }
    let Some(cmd) = args.get("cmd").and_then(Value::as_str) else {
        return false;
    };
    command_tool(tool)
        && meta.allow_cmd.iter().any(|entry| {
            // Legacy unscoped prefixes must be confirmed again, never shared with SSH.
            entry
                .split_once('\0')
                .is_some_and(|(scope, prefix)| scope == tool && allow_cmd_matches(cmd, prefix))
        })
}

pub(super) fn take(
    waiters: &mut Waiters,
    id: u64,
    sid: Option<&str>,
    grant: Option<&str>,
) -> Result<Option<Pending>, String> {
    if let Some(waiter) = waiters.get(&id) {
        if !waiter.matches(sid, grant) {
            return Err("审批与原会话、工具或命令不匹配".into());
        }
    }
    Ok(waiters.remove(&id))
}

fn take_matching(waiters: &mut Waiters, matches: impl Fn(&str) -> bool) -> Vec<(u64, Pending)> {
    let mut ids: Vec<_> = waiters
        .iter()
        .filter_map(|(&id, w)| matches(&w.sid).then_some(id))
        .collect();
    ids.sort_unstable();
    ids.into_iter()
        .filter_map(|id| waiters.remove(&id).map(|w| (id, w)))
        .collect()
}

pub(super) fn cancel(
    waiters: &mut Waiters,
    matches: impl Fn(&str) -> bool,
    reason: &str,
    mut notify: impl FnMut(Value),
) -> usize {
    let removed = take_matching(waiters, matches);
    let n = removed.len();
    for (id, w) in removed {
        w.finish(id, reason, false, &mut notify);
    }
    n
}

pub(super) fn cancel_stale(waiters: &mut Waiters, meta: &store::SessionMeta, events: &mut Events) {
    let mut stale: Vec<_> = waiters.iter()
        .filter(|(_, w)| w.sid == meta.id && !w.current(meta))
        .map(|(&id, _)| id)
        .collect();
    stale.sort_unstable();
    for id in stale {
        if let Some(waiter) = waiters.remove(&id) {
            waiter.finish(id, "perm_changed", false, |v| events.resolved(v));
        }
    }
}

pub(super) fn change(waiters: &mut Waiters, sid: &str, perm: &str) -> (usize, Vec<Value>) {
    let mut events = Vec::new();
    let mut approved = 0;
    if matches!(perm, "read" | "auto") {
        for (id, w) in take_matching(waiters, |session| session == sid) {
            let allow = perm == "auto" && !w.cancelled();
            if w.finish(id, "perm_changed", allow, |v| events.push(v)) {
                approved += 1;
            }
        }
    }
    (approved, events)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::mpsc::channel;
    use std::time::Duration;
    fn local_session() -> store::SessionMeta {
        serde_json::from_value(json!({
            "id":"s", "title":"test", "created":0, "updated":0, "workspace":"local",
            "perm":"ask", "sandbox_mode":"workspace"
        })).unwrap()
    }

    #[test]
    fn same_local_request_shares_one_decision_and_scope_change_revokes_every_waiter() {
        for revoke in [true, false] {
            let mut meta = local_session();
            let mut pending = Waiters::new();
            let args = json!({"cmd":"cargo test"});
            let mut replies = Vec::new();
            for id in 1..=2 {
                let (tx, rx) = channel();
                replies.push(rx);
                let waiter = Pending::new("s", "workspace_test", &args, tx).bind(&meta, &args, true);
                assert_eq!(waiter.join_or_insert(&mut pending, id), id == 1);
            }
            let mut events = Events::default();
            if revoke {
                meta.approval_epoch += 1;
                cancel_stale(&mut pending, &meta, &mut events);
            } else {
                let w = take(&mut pending, 1, Some("s"), None).unwrap().unwrap();
                w.finish(1, "decided", true, |v| events.resolved(v));
            }
            assert!(pending.is_empty());
            assert_eq!(events.0.len(), 1);
            assert!(replies.iter().all(|rx| rx.try_recv() == Ok(!revoke)));
        }
    }

    #[test]
    fn sensitive_redacted_or_distinct_calls_do_not_coalesce() {
        let mut meta = local_session();
        let mut pending = Waiters::new();
        for (tool, cmd, unchanged) in [
            ("workspace_run", "cargo test", true),
            ("workspace_run", "cargo check", true),
            ("workspace_run", "cargo test", false),
            ("ssh_run", "cargo test", true),
            ("ssh_run", "cargo test", true),
            ("workspace_run", "arbitrary", true),
            ("workspace_run", "arbitrary", true),
        ] {
            let (tx, _rx) = channel();
            let args = json!({"cmd":cmd});
            let id = pending.len() as u64;
            assert!(Pending::new("s", tool, &args, tx).bind(&meta, &args, unchanged)
                .join_or_insert(&mut pending, id));
        }
        meta.sandbox_network = true;
        let args = json!({"cmd":"cargo test"});
        let (tx, _rx) = channel();
        assert!(Pending::new("s", "workspace_run", &args, tx).bind(&meta, &args, true)
            .join_or_insert(&mut pending, 80));
    }

    #[test]
    fn immediate_stop_during_request_dispatch_is_ordered_and_unlocked() {
        let inbox = Mutex::new(Inbox::default());
        let (tx, rx) = channel();
        let mut seen = Vec::new();
        update(
            &inbox,
            |pending, events| {
                pending.insert(1, Pending::new("s", "flash", &json!({}), tx));
                events.requested(json!({"id":1}));
                Ok(())
            },
            |name, event| {
                assert!(inbox.try_lock().is_ok());
                assert_eq!(event["id"], 1);
                seen.push(name);
                if name == "agent://approval" {
                    let n = update(
                        &inbox,
                        |pending, events| {
                            Ok(cancel(pending, |_| true, "stopped", |v| events.resolved(v)))
                        },
                        |_, _| panic!("recursive dispatch"),
                    )
                    .unwrap();
                    assert_eq!(n, 1);
                } else {
                    assert_eq!(event["reason"], "stopped");
                }
            },
        )
        .unwrap();
        assert_eq!(seen, ["agent://approval", "agent://approval-resolved"]);
        assert_eq!(rx.try_recv(), Ok(false));
    }

    #[test]
    fn simultaneous_stop_and_decision_emit_one_resolution() {
        let inbox = Mutex::new(Inbox::default());
        let (tx, rx) = channel();
        let gate = std::sync::Barrier::new(2);
        let seen = Mutex::new(Vec::new());
        update(
            &inbox,
            |pending, events| {
                pending.insert(2, Pending::new("s", "flash", &json!({}), tx));
                events.requested(json!({"id":2}));
                Ok(())
            },
            |name, event| seen.lock().unwrap().push((name, event)),
        )
        .unwrap();
        std::thread::scope(|scope| {
            let race = |decide: bool| {
                gate.wait();
                update(
                    &inbox,
                    |pending, events| {
                        if decide {
                            if let Some(w) = take(pending, 2, Some("s"), None)? {
                                w.finish(2, "decided", true, |v| events.resolved(v));
                            }
                        } else {
                            cancel(pending, |_| true, "stopped", |v| events.resolved(v));
                        }
                        Ok(())
                    },
                    |name, event| seen.lock().unwrap().push((name, event)),
                )
                .unwrap();
            };
            scope.spawn(move || race(true));
            race(false);
        });
        let seen = seen.into_inner().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0].0, "agent://approval");
        assert_eq!(seen[1].0, "agent://approval-resolved");
        assert_eq!(seen[1].1["id"], 2);
        assert_eq!(seen[1].1["allowed"], rx.try_recv().unwrap());
    }

    #[test]
    fn downgrade_revokes_old_reply_without_affecting_other_sessions() {
        let mut g = Waiters::new();
        let (tx, rx) = channel();
        let (b, br) = channel();
        g.insert(1, Pending::new("A", "flash", &json!({}), tx));
        g.insert(2, Pending::new("B", "port_close", &json!({}), b));
        let (approved, events) = change(&mut g, "A", "read");
        assert_eq!(approved, 0);
        assert_eq!(
            events,
            [json!({"id":1,"session":"A","reason":"perm_changed","allowed":false})]
        );
        assert!(!rx.recv_timeout(Duration::from_secs(1)).unwrap());
        assert!(take(&mut g, 1, Some("A"), Some("flash")).unwrap().is_none());
        let (approved, events) = change(&mut g, "B", "auto");
        assert_eq!(approved, 1);
        assert_eq!(
            events[0],
            json!({"id":2,"session":"B","reason":"perm_changed","allowed":true})
        );
        assert!(br.recv_timeout(Duration::from_secs(1)).unwrap());
    }
    #[test]
    fn resolution_is_ordered_once_and_scoped_to_the_selected_family() {
        let mut g = Waiters::new();
        let mut events = Vec::new();
        let mut receivers = Vec::new();
        for (id, sid) in [(2, "child"), (1, "parent"), (3, "other")] {
            let (tx, rx) = channel();
            g.insert(id, Pending::new(sid, "flash", &json!({}), tx));
            receivers.push(rx);
        }
        let selected = |s: &str| matches!(s, "parent" | "child");
        assert_eq!(cancel(&mut g, selected, "stopped", |v| events.push(v)), 2);
        assert_eq!(cancel(&mut g, selected, "stopped", |_| panic!()), 0);
        assert_eq!(
            events[0],
            json!({"id":1,"session":"parent","reason":"stopped","allowed":false})
        );
        assert_eq!(events[1]["session"], "child");
        assert!(receivers[2].try_recv().is_err());
        assert_eq!(cancel(&mut g, |_| true, "deleted", |v| events.push(v)), 1);
        assert_eq!(events[2]["reason"], "deleted");
        assert!(receivers.iter().all(|r| r.try_recv() == Ok(false)));
    }

    #[test]
    fn timeout_and_decision_are_final() {
        for expired in [false, true] {
            let (tx, rx) = channel();
            let mut waiter = Pending::new("one", "flash", &json!({}), tx);
            if expired {
                waiter.expires = std::time::Instant::now();
            }
            let reason = waiter.cancel_reason().unwrap_or("decided");
            let mut event = Value::Null;
            waiter.finish(42, reason, !expired, |v| event = v);
            assert_eq!(event["reason"], if expired { "timeout" } else { "decided" });
            assert_eq!(event["allowed"], !expired);
            assert_eq!(rx.try_recv(), Ok(!expired));
        }
    }

    #[test]
    fn foreign_reply_or_grant_cannot_consume_or_expand_a_waiter() {
        let mut g = Waiters::new();
        let (tx, _) = channel();
        g.insert(
            1,
            Pending::new("A", "local_run", &json!({"cmd":"cargo test"}), tx),
        );
        assert!(take(&mut g, 1, Some("B"), Some("local_run")).is_err());
        assert!(take(&mut g, 1, Some("A"), Some("ssh_run")).is_err());
        assert!(take(&mut g, 1, None, Some("cmd:git")).is_err());
        let w = take(&mut g, 1, Some("A"), Some("cmd:cargo"))
            .unwrap()
            .unwrap();
        assert_eq!(w.sid, "A");
        assert_eq!(w.tool, "local_run");
    }
}
