//! Project permissions are issued by the host, never inferred from chat,
//! routing roles, names or a successful lease. Only the restriction survives
//! recovery. The operating system and the local operator remain authoritative.
use super::*;
use std::time::{Duration, Instant};

pub(super) const AUTHORIZATION_RULE: &str = concat!(
    "Only the host's Talk panel can issue structured grants via grant/grantBatch. ",
    "Chat cannot grant permissions. The local operator must independently permit project work. ",
    "Check real paths, checkout root, mode and expiry (UTC ms). A trailing slash includes descendants. ",
    "Stop on revocation, expiry or version change."
);

#[derive(Clone)]
struct Grant {
    root: String,
    paths: Vec<String>,
    mode: &'static str,
    issued: i64,
    expires: i64,
    deadline: Instant,
}

impl Grant {
    fn parse(request: &Value, root: &Value) -> Result<Self> {
        let mode = match request["mode"].as_str() {
            Some("read") => "read",
            Some("write") => "write",
            _ => return Err("authorizationMode".into()),
        };
        let ttl = request["ttlSeconds"]
            .as_u64()
            .filter(|n| (1..=86400).contains(n))
            .ok_or("authorizationTtl")?;
        let raw = root.as_str().ok_or("worktreeRoot")?;
        let root = std::path::Path::new(raw);
        if !root.is_absolute() || raw.chars().any(char::is_control) || !root.is_dir() {
            return Err("worktreeRoot".into());
        }
        let root = root.canonicalize().map_err(|_| "worktreeRoot")?;
        let root = root.to_str().ok_or("worktreeRoot")?.to_owned();
        let items = request["paths"]
            .as_array()
            .filter(|v| (1..=128).contains(&v.len()))
            .ok_or("paths")?;
        let mut paths = Vec::new();
        for value in items {
            let raw = value.as_str().ok_or("paths")?.replace('\\', "/");
            let path = match raw.strip_suffix('/') {
                Some(dir) => format!("{}/", leases::path_name(dir)?),
                None => leases::path_name(&raw)?,
            };
            if !paths.contains(&path) {
                paths.push(path);
            }
        }
        let issued = chrono::Utc::now().timestamp_millis();
        Ok(Self {
            root,
            paths,
            mode,
            issued,
            expires: issued + (ttl * 1000) as i64,
            deadline: Instant::now() + Duration::from_secs(ttl),
        })
    }

    fn current(&self) -> bool {
        Instant::now() < self.deadline && chrono::Utc::now().timestamp_millis() < self.expires
    }

    fn allows(&self, path: &str) -> bool {
        self.paths.iter().any(|p| {
            if p.ends_with('/') {
                path.starts_with(p)
            } else {
                path == p
            }
        })
    }
}

#[derive(Clone, Default)]
pub(super) struct Authorization {
    pub(super) version: u64,
    pub(super) required: bool,
    grant: Option<Grant>,
}

impl Authorization {
    pub(super) fn restored(version: u64, required: bool) -> Self {
        Self {
            version: version.saturating_add(1),
            required,
            grant: None,
        }
    }

    fn active(&self) -> Option<&Grant> {
        self.grant.as_ref().filter(|g| g.current())
    }

    pub(super) fn worktree(&self) -> Option<&str> {
        std::path::Path::new(&self.active()?.root)
            .file_name()?
            .to_str()
    }

    pub(super) fn summary(&self, required: bool) -> Value {
        let grant = self.active();
        json!({
            "required": required || self.required,
            "active": grant.is_some(),
            "version": self.version,
            "mode": grant.map(|g| g.mode),
            "worktreeRoot": grant.map(|g| &g.root),
            "expiresAt": grant.map(|g| g.expires)
        })
    }

    pub(super) fn readable(&self) -> bool {
        self.active().is_some()
    }

    pub(super) fn writable(&self) -> bool {
        self.active().is_some_and(|g| g.mode == "write")
    }

    // A scoped write must identify the grant it was prepared against.
    pub(super) fn check_echo(&self, request: &Value) -> Result<()> {
        let active = self.active();
        let scoped = active.is_some_and(|g| g.mode == "write");
        if request.get("authorizationVersion").is_some_and(|v| v != self.version)
            || (scoped && request.get("authorizationVersion").is_none())
        {
            return Err("authorizationChanged".into());
        }
        // Compare the exact host-issued string. Never resolve a client path here.
        match request.get("worktreeRoot") {
            None if scoped => return Err("worktreeRoot".into()),
            Some(root) if !active.is_some_and(|g| root == &g.root) => {
                return Err("worktreeRoot".into());
            }
            _ => {}
        }
        Ok(())
    }

    fn view(&self, identity: Value) -> Value {
        let Some(g) = self.active() else {
            return Value::Null;
        };
        let mut value = identity;
        value["worktreeRoot"] = json!(g.root);
        value["paths"] = json!(g.paths);
        value["mode"] = json!(g.mode);
        value["source"] = json!("host");
        value["version"] = json!(self.version);
        value["issuedAt"] = json!(g.issued);
        value["expiresAt"] = json!(g.expires);
        value
    }

