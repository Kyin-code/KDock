use super::*;
use std::time::{Duration, Instant};

#[derive(Clone)]
pub(super) struct Goal {
    objective: String,
    team: Vec<u64>,
    limit: u64,
    turn: u64,
    pub(super) ticket: u64,
    status: &'static str,
    proposal: Option<String>,
    approvals: Vec<u64>,
    since: Instant,
}

impl Goal {
    pub(super) fn restore(v: &Value) -> Result<Self> {
        let status = match field(v, "status") {
            "running" | "interrupted" => "interrupted",
            "consensus" => "consensus",
            "stopped" => "stopped",
            "limit" => "limit",
            "left" => "left",
            "timeout" => "timeout",
            "error" => "error",
            _ => return Err("storage".into()),
        };
        Ok(Self {
            status,
            objective: field(v, "objective").to_owned(),
            team: serde_json::from_value(v["team"].clone()).map_err(|_| "storage")?,
            turn: v["turn"].as_u64().ok_or("storage")?,
            limit: v["limit"].as_u64().ok_or("storage")?,
            ticket: v["ticket"].as_u64().ok_or("storage")?,
            proposal: v["proposal"].as_str().map(str::to_owned),
            approvals: serde_json::from_value(v["approvals"].clone()).map_err(|_| "storage")?,
            since: Instant::now(),
        })
    }
    pub(super) fn view(&self) -> Value {
        json!({"objective":self.objective,"team":self.team,"limit":self.limit,"turn":self.turn,
            "ticket":self.ticket,"status":self.status,"proposal":self.proposal,"approvals":self.approvals})
    }

    pub(super) fn includes(&self, id: u64) -> bool {
        self.team.contains(&id)
    }

    pub(super) fn running(&self) -> bool {
        self.status == "running"
    }

    fn invalidate(&mut self) {
        self.proposal = None;
        self.approvals.clear();
    }

    fn prompt(&self, data: &Data, agent: &Member) -> Vec<Value> {
        let mut messages = data.prompt(agent);
        let team: Vec<_> = data
            .members
            .iter()
            .filter(|m| self.team.contains(&m.id))
            .map(|m| json!({"id":m.id,"name":m.name}))
            .collect();
        let context = json!({"goal":self.objective,"team":team,"yourId":agent.id,
            "turn":self.turn,"limit":self.limit,"currentProposal":self.proposal,"approvedBy":self.approvals});
        let mut system = messages[0]["content"].as_str().unwrap().to_owned();
        system.push_str(r#"
Work autonomously toward the host's goal. Respond to specific points from peers. Ask another agent for an independent check or resolve their objection. Return ONLY a JSON object {"text":"your public reply","decision":"discuss","next":2}. next is an optional numeric teammate ID other than yourself. Choose one decision:
discuss = ask a targeted question or identify an unresolved issue. This clears the proposal.
propose = put a complete, actionable, standalone solution in text. Replaces the proposal and counts as your approval.
agree = independently verify the EXACT current proposal against the goal and explain why it works in text. Use only if a proposal exists and no changes are needed.
Aim to propose early enough for others to review. On the last turn, if no agreement is possible, summarize the best plan and remaining disagreements. Never claim real-world execution."#);
        messages[0]["content"] = json!(system);
        messages[1]["content"] = json!(format!(
            "{}\nHost goal and turn state: {}",
            messages[1]["content"].as_str().unwrap(),
            context
        ));
        messages
    }
}

impl Data {
    pub(super) fn is_participant(&self, id: u64) -> bool {
        self.goal
            .as_ref()
            .is_some_and(|g| g.running() && g.includes(id))
    }

