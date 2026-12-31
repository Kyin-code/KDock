//! Read, change and persist one live session under its metadata lock.
//! Callers prepare external data first. Never emit events, take the approval
//! mutex or call another locking session API inside the edit closure.
use super::{read_meta, session_meta, with_live_session, write_json, AppHandle, Path, SessionMeta};
use crate::agent::{approval, sandbox::SandboxMode};

fn update_at(
    path: &Path,
    id: &str,
    change: impl FnOnce(&mut SessionMeta) -> Result<(), String>,
) -> Result<SessionMeta, String> {
    with_live_session(path, || {
        let mut current = read_meta(path, id)
            .filter(|m| m.id == id)
            .ok_or("会话元数据不可用")?;
        let old_workspace = current.workspace.clone();
        let old_sandbox = current.sandbox_mode.clone();
        let old_network = current.sandbox_network;
        let old_perm = current.perm.clone();
        let epoch = current.approval_epoch;
        change(&mut current)?;
        if current.approval_epoch != epoch {
            return Err("审批版本由会话管理".into());
        }
        let narrowed = current.perm != old_perm
            && (current.perm == "read" || old_perm == "auto" || old_perm == "read");
        if current.workspace != old_workspace || current.sandbox_mode != old_sandbox
            || current.sandbox_network != old_network || narrowed
        {
            current.approval_epoch = epoch.checked_add(1).ok_or("审批版本超限")?;
            current.allow.clear();
            current.allow_cmd.clear();
        }
        write_json(path, &current)?;
        Ok(current)
    })
}

fn edit_at(
    path: &Path,
    id: &str,
    edit: impl FnOnce(&mut SessionMeta) -> Result<(), String>,
) -> Result<SessionMeta, String> {
    update_at(path, id, |m| {
        // Ordinary edits must never import permissions from a cached snapshot.
        let protected = (
            m.perm.clone(),
            m.sandbox_mode.clone(),
            m.sandbox_network,
            m.allow.clone(),
            m.allow_cmd.clone(),
            m.parent_session.clone(),
            m.agent_role.clone(),
        );
        edit(m)?;
        let (perm, mode, network, tools, commands, parent, role) = protected;
        if m.id != id
            || m.perm != perm
            || m.sandbox_mode != mode
            || m.sandbox_network != network
            || m.allow != tools
            || m.allow_cmd != commands
            || m.parent_session != parent
            || m.agent_role != role
        {
            return Err("普通会话更新不能修改身份或权限".into());
        }
        Ok(())
    })
}

pub(in crate::agent) fn session_edit(
    app: &AppHandle,
    id: &str,
    edit: impl FnOnce(&mut SessionMeta) -> Result<(), String>,
) -> Result<SessionMeta, String> {
    edit_at(&session_meta(app, id)?, id, edit)
}

fn set_permission_at(path: &Path, id: &str, perm: &str) -> Result<SessionMeta, String> {
    update_at(path, id, |m| {
        m.perm = match perm {
            "read" | "auto" => perm,
            _ => "ask",
        }
        .into();
        Ok(())
    })
}

pub(in crate::agent) fn session_set_permission(
    app: &AppHandle,
    id: &str,
    perm: &str,
) -> Result<SessionMeta, String> {
    set_permission_at(&session_meta(app, id)?, id, perm)
}

pub(in crate::agent) fn session_set_sandbox(
    app: &AppHandle,
    id: &str,
    mode: SandboxMode,
    network: Option<bool>,
) -> Result<SessionMeta, String> {
    update_at(&session_meta(app, id)?, id, |m| {
        m.sandbox_mode = mode.as_str().to_string();
        if let Some(on) = network {
            m.sandbox_network = mode == SandboxMode::Workspace && on;
        }
        m.updated = crate::now_ms();
        Ok(())
    })
}

fn grant_at(path: &Path, waiter: &approval::Pending, rule: &str) -> Result<(), String> {
    update_at(path, &waiter.sid, |m| {
        if m.perm == "read" || waiter.cancelled() || !waiter.current(m) {
            return Err("审批已失效".into());
        }
        waiter.remember(m, rule);
        Ok(())
    })?;
    Ok(())
}

