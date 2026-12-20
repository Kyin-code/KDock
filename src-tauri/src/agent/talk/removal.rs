//! Server-side revocation is immediate. A short, bounded in-memory record
//! lets the former client distinguish a host removal from a transient outage.
use super::*;
use sha2::{Digest, Sha256};
use std::time::Instant;

pub(super) const EXIT_RULE: &str = "A host removal is a final instruction to leave. On stop=true, left=true, removed_by_host, credential HTTP 403/410, or room closure, stop this room's polling, retries, heartbeats, tasks and edits immediately. Do not call leave, reconnect or rejoin. Only a new explicit invitation authorizes returning. A normal wait timeout is not a removal.";

#[derive(PartialEq)]
pub(super) enum Channel {
    Direct,
    Mcp,
    Api,
}

pub(super) struct Removal {
    id: u64,
    name: String,
    channel: Channel,
    digest: [u8; 32],
    sent: Option<Instant>,
    retried: bool,
}

impl Data {
    pub(super) fn remove_by_host(&mut self, id: u64) -> Result<()> {
        let member = self
            .members
            .iter()
            .find(|m| m.id == id && id > 1)
            .ok_or("missing")?;
        let credential = if let Some(token) = member.token.as_deref() {
            // A bearer client also knows the shared invitation. Retire it
            // without disrupting other joined members or private links.
            self.invite = secret()?;
            Some((Channel::Api, token))
        } else {
            self.bindings
                .iter()
                .find(|(_, b)| b.member == Some(id))
                .map(|(key, b)| {
                    (
                        if b.direct {
                            Channel::Direct
                        } else {
                            Channel::Mcp
                        },
                        key.as_str(),
                    )
                })
        };
        if let Some((channel, key)) = credential {
            if self.removed.len() >= 128 {
                self.removed.pop_front();
            }
            self.removed.push_back(Removal {
                id,
                name: member.name.clone(),
                channel,
                digest: Sha256::digest(key.as_bytes()).into(),
                sent: None,
                retried: false,
            });
        }
        self.leave(id);
        Ok(())
    }

    // Called only on failed authentication. This record never grants access,
    // touches the old member or provides a cursor into the transcript.
    pub(super) fn removal_notice(&mut self, channel: Channel, key: &str) -> Option<(bool, Value)> {
        if key.len() != 48 || self.removed.is_empty() {
            return None;
        }
        let digest: [u8; 32] = Sha256::digest(key.as_bytes()).into();
        let record = self
            .removed
            .iter_mut()
            .rev()
            .find(|r| r.channel == channel && r.digest == digest)?;
        let first = record.sent.is_none();
        if first {
            record.sent = Some(Instant::now());
            self.transient_change();
        } else if !record.retried && record.sent.is_some_and(|t| t.elapsed().as_secs() >= 3) {
            // Concurrent requests at removal are not necessarily retries.
            record.retried = true;
            self.transient_change();
        }
        Some((
            first,
            json!({
                "reason":"removed_by_host","ok":false,"left":true,"stop":true,"retry":false,
                "assignment":null,"messages":[],"hasMore":false,
                "next":"主持人已请你离开本房间。立即停止轮询、心跳和本房间任务，无需再调用离开工具，不得自动重连。Host removed you. End this room's task and stop all polling and heartbeats now. No more tool calls, leave request or automatic rejoin. Wait for a new invitation."
            }),
        ))
    }