    pub(super) fn start_goal(&mut self, objective: &str, limit: u64) -> Result<Arc<AtomicBool>> {
        if self.speaker.is_some() {
            return Err("busy".into());
        }
        let team: Vec<_> = self
            .members
            .iter()
            .filter(|m| m.goals && m.online && !m.worker_auth_error)
            .map(|m| m.id)
            .collect();
        if team.len() < 2 {
            return Err("team".into());
        }
        if objective.is_empty()
            || objective.chars().count() > 600
            || !(team.len() as u64..=60).contains(&limit)
        {
            return Err("goal".into());
        }
        self.begin_edit();
        self.errors.clear();
        self.speaker = Some(team[0]);
        self.wait_event.notify_all();
        let stop = Arc::new(AtomicBool::new(false));
        self.stop = Some(stop.clone());
        self.revision += 1;
        self.goal = Some(Goal {
            objective: objective.into(),
            team,
            limit,
            turn: 1,
            ticket: self.revision,
            status: "running",
            proposal: None,
            approvals: vec![],
            since: Instant::now(),
        });
        Ok(stop)
    }

    pub(super) fn end_goal(&mut self, status: &'static str) {
        if let Some(g) = self.goal.as_mut().filter(|g| g.running()) {
            g.status = status;
            self.cancel();
        }
    }

    pub(super) fn interject(&mut self, id: u64, text: &str) -> Result<()> {
        if id != 1 {
            return Err("access".into());
        }
        self.post(id, text)?;
        // A new constraint must be seen before the team can endorse a proposal.
        if let Some(g) = self.goal.as_mut().filter(|g| g.running()) {
            g.invalidate();
            g.ticket = self.revision;
            g.since = Instant::now();
            let message = self.messages.back_mut().unwrap();
            message["audience"] = json!(g.team);
            message["goalConstraint"] = json!(true);
        }
        Ok(())
    }

    pub(super) fn leave(&mut self, id: u64) {
        self.bindings
            .retain(|_, b| b.member != Some(id) && b.resume != Some(id));
        if self.reporter == Some(id) {
            self.reporter = None;
            self.policy_changed();
        }
        self.leases.drop_owner(id);
        self.cancel_jobs(Some(id), None, "offline");
        if self.speaker == Some(id) && !self.is_participant(id) {
            self.cancel();
        }
        self.drop_reviewer(id, "left");
        self.members.retain(|m| m.id != id);
        self.wait_event.notify_all();
        self.revision += 1;
    }

    pub(super) fn drop_reviewer(&mut self, id: u64, reason: &'static str) {
        let Some(g) = self
            .goal
            .as_mut()
            .filter(|g| g.running() && g.team.contains(&id))
        else {
            return;
        };
        if g.team.len() <= 2 {
            self.end_goal(reason);
            return;
        }
        g.team.retain(|&n| n != id);
        g.invalidate();
        self.revision += 1;
        g.ticket = self.revision;
        if self.speaker == Some(id) {
            self.speaker = Some(g.team[0]);
        }
        g.since = Instant::now();
    }

    pub(super) fn goal_heartbeat(&mut self, id: u64, ticket: u64) -> Result<()> {
        let g = self
            .goal
            .as_mut()
            .filter(|g| g.running())
            .ok_or("inactive")?;
        if self.speaker != Some(id) || g.ticket != ticket {
            return Err("turn".into());
        }
        g.since = Instant::now();
        Ok(())
    }