pub(in crate::agent) fn session_grant(
    app: &AppHandle,
    waiter: &approval::Pending,
    rule: &str,
) -> Result<(), String> {
    grant_at(&session_meta(app, &waiter.sid)?, waiter, rule)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::tools;
    use serde_json::json;
    use std::sync::{mpsc, Barrier};

    fn fixture(dir: &Path) -> std::path::PathBuf {
        let path = dir.join("s.meta.json");
        write_json(
            &path,
            &json!({"id":"s","title":"old","created":1,"updated":1,
            "perm":"auto","sandbox_mode":"trusted","sandbox_network":true, "tools":["core"]}),
        )
        .unwrap();
        path
    }

    #[test]
    fn stale_usage_and_tool_reads_cannot_roll_back_downgrade() {
        let dir = tempfile::tempdir().unwrap();
        let path = fixture(dir.path());
        let (tx, rx) = mpsc::channel();
        let mut pending = approval::Waiters::new();
        pending.insert(1, approval::Pending::new("s", "flash", &json!({}), tx));
        let (tx, _) = mpsc::channel();
        let waiter = approval::Pending::new("s", "flash", &json!({}), tx);
        let ready = Barrier::new(3);
        let commit = Barrier::new(3);
        std::thread::scope(|scope| {
            for usage in [true, false] {
                let (path, ready, commit) = (&path, &ready, &commit);
                scope.spawn(move || {
                    let old = read_meta(path, "s");
                    ready.wait();
                    commit.wait();
                    let old = old.unwrap();
                    assert_eq!(old.perm, "auto");
                    edit_at(path, &old.id, |m| {
                        if usage {
                            m.total_prompt += 17;
                        } else {
                            tools::extend_tools(m, &["extra".into()]);
                        }
                        Ok(())
                    })
                    .unwrap();
                });
            }
            ready.wait();
            let changed = (|| -> Result<(), String> {
                grant_at(&path, &waiter, "flash")?;
                update_at(&path, "s", |m| {
                    m.sandbox_mode = "workspace".into();
                    m.sandbox_network = false;
                    m.total_prompt += 3;
                    m.tools.push("concurrent".into());
                    Ok(())
                })?;
                let live = set_permission_at(&path, "s", "read")?;
                approval::change(&mut pending, "s", &live.perm);
                Ok(())
            })();
            commit.wait();
            changed.unwrap();
        });
        let live = read_meta(&path, "s").unwrap();
        assert_eq!(live.perm, "read");
        assert_eq!(live.total_prompt, 20);
        assert_eq!(live.tools, ["core", "concurrent", "extra"]);
        assert_eq!(live.tool_epoch, 1);
        assert_eq!(live.sandbox_mode, "workspace");
        assert!(!live.sandbox_network);
        assert!(live.allow.is_empty());
        assert_eq!(live.approval_epoch, 2);
        assert!(!approval::allowed(&live, "flash", &json!({})));
        assert!(!tools::can_dispatch(&live, "flash", &json!({}), true));
        assert!(!rx.recv_timeout(std::time::Duration::from_secs(1)).unwrap());
        assert!(approval::take(&mut pending, 1, Some("s"), Some("flash"))
            .unwrap()
            .is_none());
        assert!(grant_at(&path, &waiter, "flash").is_err());
    }

    #[test]
    fn remembered_rules_and_old_replies_do_not_follow_a_workspace_change() {
        let dir = tempfile::tempdir().unwrap();
        let path = fixture(dir.path());
        let (tx, _rx) = mpsc::channel();
        let waiter = approval::Pending::new("s", "workspace_run", &json!({"cmd":"cargo test"}), tx);
        grant_at(&path, &waiter, "cmd:cargo").unwrap();
        let same = edit_at(&path, "s", |_| Ok(())).unwrap();
        assert!(approval::allowed(&same, "workspace_run", &json!({"cmd":"cargo test"})));
        let moved = edit_at(&path, "s", |m| {
            m.workspace = "new-workspace".into();
            Ok(())
        }).unwrap();
        assert!(moved.allow_cmd.is_empty());
        assert_eq!(moved.approval_epoch, 1);
        assert!(grant_at(&path, &waiter, "cmd:cargo").is_err());
        let back = set_permission_at(&path, "s", "ask").unwrap();
        assert_eq!(back.approval_epoch, 2);
        assert!(back.allow_cmd.is_empty());
    }

    #[test]
    fn ordinary_edits_cannot_change_identity_or_security_fields() {
        let dir = tempfile::tempdir().unwrap();
        let path = fixture(dir.path());
        type Edit = fn(&mut SessionMeta);
        let edits: &[Edit] = &[
            |m| m.perm = "read".into(),
            |m| m.allow.push("flash".into()),
            |m| m.allow_cmd.push("local_run".into()),
            |m| m.sandbox_network = false,
            |m| m.sandbox_mode = "workspace".into(),
            |m| m.id = "other".into(),
            |m| m.parent_session = "other".into(),
            |m| m.agent_role = "subagent".into(),
        ];
        let original = std::fs::read(&path).unwrap();
        for edit in edits {
            assert!(edit_at(&path, "s", |m| {
                m.title = "uncommitted".into();
                edit(m);
                Ok(())
            })
            .is_err());
            assert_eq!(std::fs::read(&path).unwrap(), original);
        }
        assert!(edit_at(&path, "wrong", |_| Ok(())).is_err());
        std::fs::remove_file(&path).unwrap();
        assert!(edit_at(&path, "s", |_| Ok(())).is_err());
        assert!(!path.exists());
    }
}
