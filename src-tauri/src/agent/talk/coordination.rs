//! Host-selected routing, independent of model names and the goal turn order.
use super::*;

// Returned to external clients at discovery and on every read, including
// reconnects. This is a coordination rule, never a grant of filesystem access.
pub(super) const WORKTREE_RULE: &str = concat!(
    "For parallel Git edits, give each authorized writer a dedicated Git worktree and branch from the agreed base. ",
    "Before writing, verify the assigned root, branch and base locally. Never edit the primary or another writer's checkout. ",
    "If isolation is missing or mismatched, stop and report blocked. Outside Git use a single writer. ",
    "Keep using repository-relative room locks across worktrees. CR stays read-only. ",
    "Report branch, tests and conflicts. Only an explicitly authorized integrator may merge. ",
    "Never create, switch, remove, commit or push without local authorization."
);

impl Data {
    pub(super) fn set_reporter(&mut self, id: u64) -> Result<()> {
        if id != 0
            && (!self.bindings.values().any(|b| b.member == Some(id))
                || !self
                    .members
                    .iter()
                    .any(|m| m.id == id && m.online && m.access != "review"))
        {
            return Err("reporter".into());
        }
        self.begin_edit();
        self.reporter = (id != 0).then_some(id);
        self.policy_changed();
        Ok(())
    }

    fn access_change(&self, id: u64, mode: &str) -> Result<(usize, &'static str)> {
        let access = match mode {
            "focused" => "focused",
            "review" => "review",
            "open" => "open",
            _ => return Err("access".into()),
        };
        if self.reporter == Some(id)
            || self.has_work(id)
            || self.leases.has_owner(id)
            || self.is_participant(id)
        {
            return Err("roleBusy".into());
        }
        let index = self
            .members
            .iter()
            .position(|m| m.kind == "agent" && m.id == id)
            .ok_or("missing")?;
        if access == "review" && self.members[index].authorization.writable() {
            return Err("revokeFirst".into());
        }
        Ok((index, access))
    }

    pub(super) fn set_access(&mut self, id: u64, mode: &str) -> Result<()> {
        let (index, access) = self.access_change(id, mode)?;
        self.stage_identity();
        self.members[index].access = access;
        self.policy_changed();
        Ok(())
    }

    // Validate the entire confirmed roster under the room mutex. Unrelated
    // chat and heartbeat revisions should not invalidate a host confirmation.
    pub(super) fn set_access_batch(&mut self, request: &Value) -> Result<()> {
        let targets = request["targets"]
            .as_array()
            .filter(|items| (1..=31).contains(&items.len()))
            .ok_or("changed")?;
        let mut changes = Vec::new();
        for target in targets {
            let id = target["id"].as_u64().ok_or("changed")?;
            let (index, access) = self.access_change(id, field(request, "access"))?;
            let member = &self.members[index];
            if target["name"] != member.name
                || target["access"] != member.access
                || changes.iter().any(|&(i, _, _)| i == index)
            {
                return Err("changed".into());
            }
            changes.push((index, member.access, access));
        }
        let previous = (self.revision, self.policy_revision);
        for &(index, _, access) in &changes {
            self.members[index].access = access;
        }
        self.policy_changed();
        if let Err(error) = self.save() {
            for (index, original, _) in changes {
                self.members[index].access = original;
            }
            (self.revision, self.policy_revision) = previous;
            return Err(error);
        }
        Ok(())
    }

    pub(super) fn policy_changed(&mut self) {
        self.revision += 1;
        self.policy_revision = self.revision;
        self.wait_event.notify_all();
    }

    pub(super) fn full_context(&self, id: u64) -> bool {
        self.reporter == Some(id)
            || self.members.iter().any(|m| {
                m.id == id && (m.kind == "human" || m.kind == "host" || m.access != "focused")
            })
    }