    pub(super) fn goal_reply(&mut self, id: u64, payload: &Value) -> Result<()> {
        let g = self
            .goal
            .as_ref()
            .filter(|g| g.running())
            .ok_or("inactive")?;
        if self.speaker != Some(id) || payload["ticket"].as_u64() != Some(g.ticket) {
            return Err("turn".into());
        }
        let text = field(payload, "text");
        self.post(id, text)?;
        let g = self.goal.as_mut().unwrap();
        let decision = match field(payload, "decision") {
            "propose" => {
                g.proposal = Some(text.into());
                g.approvals = vec![id];
                "propose"
            }
            "agree" if g.proposal.is_some() => {
                if !g.approvals.contains(&id) {
                    g.approvals.push(id);
                }
                "agree"
            }
            _ => {
                g.invalidate();
                "discuss"
            }
        };
        let post = self.messages.back_mut().unwrap();
        post["decision"] = json!(decision);
        post["goalObjective"] = json!(g.objective);
        post["goalStart"] = json!(g.turn == 1);
        post["audience"] = json!(g.team);
        if g.approvals.len() == g.team.len() {
            post["consensus"] = json!(g.proposal);
            self.end_goal("consensus");
            return Ok(());
        }
        if g.turn >= g.limit {
            self.end_goal("limit");
            return Ok(());
        }
        // Route to the requested peer when eligible, otherwise rotate to an
        // outstanding reviewer. A speaker cannot hand the floor to itself.
        let eligible = |n: &u64| *n != id && g.team.contains(n) && !g.approvals.contains(n);
        let pos = g.team.iter().position(|&n| n == id).unwrap();
        let next = payload["next"]
            .as_u64()
            .filter(eligible)
            .or_else(|| {
                g.team
                    .iter()
                    .cycle()
                    .skip(pos + 1)
                    .take(g.team.len())
                    .copied()
                    .find(eligible)
            })
            .unwrap();
        post["next"] = json!(next);
        self.speaker = Some(next);
        g.turn += 1;
        g.ticket = self.revision;
        g.since = Instant::now();
        Ok(())
    }
}

impl Room {
    pub(super) fn collaborate(
        &self,
        stop: &AtomicBool,
        mut generate: impl FnMut(&Member, &[Value]) -> Result<String>,
    ) {
        loop {
            let (agent, ticket, prompt) = {
                let mut d = self.data.lock().unwrap();
                if stop.load(Ordering::Acquire) {
                    return;
                }
                let Some(g) = d.goal.as_ref().filter(|g| g.running()) else {
                    return;
                };
                let Some(agent) = d.members.iter().find(|m| Some(m.id) == d.speaker) else {
                    d.end_goal("left");
                    let _ = d.save();
                    return;
                };
                if agent.kind == "agent" {
                    // External clients poll and submit their own turns via HTTP.
                    if g.since.elapsed() >= Duration::from_secs(90) {
                        let id = agent.id;
                        d.drop_reviewer(id, "timeout");
                        let _ = d.save();
                        continue;
                    }
                    drop(d);
                    std::thread::sleep(Duration::from_millis(200));
                    continue;
                }
                (agent.clone(), g.ticket, g.prompt(&d, agent))
            };
            let reply = generate(&agent, &prompt);
            let mut d = self.data.lock().unwrap();
            if stop.load(Ordering::Acquire) {
                return;
            }
            if d.speaker != Some(agent.id) {
                continue;
            }
            let result = reply.and_then(|text| {
                let trimmed = text.trim();
                let raw = trimmed
                    .strip_prefix("```json")
                    .or_else(|| trimmed.strip_prefix("```"))
                    .unwrap_or(trimmed);
                let raw = raw.strip_suffix("```").unwrap_or(raw).trim();
                let mut parsed = serde_json::from_str::<Value>(raw)
                    .ok()
                    .filter(|v| v["text"].is_string())
                    .unwrap_or_else(|| json!({"text":trimmed,"decision":"discuss"}));
                parsed["ticket"] = json!(ticket);
                if d.goal.as_ref().is_some_and(|g| g.ticket != ticket) {
                    // An interjection arrived during generation. Count the call
                    // against the budget, but never endorse a stale solution.
                    parsed["decision"] = json!("discuss");
                    parsed["ticket"] = json!(d.goal.as_ref().unwrap().ticket);
                }
                d.goal_reply(agent.id, &parsed)
            });
            if result.is_err() {
                d.errors.push(agent.name);
                d.end_goal("error");
                let _ = d.save();
                return;
            }
            if d.save().is_err() {
                d.end_goal("error");
                return;
            }
        }
    }
}