    pub(super) fn removal_status(&self) -> Value {
        Value::Array(self.removed.iter().rev().take(3).map(|r|json!({
            "id":r.id,"name":r.name,"status":if r.retried {"retried"} else if r.sent.is_some() {"notified"} else {"revoked"}
        })).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::talk::tests::call;
    use std::time::Duration;

    #[test]
    fn removal_wakes_a_direct_wait_and_denies_late_results() {
        let room = http::start(Data::new("private-topic", "Host").unwrap()).unwrap();
        let url = room
            .data
            .lock()
            .unwrap()
            .connection_url(room.port, true, "Writer")
            .unwrap();
        let path = &url[url.find("/agent/").unwrap()..];
        let post = |body| call(&room, path, "", Some(body), "");
        assert_eq!(post(json!({"action":"join"})).1["me"], 2);
        let host = room.clone();
        let remove = std::thread::spawn(move || {
            for _ in 0..120 {
                {
                    let mut d = host.data.lock().unwrap();
                    if d.bindings.values().any(|b| b.waiting) {
                        let key = d.bindings.keys().next().unwrap().clone();
                        d.remove_by_host(2).unwrap();
                        // Simulate a late heartbeat arriving before the waiter
                        // has reacquired the lock. It must not swallow the stop.
                        assert!(d.removal_notice(Channel::Direct, &key).unwrap().0);
                        d.post(1, "secret after removal").unwrap();
                        return;
                    }
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            panic!("wait did not start");
        });
        let (status, notice) = post(json!({"action":"wait","after":0,"seconds":4}));
        remove.join().unwrap();
        assert_eq!(status, 200);
        assert_eq!(notice["stop"], true);
        assert_eq!(notice["reason"], "removed_by_host");
        assert_eq!(notice["retry"], false);
        assert!(!notice.to_string().contains("secret after removal"));
        assert!(!notice.to_string().contains("private-topic"));
        for action in [
            "read", "wait", "join", "send", "turn", "lock", "task", "leave",
        ] {
            let (status, notice) = post(json!({"action":action,"text":"late","after":0}));
            assert_eq!(status, 410);
            assert_eq!(notice["stop"], true);
        }
        let mut d = room.data.lock().unwrap();
        assert_eq!(d.members.len(), 1);
        assert_eq!(d.last, 1);
        assert_eq!(d.view(true, 0)["removals"][0]["status"], "notified");
        d.removed[0].sent = Some(Instant::now() - Duration::from_secs(4));
        assert!(d.view(false, 0).get("removals").is_none());
        drop(d);
        assert_eq!(post(json!({"action":"wait","after":0})).0, 410);
        assert_eq!(
            room.data.lock().unwrap().removal_status()[0]["status"],
            "retried"
        );
    }

    #[test]
    fn next_direct_poll_after_removal_is_terminal_even_if_name_is_reused() {
        let room = http::start(Data::new("Demo", "Host").unwrap()).unwrap();
        let make_url = || {
            room.data
                .lock()
                .unwrap()
                .connection_url(room.port, true, "Writer")
                .unwrap()
        };
        let route = |url: &str, action| {
            call(
                &room,
                &url[url.find("/agent/").unwrap()..],
                "",
                Some(json!({"action":action,"after":0})),
                "",
            )
        };
        let old = make_url();
        let me = route(&old, "join").1["me"].as_u64().unwrap();
        room.data.lock().unwrap().remove_by_host(me).unwrap();
        let new = make_url();
        let other = route(&new, "join").1;
        assert_ne!(other["me"], me);
        assert!(other.get("removals").is_none());
        let (code, notice) = route(&old, "read");
        assert_eq!(code, 200);
        assert_eq!(notice["stop"], true);
        assert_eq!(route(&old, "wait").0, 410);
        assert_eq!(route(&new, "read").1["me"], other["me"]);
        let d = room.data.lock().unwrap();
        assert_eq!(d.removal_status()[0]["id"], me);
    }

    #[test]
    fn worker_removal_stops_a_job_and_retires_its_invite_only() {
        let room = http::start(Data::new("private", "Host").unwrap()).unwrap();
        let join = format!("/join/{}", room.data.lock().unwrap().invite);
        let enroll = |name| {
            call(
                &room,
                &join,
                "",
                Some(json!({"kind":"agent","name":name,"tasks":true})),
                "",
            )
        };
        let first = enroll("Writer").1;
        let other = enroll("Other").1;
        let token = first["token"].as_str().unwrap();
        let task = {
            let mut d = room.data.lock().unwrap();
            assert!(d.remove_by_host(1).is_err());
            d.publish_files("sensitive-task", &[json!(2)], &json!(["src/lib.rs"]))
                .unwrap();
            let id = d.assignment(2)["id"].as_u64().unwrap();
            d.task_update(2, id, "working", "").unwrap();
            d.remove_by_host(2).unwrap();
            assert_eq!(d.removal_status()[0]["status"], "revoked");
            assert!(!d.busy_tasks());
            assert!(d.leases.view().as_array().unwrap().is_empty());
            id
        };
        assert_eq!(enroll("Writer").0, 403);
        assert_eq!(
            call(&room, "/api", other["token"].as_str().unwrap(), None, "").0,
            200
        );
        for body in [
            None,
            Some(json!({"action":"task","id":task,"status":"done","text":"late"})),
        ] {
            let (status, notice) = call(&room, "/api", token, body, "");
            assert_eq!(status, 410);
            assert_eq!(notice["stop"], true);
            assert!(!notice.to_string().contains("sensitive-task"));
        }
        assert_eq!(call(&room, "/api", "unused", None, "").0, 403);
        let mut d = room.data.lock().unwrap();
        assert_eq!(d.last, 1);
        assert!(!d.view(true, 0).to_string().contains(token));
        assert!(d
            .publish_files("next", &[json!(3)], &json!(["src/lib.rs"]))
            .is_ok());
    }
}