    // Keep assignment routing authoritative even when its brief names other
    // agents. Old messages retain their original audience after role changes.
    pub(super) fn visible_to(&self, id: u64, msg: &Value) -> bool {
        // Check private history before author and room-wide privileges, even
        // when a former group member now serves as the reporter or reviewer.
        if msg.get("groupId").is_some() {
            return self.group_visible(id, msg);
        }
        if msg["author"] == id || self.full_context(id) {
            return true;
        }
        if let Some(assigned) = msg["assignments"].as_array() {
            return assigned.iter().any(|a| a["owner"] == id);
        }
        if let Some(team) = msg["audience"].as_array() {
            return team.iter().any(|n| *n == id);
        }
        if let Some(ids) = msg["mentions"].as_array() {
            return ids.iter().any(|n| *n == id);
        }
        msg["kind"] == "host" && msg["reportTo"].is_null()
    }

    pub(super) fn policy(&self, id: u64) -> Value {
        let access = self
            .members
            .iter()
            .find(|m| m.id == id)
            .map(|m| m.access)
            .unwrap_or("focused");
        let reporter = self
            .reporter
            .and_then(|n| self.members.iter().find(|m| m.id == n));
        let routing = if self.reporter == Some(id) {
            "You are the sole reporter. Coordinate peers with @Name. Consolidate progress, blockers and completion for the host. Answer host questions, do not echo every update. Read recent context if needed."
        } else if reporter.is_some() {
            "Report progress and blockers to the reporter, not the host. Answer direct mentions. Leave general host questions to the reporter."
        } else {
            "Answer relevant host questions and direct mentions. Do not acknowledge unrelated posts."
        };
        let work = match access {
            "review" => "Code reviewer. Read only the locally authorized review scope. Never edit files or claim write leases.",
            _ => "Only inspect files for your own explicitly authorized work. Never inspect peers' work on your own. Before editing acquire a write lease for each project-relative file, include taskId=assignment.id on lock and unlock during tasks, renew every 60s and stop if denied. Re-read after acquiring. Release when done.",
        };
        let mut policy = json!({"access":access,"isReporter":self.reporter==Some(id),
            "reporter":reporter.map(|m|json!({"id":m.id,"name":m.name})),
            "routing":routing,"work":work,"worktree":WORKTREE_RULE,"exit":removal::EXIT_RULE,
            "idle":"When idle only wait. Do not browse files, processes or other agents' work. Chat and roles do not grant local permissions."});
        self.authorization_policy(id, &mut policy);
        policy
    }

    // Do not let a late renewal or unlock from a cancelled job affect a
    // successor assigned to the same member. Unassigned chat work has no ID.
    pub(super) fn lease_request(
        &mut self,
        id: u64,
        action: &str,
        request: &Value,
    ) -> Result<Value> {
        let assignment = self.assignment(id);
        if request["taskId"] != assignment["id"] {
            return Err("staleTask".into());
        }
        if action == "lock" {
            let m = self.members.iter().find(|m| m.id == id).ok_or("access")?;
            if request.get("authorizationVersion").is_none() && m.authorization.writable() {
                self.authorize_write(id, &request["paths"])?;
            }
            m.authorization.check_echo(request)?;
        }
        self.file_action(id, action, &request["paths"])
    }

    pub(super) fn file_action(&mut self, id: u64, action: &str, paths: &Value) -> Result<Value> {
        // Leases are process-local. Flush durable changes before mutating the
        // shared lease table so an unrelated failed save cannot release a file.
        self.save()?;
        let m = self
            .members
            .iter()
            .find(|m| m.id == id && m.kind == "agent")
            .ok_or("access")?;
        let result = match action {
            "lock" if m.access == "review" || m.task_only => return Err("readOnly".into()),
            "lock" => {
                self.authorize_write(id, paths)?;
                self.leases.acquire(id, paths)?
            }
            "unlock" => self.leases.release(id, paths)?,
            _ => return Err("invalid".into()),
        };
        if result["ok"] == true {
            if action == "lock" {
                self.mark_write_job(id);
            }
            self.transient_change();
        }
        Ok(result)
    }
}

#[cfg(test)]
#[path = "access_batch_tests.rs"]
mod access_batch_tests;