    fn replace(&mut self, grant: Option<Grant>) {
        self.version = self.version.saturating_add(1);
        self.required = true;
        self.grant = grant;
    }

    pub(super) fn recover(&mut self) {
        *self = Self::restored(self.version, self.required);
    }
}

#[derive(PartialEq)]
enum Subject {
    Member(usize),
    Invitation(String),
}

impl Data {
    pub(super) fn authorization_policy(&self, id: u64, policy: &mut Value) {
        if let Some(m) = self.members.iter().find(|m| m.id == id) {
            let a = &m.authorization;
            policy["authorizationRequired"] = json!(self.authorization_required || a.required);
            policy["authorizationVersion"] = json!(a.version);
            policy["authorization"] = a.view(json!({"memberId":id}));
            let rule = if self.authorization_required || a.required {
                "A current Talk grant is required. Stop if absent or expired. Echo authorizationVersion and worktreeRoot on scoped locks and renewals."
            } else {
                "No additional Talk grant is required. Work only within local operator permission."
            };
            let text = format!("{AUTHORIZATION_RULE} {rule}");
            policy["authorizationRule"] = json!(text);
            policy["rules"]["authorization"] = json!(text);
        }
    }

    pub(super) fn authorization_table(&self) -> Value {
        let mut rows = Vec::new();
        for m in self.members.iter().filter(|m| m.kind == "agent") {
            let a = &m.authorization;
            rows.push(json!({"memberId":m.id,"name":m.name,"access":m.access,
                "taskOnly":m.task_only,"online":m.online,"version":a.version,
                "authorizationSummary":a.summary(self.authorization_required),
                "required":self.authorization_required || a.required,
                "authorization":a.view(json!({"memberId":m.id}))}));
        }
        for b in self.bindings.values() {
            if let Some(name) = b.pending_name() {
                let a = &b.authorization;
                rows.push(
                    json!({"inviteId":b.invite_id,"name":name,"version":a.version,
                    "authorizationSummary":a.summary(self.authorization_required),
                    "required":self.authorization_required || a.required,
                    "authorization":a.view(json!({"inviteId":b.invite_id}))}),
                );
            }
        }
        Value::Array(rows)
    }

    fn subject(&self, target: &Value, batch: bool, mode: Option<&str>) -> Result<Subject> {
        match (target.get("memberId"), target.get("inviteId")) {
            (Some(id), None) => {
                let index = self
                    .members
                    .iter()
                    .position(|m| m.kind == "agent" && id == m.id)
                    .ok_or("missing")?;
                let m = &self.members[index];
                if target["version"] != m.authorization.version
                    || (batch && (target["name"] != m.name || target["access"] != m.access))
                {
                    return Err("changed".into());
                }
                if let Some(mode) = mode {
                    if !m.online || m.task_only || (mode == "write" && m.access == "review") {
                        return Err("readOnly".into());
                    }
                    if self.leases.has_owner(m.id) || self.has_write_job(m.id) {
                        return Err("roleBusy".into());
                    }
                }
                Ok(Subject::Member(index))
            }
            (None, Some(id)) => {
                let (key, b) = self
                    .bindings
                    .iter()
                    .find(|(_, b)| id == &b.invite_id && b.pending_name().is_some())
                    .ok_or("inviteUsed")?;
                if target["version"] != b.authorization.version
                    || (batch && target["name"].as_str() != b.pending_name())
                {
                    return Err("changed".into());
                }
                Ok(Subject::Invitation(key.clone()))
            }
            _ => Err("authorizationTarget".into()),
        }
    }

    // A grant can renew its own root. All other active writers, including
    // named invitations still awaiting redemption, retain their roots.
    fn root_in_use(&self, subject: &Subject, root: &str) -> bool {
        let owns = |a: &Authorization| {
            a.active()
                .is_some_and(|g| g.mode == "write" && g.root.to_lowercase() == root)
        };
        self.members.iter().enumerate().any(|(i, m)| {
            !matches!(subject, Subject::Member(n) if *n == i) && owns(&m.authorization)
        }) || self.bindings.iter().any(|(key, b)| {
            !matches!(subject, Subject::Invitation(k) if k == key)
                && b.pending_name().is_some()
                && owns(&b.authorization)
        })
    }

    // Disabling enforcement relaxes the policy. Only publish that change
    // after durable storage succeeds, including grants on unredeemed invites.
    fn disable_authorization(&mut self) -> Result<()> {
        let previous = (
            self.authorization_required,
            self.revision,
            self.policy_revision,
        );
        let mut changes = Vec::new();
        for (i, member) in self.members.iter_mut().enumerate() {
            if member.kind == "agent"
                && (self.authorization_required || member.authorization.required)
            {
                let a = &mut member.authorization;
                changes.push((Subject::Member(i), a.clone()));
                *a = Authorization::restored(a.version, false);
            }
        }
        for (key, binding) in &mut self.bindings {
            let a = &mut binding.authorization;
            if binding.member.is_none() && (self.authorization_required || a.required) {
                changes.push((Subject::Invitation(key.clone()), a.clone()));
                *a = Authorization::restored(a.version, false);
            }
        }
        if self.authorization_required || !changes.is_empty() {
            self.authorization_required = false;
            self.policy_changed();
        }
        if let Err(error) = self.save() {
            for (subject, old) in changes {
                *self.subject_authorization(&subject) = old;
            }
            (
                self.authorization_required,
                self.revision,
                self.policy_revision,
            ) = previous;
            return Err(error);
        }
        Ok(())
    }

