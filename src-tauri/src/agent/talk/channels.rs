//! Private discussions share the room's member IDs and write coordination.
//! Membership alone never grants access to a previous exchange.
use super::*;
use std::collections::BTreeMap;

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(super) struct Group {
    id: u64,
    name: String,
    // Room member ID -> exclusive lower bound on visible message IDs.
    joined_after: BTreeMap<u64, u64>,
    archived: bool,
}

impl Data {
    fn group(&self, group_id: u64) -> Result<&Group> {
        self.groups
            .iter()
            .find(|g| g.id == group_id)
            .ok_or_else(|| "group".into())
    }

    fn group_ids(&self, group: &Group) -> Vec<u64> {
        self.members
            .iter()
            .filter(|m| group.joined_after.contains_key(&m.id))
            .map(|m| m.id)
            .collect()
    }

    pub(super) fn group_list(&self, id: u64) -> Value {
        if !self.members.iter().any(|m| m.id == id) {
            return json!([]);
        }
        Value::Array(
            self.groups
                .iter()
                .filter(|g| g.joined_after.contains_key(&id))
                .map(|g| {
                    json!({
                        "id":g.id,"name":g.name,"members":self.group_ids(g),"archived":g.archived
                    })
                })
                .collect(),
        )
    }

    pub(super) fn group_visible(&self, id: u64, msg: &Value) -> bool {
        let (Some(group_id), Some(seq), Some(audience)) = (
            msg["groupId"].as_u64(),
            msg["id"].as_u64(),
            msg["audience"].as_array(),
        ) else {
            return false;
        };
        let Ok(group) = self.group(group_id) else {
            return false;
        };
        group
            .joined_after
            .get(&id)
            .is_some_and(|start| seq > *start)
            && audience.iter().any(|user| *user == id)
            && self.members.iter().any(|m| m.id == id)
    }

    pub(super) fn check_group_members(&self, group_id: u64, request: &Value) -> Result<()> {
        let group = self.group(group_id)?;
        if group.archived {
            return Err("groupArchived".into());
        }
        if let Some(expected) = request.get("expectedGroupMembers") {
            let expected = expected.as_array().ok_or("changed")?;
            let members = self.group_ids(group);
            if expected.len() != members.len()
                || !members.iter().all(|id| expected.iter().any(|n| *n == *id))
            {
                return Err("changed".into());
            }
        }
        Ok(())
    }

    pub(super) fn check_group_sender(&self, id: u64, group_id: u64) -> Result<()> {
        if self.group(group_id)?.joined_after.contains_key(&id) {
            Ok(())
        } else {
            Err("group".into())
        }
    }

    fn group_targets(&self, request: &Value, old: Option<&Group>) -> Result<BTreeMap<u64, u64>> {
        let mut ids = BTreeMap::from([(1, 0)]);
        for target in request["targets"].as_array().ok_or("groupMembers")? {
            let id = target.as_u64().ok_or("groupMembers")?;
            if ids.contains_key(&id)
                || !self
                    .members
                    .iter()
                    .any(|m| m.id == id && matches!(m.kind, "agent" | "human"))
            {
                return Err("groupMembers".into());
            }
            // Keeping someone in a group preserves their history. Re-adding a
            // previous member starts a fresh enrollment at the current cursor.
            let start = old
                .and_then(|g| g.joined_after.get(&id))
                .copied()
                .unwrap_or(self.last);
            ids.insert(id, start);
        }
        if ids.len() == 1 {
            return Err("groupMembers".into());
        }
        Ok(ids)
    }

    pub(super) fn manage_group(&mut self, request: &Value) -> Result<()> {
        let op = field(request, "op");
        let previous = if op == "createGroup" {
            let name = field(request, "name");
            if !valid_name(name)
                || self
                    .groups
                    .iter()
                    .any(|g| !g.archived && g.name.to_lowercase() == name.to_lowercase())
            {
                return Err("groupName".into());
            }
            if self.groups.iter().filter(|g| !g.archived).count() >= 32 {
                return Err("groupLimit".into());
            }
            let group = Group {
                id: self.groups.last().map_or(1, |g| g.id + 1),
                name: name.into(),
                joined_after: self.group_targets(request, None)?,
                archived: false,
            };
            self.groups.push(group);
            None
        } else {
            let group_id = request["groupId"].as_u64().ok_or("group")?;
            self.check_group_members(group_id, request)?;
            let index = self
                .groups
                .iter()
                .position(|g| g.id == group_id)
                .ok_or("group")?;
            let old = self.groups[index].clone();
            match op {
                "archiveGroup" => self.groups[index].archived = true,
                "groupMembers" => {
                    self.groups[index].joined_after = self.group_targets(request, Some(&old))?
                }
                _ => return Err("group".into()),
            }
            Some((index, old))
        };
        let policy = self.policy_revision;
        self.policy_changed();
        // Never announce a new audience if the update did not commit.
        if let Err(error) = self.save() {
            if let Some((i, old)) = previous {
                self.groups[i] = old;
            } else {
                self.groups.pop();
            }
            self.revision -= 1;
            self.policy_revision = policy;
            return Err(error);
        }
        Ok(())
    }

    pub(super) fn group_mentions(&self, group_id: u64, text: &str) -> Result<Vec<u64>> {
        let group = self.group(group_id)?;
        // Look at the explicit spans: the main-room @all expansion in ids
        // would otherwise swallow a second, out-of-group mention.
        let mentions = self.mentions(text.trim());
        if mentions
            .spans
            .iter()
            .any(|(_, _, target)| *target != 0 && !group.joined_after.contains_key(target))
        {
            return Err("groupMention".into());
        }
        if mentions.spans.iter().any(|(_, _, target)| *target == 0) {
            return Ok(self.group_ids(group));
        }
        Ok(mentions.ids)
    }

    pub(super) fn send_in_group(&mut self, id: u64, group_id: u64, text: &str) -> Result<()> {
        let msg = self.group_post(id, group_id, text)?;
        self.append_post(msg);
        Ok(())
    }

    pub(super) fn group_post(&self, id: u64, group_id: u64, text: &str) -> Result<Value> {
        let group = self.group(group_id)?;
        let audience = self.group_ids(group);
        if !audience.contains(&id) {
            return Err("group".into());
        }
        if group.archived {
            return Err("groupArchived".into());
        }
        let mentions = self.group_mentions(group_id, text)?;
        let mut msg = self.build_post(id, text)?;
        msg.as_object_mut().unwrap().remove("reportTo");
        msg["groupId"] = json!(group_id);
        msg["audience"] = json!(audience);
        if !mentions.is_empty() {
            msg["mentions"] = json!(mentions);
        }
        Ok(msg)
    }
}
