//! Idempotent ordinary chat only. Never reuse a receipt for jobs or model calls.
use super::*;
use sha2::{Digest, Sha256};

// Stable transport identifiers are part of the receipt persisted with each post.
#[repr(u8)]
pub(super) enum Channel {
    Host = 1,
    Api = 2,
    Direct = 3,
    Mcp = 4,
}

fn receipt(id: u64, channel: Channel, key: &Value) -> Result<[u8; 32]> {
    let key = key.as_str().ok_or("messageKey")?;
    if key.is_empty()
        || key.len() > 80
        || !key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err("messageKey".into());
    }
    Ok(Sha256::new()
        .chain_update([channel as u8])
        .chain_update(id.to_le_bytes())
        .chain_update(key.as_bytes())
        .finalize()
        .into())
}

impl Data {
    pub(super) fn routing_reason(msg: &Value, id: u64) -> &'static str {
        if msg["author"] == id {
            return "self";
        }
        if msg["assignments"].as_array().is_some_and(|a| a.iter().any(|j| j["owner"] == id)) {
            return "assigned_task";
        }
        let broadcast = msg["mentionSpans"].as_array()
            .is_some_and(|spans| spans.iter().any(|s| s[2] == 0));
        if msg["kind"] == "host" && msg.get("groupId").is_none()
            && (broadcast || (msg["mentions"].is_null() && msg["reportTo"].is_null()
                && msg["assignments"].is_null() && msg["audience"].is_null())) {
            return "host_broadcast";
        }
        if msg["mentions"].as_array().is_some_and(|a| a.iter().any(|n| *n == id)) {
            return "mentioned";
        }
        if msg["reportTo"] == id { return "reporter"; }
        if msg.get("groupId").is_some() { return "group"; }
        "context"
    }

    pub(super) fn send_chat(&mut self, id: u64, channel: Channel, req: &Value) -> Result<u64> {
        let text = field(req, "text");
        if !self.members.iter().any(|m| m.id == id) {
            return Err("missing".into());
        }
        let group = req
            .get("groupId")
            .map(|v| v.as_u64().filter(|&n| n > 0).ok_or("group"))
            .transpose()?;
        if let Some(group_id) = group {
            self.check_group_sender(id, group_id)?;
            self.check_group_members(group_id, req)?;
        } else if req.get("expectedGroupMembers").is_some() {
            // A malformed private retry must never become a public post.
            return Err("group".into());
        }
        let tag = req
            .get("clientMessageId")
            .map(|key| receipt(id, channel, key))
            .transpose()?;
        if let Some(tag) = tag {
            // The live message window is the replay boundary. No chat bodies,
            // client-supplied keys or private membership lists in receipts.
            if let Some((&seq, _)) = self.receipts.iter().find(|(_, v)| **v == tag) {
                if let Some(msg) = self.messages.iter().find(|m| m["id"] == seq) {
                    if msg["author"] == id
                        && msg["text"] == text
                        && msg["groupId"].as_u64() == group
                        && self.visible_to(id, msg)
                    {
                        return Ok(seq);
                    }
                    return Err("messageConflict".into());
                }
            }
        }
        match group {
            Some(group_id) => self.send_in_group(id, group_id, text)?,
            None => self.post(id, text)?,
        }
        if let Some(tag) = tag {
            let floor = self.last.saturating_sub(500);
            self.receipts.retain(|seq, _| *seq > floor);
            self.receipts.insert(self.last, tag);
        }
        Ok(self.last)
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use crate::agent::talk::tests::call;

    #[test]
    fn routing_distinguishes_host_broadcasts_from_direct_work() {
        let mut d = Data::new("Routing", "Host").unwrap();
        let id = d.add("Reader", "agent", None, "", "").unwrap();
        d.members[1].tasks = true;
        for (text, expected) in [
            ("Hello", "host_broadcast"),
            ("@all update", "host_broadcast"),
            ("@Reader hello", "mentioned"),
        ] {
            d.post(1, text).unwrap();
            assert_eq!(Data::routing_reason(d.messages.back().unwrap(), id), expected);
        }
        d.publish("@Reader review", &[json!(id)]).unwrap();
        assert_eq!(Data::routing_reason(d.messages.back().unwrap(), id), "assigned_task");
    }

    #[test]
    fn api_direct_and_mcp_ack_retries_without_broadcasting_keys() {
        let room = http::start(Data::new("Test", "Host").unwrap()).unwrap();
        let join = format!("/join/{}", room.data.lock().unwrap().invite);
        let api = call(
            &room,
            &join,
            "",
            Some(json!({"name":"Guest","kind":"human"})),
            "",
        )
        .1;
        let req = json!({"text":"I am here","clientMessageId":"synthetic_key"});
        for _ in 0..2 {
            let mut body = req.clone();
            body["action"] = json!("send");
            let result = call(&room, "/api", field(&api, "token"), Some(body), "").1;
            assert_eq!(result["messageId"], 1);
        }
        for (direct, name, seq) in [(true, "A", 2), (false, "B", 3)] {
            let url = room
                .data
                .lock()
                .unwrap()
                .connection_url(room.port, direct, name)
                .unwrap();
            let path = url
                .strip_prefix(&format!("http://127.0.0.1:{}", room.port))
                .unwrap();
            let send = |action: &str, mut args: Value| -> Value {
                if direct {
                    args["action"] = json!(action);
                    call(&room, path, "", Some(args), "").1
                } else {
                    let body = json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":format!("talk_{action}"),"arguments":args}});
                    let out = call(&room, path, "", Some(body), "").1;
                    serde_json::from_str(out["result"]["content"][0]["text"].as_str().unwrap())
                        .unwrap()
                }
            };
            assert_eq!(send("join", json!({}))["myName"], name);
            for _ in 0..2 {
                let ack = send("send", req.clone());
                assert_eq!(ack["messageId"], seq);
                assert_eq!(ack["ok"], true);
                assert!(ack.get("last").is_none());
            }
            let mut changed = req.clone();
            changed["text"] = json!("different");
            assert_eq!(send("send", changed)["error"], "messageConflict");
        }
        let history = call(&room, "/api?after=0", field(&api, "token"), None, "").1;
        assert_eq!(history["messages"].as_array().unwrap().len(), 3);
        assert!(!history.to_string().contains("synthetic_key"));
        room.close();
    }

    #[test]
    fn retry_survives_reload_and_is_scoped_to_sender_transport_and_room() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("rooms.db");
        let mut hub = storage::Hub::at(&db).unwrap();
        let create = json!({"op":"create","topic":"Room","name":"Host"});
        let room = hub.manage(&create).unwrap().unwrap()["roomId"].clone();
        let req = json!({"text":"Sample","clientMessageId":"r_123-ABC"});
        {
            let mut d = hub
                .room(room.as_str().unwrap())
                .unwrap()
                .data
                .lock()
                .unwrap();
            d.add("Peer", "agent", None, "", "").unwrap();
            assert_eq!(d.send_chat(1, Channel::Host, &req).unwrap(), 1);
            assert_eq!(d.send_chat(2, Channel::Mcp, &req).unwrap(), 2);
            assert_eq!(d.send_chat(2, Channel::Direct, &req).unwrap(), 3);
            d.add("Other", "agent", None, "", "").unwrap();
            assert_eq!(d.send_chat(3, Channel::Mcp, &req).unwrap(), 4);
            d.save().unwrap();
        }
        drop(hub);
        let mut hub = storage::Hub::at(&db).unwrap();
        let restored = hub
            .manage(&json!({"op":"open","roomId":room}))
            .unwrap()
            .unwrap();
        assert!(!restored.to_string().contains("r_123-ABC"));
        {
            let mut d = hub
                .room(room.as_str().unwrap())
                .unwrap()
                .data
                .lock()
                .unwrap();
            let revision = d.revision;
            assert_eq!(d.send_chat(1, Channel::Host, &req).unwrap(), 1);
            assert_eq!(d.send_chat(2, Channel::Direct, &req).unwrap(), 3);
            assert_eq!(d.revision, revision);
            assert_eq!(d.last, 4);
            let changed = json!({"text":"New","clientMessageId":"r_123-ABC"});
            assert_eq!(
                d.send_chat(2, Channel::Direct, &changed).unwrap_err(),
                "messageConflict"
            );
            assert!(!d.history(5).unwrap().to_string().contains("r_123-ABC"));
        }
        let other = hub.manage(&create).unwrap().unwrap()["roomId"].clone();
        let mut d = hub
            .room(other.as_str().unwrap())
            .unwrap()
            .data
            .lock()
            .unwrap();
        assert_eq!(d.send_chat(1, Channel::Host, &req).unwrap(), 1);
        assert_eq!(d.messages.len(), 1);
    }

    #[test]
    fn group_retries_recheck_permissions_and_reject_new_destinations() {
        let mut d = Data::new("Test", "Host").unwrap();
        let malformed = json!({"text":"Group only","expectedGroupMembers":[1,2]});
        assert_eq!(
            d.send_chat(1, Channel::Host, &malformed).unwrap_err(),
            "group"
        );
        d.add("A", "agent", None, "", "").unwrap();
        d.add("B", "agent", None, "", "").unwrap();
        for name in ["One", "Two"] {
            d.manage_group(&json!({"op":"createGroup","name":name,"targets":[2,3]}))
                .unwrap();
        }
        let req = json!({"text":"Group only","groupId":1,"clientMessageId":"keyA"});
        assert_eq!(d.send_chat(2, Channel::Direct, &req).unwrap(), 1);
        assert_eq!(d.send_chat(2, Channel::Direct, &req).unwrap(), 1);
        let mut bad = req.clone();
        bad["groupId"] = json!(2);
        assert_eq!(
            d.send_chat(2, Channel::Direct, &bad).unwrap_err(),
            "messageConflict"
        );
        bad.as_object_mut().unwrap().remove("groupId");
        assert_eq!(
            d.send_chat(2, Channel::Direct, &bad).unwrap_err(),
            "messageConflict"
        );
        d.manage_group(&json!({"op":"groupMembers","groupId":1,"targets":[3]}))
            .unwrap();
        assert_eq!(d.send_chat(2, Channel::Direct, &req).unwrap_err(), "group");
        d.manage_group(&json!({"op":"groupMembers","groupId":1,"targets":[2,3]}))
            .unwrap();
        assert_eq!(
            d.send_chat(2, Channel::Direct, &req).unwrap_err(),
            "messageConflict"
        );
        assert_eq!(d.last, 1);
    }

    #[test]
    fn ordinary_legacy_posts_stay_independent_and_receipts_are_bounded() {
        let mut d = Data::new("Test", "Host").unwrap();
        for bad in [
            json!(""),
            json!("x y"),
            json!(null),
            json!(12),
            json!("A".repeat(81)),
        ] {
            assert_eq!(
                d.send_chat(1, Channel::Host, &json!({"text":"a","clientMessageId":bad}))
                    .unwrap_err(),
                "messageKey"
            );
        }
        let plain = json!({"text":"a"});
        assert_eq!(d.send_chat(1, Channel::Host, &plain).unwrap(), 1);
        assert_eq!(d.send_chat(1, Channel::Host, &plain).unwrap(), 2);
        let req = json!({"text":"keyed","clientMessageId":"first"});
        assert_eq!(d.send_chat(1, Channel::Host, &req).unwrap(), 3);
        for i in 0..499 {
            d.send_chat(
                1,
                Channel::Host,
                &json!({"text":"body","clientMessageId":i.to_string()}),
            )
            .unwrap();
        }
        assert_eq!(d.send_chat(1, Channel::Host, &req).unwrap(), 3);
        d.send_chat(1, Channel::Host, &plain).unwrap();
        assert_eq!(d.send_chat(1, Channel::Host, &req).unwrap(), 504);
        assert!(d.receipts.len() <= 500);
    }
}