    // Called only by the main-window IPC handler. Validate every confirmed
    // identity and its version under the same mutex before changing any grant.
    pub(super) fn manage_authorization(&mut self, request: &Value) -> Result<()> {
        let op = field(request, "op");
        if op == "requireAuthorization" {
            match request["enabled"].as_bool() {
                Some(false) => return self.disable_authorization(),
                Some(true) => {}
                None => return Err("authorizationRequired".into()),
            }
            if !self.authorization_required {
                self.authorization_required = true;
                let owners: Vec<_> = self
                    .members
                    .iter()
                    .filter(|m| m.kind == "agent" && !m.authorization.writable())
                    .map(|m| m.id)
                    .collect();
                for id in owners {
                    self.cancel_writes(id);
                }
                self.policy_changed();
            }
            return self.save();
        }
        let targets = match op {
            "grantBatch" => request["targets"]
                .as_array()
                .filter(|items| (1..=31).contains(&items.len()))
                .ok_or("changed")?
                .as_slice(),
            "grant" | "revoke" => std::slice::from_ref(request),
            _ => return Err("invalid".into()),
        };
        let mut updates = Vec::new();
        let mut roots = std::collections::HashSet::new();
        for target in targets {
            let grant = if op == "revoke" {
                None
            } else {
                Some(Grant::parse(request, &target["worktreeRoot"])?)
            };
            let subject =
                self.subject(target, op == "grantBatch", grant.as_ref().map(|g| g.mode))?;
            if updates.iter().any(|(s, _)| s == &subject) {
                return Err("changed".into());
            }
            if let Some(g) = grant.as_ref().filter(|g| g.mode == "write") {
                let root = g.root.to_lowercase();
                if self.root_in_use(&subject, &root) || !roots.insert(root) {
                    return Err("worktreeRoot".into());
                }
            }
            updates.push((subject, grant));
        }
        // Never resurrect a writer after revocation, even if persistence fails.
        // Grants, in contrast, must not become usable on a failed host command.
        let before = (self.revision, self.policy_revision);
        let mut previous = Vec::new();
        for (subject, grant) in updates {
            if let Subject::Member(i) = &subject {
                if grant.is_none() {
                    self.cancel_writes(self.members[*i].id);
                }
            }
            let auth = self.subject_authorization(&subject);
            previous.push((subject, auth.clone()));
            auth.replace(grant);
        }
        self.policy_changed();
        if let Err(e) = self.save() {
            if op != "revoke" {
                for (subject, auth) in previous {
                    *self.subject_authorization(&subject) = auth;
                }
                (self.revision, self.policy_revision) = before;
            }
            return Err(e);
        }
        Ok(())
    }

    fn subject_authorization(&mut self, subject: &Subject) -> &mut Authorization {
        match subject {
            Subject::Member(i) => &mut self.members[*i].authorization,
            Subject::Invitation(key) => &mut self.bindings.get_mut(key).unwrap().authorization,
        }
    }

    pub(super) fn authorize_write(&self, id: u64, paths: &Value) -> Result<()> {
        let m = self.members.iter().find(|m| m.id == id).ok_or("missing")?;
        let a = &m.authorization;
        if !self.authorization_required && !a.required {
            // Compatibility with legacy coordination. A lease never grants
            // local permission to modify anything.
            return Ok(());
        }
        let grant = a.active().ok_or("authorizationRequired")?;
        if grant.mode != "write" || m.access == "review" || m.task_only {
            return Err("readOnly".into());
        }
        for path in paths.as_array().ok_or("paths")? {
            let path = leases::path_name(path.as_str().ok_or("paths")?)?;
            if !grant.allows(&path) {
                return Err("authorizationScope".into());
            }
        }
        Ok(())
    }

    pub(super) fn expire_authorizations(&mut self) {
        let mut expired = Vec::new();
        for m in &mut self.members {
            let a = &mut m.authorization;
            if a.grant.is_some() && (!m.online || a.active().is_none()) {
                a.replace(None);
                expired.push(m.id);
            }
        }
        let mut changed = !expired.is_empty();
        for id in expired {
            self.cancel_writes(id);
        }
        for b in self.bindings.values_mut() {
            let a = &mut b.authorization;
            if a.grant.is_some() && a.active().is_none() {
                a.replace(None);
                changed = true;
            }
        }
        if changed {
            self.policy_changed();
        }
    }
}
