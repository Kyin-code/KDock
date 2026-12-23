//! Bind approval replies and remembered grants to their originating waiter.
use super::{allow_cmd_matches, store, CURRENT_STOP};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc::Sender,
    Arc,
};

pub(super) struct Pending {
    pub sid: String,
    pub tool: String,
    cmd: Option<String>,
    expires: std::time::Instant,
    stop: Option<Arc<AtomicBool>>,
    pub tx: Sender<bool>,
}

pub(super) type Waiters = HashMap<u64, Pending>;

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
        }
    }
    pub fn cancelled(&self) -> bool {
        std::time::Instant::now() >= self.expires
            || self
                .stop
                .as_ref()
                .is_some_and(|s| s.load(Ordering::Acquire))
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

pub(super) fn change(waiters: &mut Waiters, sid: &str, perm: &str) -> usize {
    if !matches!(perm, "read" | "auto") {
        return 0;
    }
    let mut approved = 0;
    waiters.retain(|_, w| {
        if w.sid != sid {
            return true;
        }
        let allow = perm == "auto" && !w.cancelled();
        if w.tx.send(allow).is_ok() && allow {
            approved += 1;
        }
        false
    });
    approved
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::mpsc::channel;
    use std::time::Duration;
    #[test]
    fn downgrade_revokes_old_reply_without_affecting_other_sessions() {
        let mut g = Waiters::new();
        let (tx, rx) = channel();
        let (b, br) = channel();
        g.insert(1, Pending::new("A", "flash", &json!({}), tx));
        g.insert(2, Pending::new("B", "port_close", &json!({}), b));
        assert_eq!(change(&mut g, "A", "read"), 0);
        assert!(!rx.recv_timeout(Duration::from_secs(1)).unwrap());
        assert!(take(&mut g, 1, Some("A"), Some("flash")).unwrap().is_none());
        assert_eq!(change(&mut g, "B", "auto"), 1);
        assert!(br.recv_timeout(Duration::from_secs(1)).unwrap());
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
