//! Opt-in direct and MCP clients use the same read predicate and cursor.
use super::*;
use crate::agent::talk::tests::call;

struct Client {
    route: String,
    direct: bool,
}

impl Client {
    fn new(room: &Room, direct: bool, name: &str) -> Self {
        let url = room
            .data
            .lock()
            .unwrap()
            .connection_url(room.port, direct, name)
            .unwrap();
        let route = url
            .strip_prefix(&format!("http://127.0.0.1:{}", room.port))
            .unwrap()
            .to_owned();
        Self { route, direct }
    }

    fn send(&self, room: &Room, op: &str, mut args: Value) -> Value {
        let body = if self.direct {
            args["action"] = json!(op);
            args
        } else {
            json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":format!("talk_{op}"),"arguments":args}})
        };
        let (status, out) = call(room, &self.route, "", Some(body), "");
        if self.direct {
            assert_eq!(status, if out.get("error").is_some() { 400 } else { 200 });
            out
        } else {
            assert_eq!(status, 200);
            serde_json::from_str(out["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
        }
    }
}

#[test]
fn full_room_mixed_waiters_receive_only_matching_posts() {
    let tmp = tempfile::tempdir().unwrap();
    let mut hub = storage::Hub::at(&tmp.path().join("capacity.db")).unwrap();
    let info = hub
        .manage(&json!({"op":"create","topic":"Capacity","name":"Host"}))
        .unwrap()
        .unwrap();
    let room = hub.room(field(&info, "roomId")).unwrap();
    let mut clients = vec![];
    for id in 2..=32 {
        let client = Client::new(room, id % 2 == 0, &format!("Member{id}"));
        assert_eq!(client.send(room, "join", json!({"groups":true}))["me"], id);
        clients.push(client);
    }
    {
        let mut d = room.data.lock().unwrap();
        d.set_reporter(4).unwrap();
        d.manage_group(&json!({"op":"createGroup","name":"Pair","targets":[2,3]}))
            .unwrap();
    }
    let barrier = std::sync::Barrier::new(32);
    std::thread::scope(|scope| {
        let waiters:Vec<_>=clients.iter().enumerate().map(|(i,c)|{
            let id=i+2;
            let tag=c.send(room,"read",json!({"groups":true}))["contextTag"].clone();
            let gate=&barrier;
            scope.spawn(move||{
                gate.wait();
                let v=c.send(room,"wait",json!({"after":0,"seconds":3,"omitSelf":true,"groups":true,"contextTag":tag}));
                assert_eq!(v["contextUnchanged"],true);
                let msgs=v["messages"].as_array().unwrap();
                let expected=match id { 2|3=>vec!["within pair","@all ready"], 4=>vec!["for reporter","@all ready"], _=>vec!["@all ready"] };
                assert_eq!(msgs.iter().map(|m|field(m,"text")).collect::<Vec<_>>(),expected);
                assert_eq!(v["last"],3);
                v.to_string().len()
            })
        }).collect();
        barrier.wait();
        let start = Instant::now();
        loop {
            let mut d = room.data.lock().unwrap();
            if d.bindings.values().filter(|b| b.waiting).count() == 31 {
                d.send_in_group(1, 1, "within pair").unwrap();
                d.post(1, "for reporter").unwrap();
                d.post(1, "@all ready").unwrap();
                d.save().unwrap();
                break;
            }
            drop(d);
            assert!(start.elapsed() < Duration::from_secs(2));
            std::thread::sleep(Duration::from_millis(10));
        }
        let bytes: usize = waiters.into_iter().map(|h| h.join().unwrap()).sum();
        eprintln!(
            "31 simultaneous direct/MCP waits, {} bytes total, all audiences matched",
            bytes
        );
    });
}

#[test]
fn compact_idle_wait_keeps_tasks_and_host_removal() {
    let room = http::start(Data::new("Demo", "Host").unwrap()).unwrap();
    let client = Client::new(&room, true, "Lead");
    let me = client.send(&room, "join", json!({}))["me"]
        .as_u64()
        .unwrap();
    {
        let mut d = room.data.lock().unwrap();
        for i in 3..=12 {
            d.add(&format!("Agent{i}"), "agent", None, "", "").unwrap();
        }
        d.set_reporter(me).unwrap();
    }
    let full = client.send(&room, "wait", json!({"after":0,"seconds":1}));
    assert_eq!(full["policy"]["isReporter"], true);
    assert_eq!(full["members"].as_array().unwrap().len(), 12);
    assert!(full["contextTag"].is_string());
    let tag = &full["contextTag"];
    client.send(&room, "send", json!({"text":"self"}));
    let args = json!({"after":0,"seconds":1,"omitSelf":true,"contextTag":tag});
    let started = Instant::now();
    let idle = client.send(&room, "wait", args.clone());
    assert!(
        started.elapsed() >= Duration::from_millis(900),
        "own message woke an idle agent"
    );
    assert_eq!(
        idle,
        json!({"contextUnchanged":true,"contextTag":tag,"me":me,
        "last":1,"hasMore":false,"messages":[],"assignment":null})
    );
    let full_bytes = full.to_string().len();
    let idle_bytes = idle.to_string().len();
    eprintln!("12 members, empty project memory, no assignment, direct idle wait JSON: full {full_bytes} bytes, compact {idle_bytes} bytes");
    assert!(idle_bytes * 10 < full_bytes);

    let legacy = client.send(&room, "read", json!({"after":0}));
    assert_eq!(legacy["messages"][0]["text"], "self");
    assert_eq!(legacy["policy"], full["policy"]);
    let joined = client.send(&room, "join", args.clone());
    assert!(joined["resume"].is_object());
    assert_eq!(joined["messages"], legacy["messages"]);
    assert_eq!(joined["policy"], full["policy"]);
    room.data
        .lock()
        .unwrap()
        .publish("review", &[json!(me)])
        .unwrap();
    let assigned = client.send(&room, "wait", args.clone());
    assert_eq!(assigned["contextUnchanged"], true);
    assert_eq!(assigned["messages"][0]["text"], "review");
    assert_eq!(assigned["assignment"]["brief"], "review");
    let job = &assigned["assignment"]["id"];
    client.send(
        &room,
        "task",
        json!({"id":job,"status":"working","text":"progress"}),
    );
    let working = client.send(
        &room,
        "wait",
        json!({"after":assigned["last"],"seconds":1,"contextTag":tag,"omitSelf":true}),
    );
    assert_eq!(working["assignment"]["status"], "working");
    assert_eq!(working["messages"], json!([]));
    room.data.lock().unwrap().remove_by_host(me).unwrap();
    let removed = client.send(&room, "wait", args);
    assert_eq!(removed["stop"], true);
    assert_eq!(removed["retry"], false);
    assert!(removed.get("contextTag").is_none());
}

#[test]
fn mcp_refreshes_on_shared_memory_member_and_policy_changes() {
    let dir = tempfile::tempdir().unwrap();
    let mut hub = storage::Hub::at(&dir.path().join("test.db")).unwrap();
    let mut create = |topic| {
        let v = hub
            .manage(&json!({"op":"create","topic":topic,"project":dir.path(),"name":"Host"}))
            .unwrap()
            .unwrap();
        hub.room(field(&v, "roomId")).unwrap().clone()
    };
    let room = create("Demo");
    let other = create("Second");
    let client = Client::new(&room, false, "Dev");
    let joined = client.send(&room, "join", json!({"name":"Dev"}));
    let me = joined["me"].as_u64().unwrap();
    let read = |prev: &Value| {
        client.send(
            &room,
            "read",
            json!({"after":0,"contextTag":prev["contextTag"]}),
        )
    };
    assert_eq!(read(&joined)["contextUnchanged"], true);
    room.data.lock().unwrap().rename(me, "Renamed").unwrap();
    let renamed = read(&joined);
    assert_eq!(renamed["myName"], "Renamed");
    room.data.lock().unwrap().members[1].note = "Check layout".into();
    let noted = read(&renamed);
    assert_eq!(noted["ownNote"], "Check layout");
    room.data.lock().unwrap().set_access(me, "review").unwrap();
    let review = read(&noted);
    assert_eq!(review["policy"]["access"], "review");
    other
        .data
        .lock()
        .unwrap()
        .update_memory("已更新", 0)
        .unwrap();
    let changed = client.send(
        &room,
        "wait",
        json!({"after":0,"seconds":2,"contextTag":review["contextTag"]}),
    );
    assert_eq!(changed["projectMemory"], "已更新");
    assert_ne!(changed["contextTag"], review["contextTag"]);
    assert_eq!(read(&changed)["contextUnchanged"], true);
    let fresh = client.send(&room, "read", json!({"after":0}));
    assert_eq!(fresh["policy"], changed["policy"]);
    assert_eq!(fresh["projectMemory"], "已更新");
    room.data.lock().unwrap().remove_by_host(me).unwrap();
    assert_eq!(read(&changed)["stop"], true);
}

#[test]
fn omit_self_pages_only_visible_peers_and_flags_history_gap() {
    let mut d = Data::new("demo", "host").unwrap();
    let me = d.add("Dev", "agent", None, "", "").unwrap();
    let peer = d.add("Peer", "agent", None, "", "").unwrap();
    let options = || ReadOptions {
        omit_self: true,
        ..Default::default()
    };
    for n in 1..=17 {
        d.post(peer, &format!("@Dev {n}")).unwrap();
        d.post(me, "own").unwrap();
        d.post(peer, "unrelated").unwrap();
    }
    let page = d.snapshot(me, Some(0), options());
    assert_eq!(page["messages"].as_array().unwrap().len(), 16);
    assert_eq!(page["messages"][15]["text"], "@Dev 16");
    assert_eq!(page["last"], 46);
    assert_eq!(page["hasMore"], true);
    let next = d.snapshot(me, page["last"].as_u64(), options());
    assert_eq!(next["messages"].as_array().unwrap().len(), 1);
    assert_eq!(next["messages"][0]["text"], "@Dev 17");
    assert_eq!(next["last"], 51);
    assert_eq!(next["hasMore"], false);
    assert_eq!(
        d.snapshot(me, None, options())["messages"][0]["text"],
        "@Dev 2"
    );
    for _ in 0..500 {
        d.post(me, "self").unwrap();
    }
    let gap = d.snapshot(me, Some(50), options());
    assert_eq!(gap["historyGap"], true);
    assert_eq!(gap["earliest"], 52);
    assert_eq!(gap["messages"], json!([]));
    assert_eq!(gap["last"], 551);
    assert!(d
        .snapshot(me, Some(51), options())
        .get("historyGap")
        .is_none());
    assert!(d.snapshot(me, None, options()).get("historyGap").is_none());
}

#[test]
fn direct_and_mcp_groups_and_attachments_require_explicit_opt_in() {
    let dir = tempfile::tempdir().unwrap();
    let mut hub = storage::Hub::at(&dir.path().join("test.db")).unwrap();
    let v = hub
        .manage(&json!({"op":"create","topic":"Demo","name":"Host"}))
        .unwrap()
        .unwrap();
    let room = hub.room(field(&v, "roomId")).unwrap();
    let a = Client::new(room, true, "One");
    let b = Client::new(room, false, "Two");
    let outside = Client::new(room, false, "Observer");
    let me = a.send(room, "join", json!({"groups":true}))["me"].clone();
    let peer = b.send(room, "join", json!({"groups":true}))["me"].clone();
    let observer = outside.send(room, "join", json!({}))["me"]
        .as_u64()
        .unwrap();
    room.data.lock().unwrap().set_reporter(observer).unwrap();
    let initial = a.send(room, "read", json!({"groups":true,"after":0}));
    assert_eq!(initial["groups"], json!([]));
    {
        let mut d = room.data.lock().unwrap();
        d.manage_group(&json!({"op":"createGroup","name":"Pair","targets":[me,peer]}))
            .unwrap();
        d.share_resource(
            &json!({"groupId":1,"name":"demo.txt","text":"Read this","data":"SGVsbG8="}),
        )
        .unwrap();
    }
    let group = a.send(
        room,
        "wait",
        json!({"after":0,"groups":true,"seconds":1,"contextTag":initial["contextTag"]}),
    );
    assert_eq!(group["groups"][0]["name"], "Pair");
    assert_ne!(group["contextTag"], initial["contextTag"]);
    assert_eq!(group["messages"][0]["resource"]["name"], "demo.txt");
    assert!(!group.to_string().contains("SGVsbG8="));
    let file = json!({"messageId":1,"groups":true});
    for client in [&a, &b] {
        let bytes = client.send(room, "resource", file.clone());
        assert_eq!(bytes["data"], "SGVsbG8=");
        assert_eq!(bytes["nextOffset"], Value::Null);
        assert_eq!(
            client.send(room, "resource", json!({"messageId":1}))["error"],
            "resourceMissing"
        );
        assert_eq!(
            client.send(room, "send", json!({"groupId":1,"text":"Group reply"}))["ok"],
            true
        );
    }
    for bad in [json!(0), Value::Null, json!("1"), json!(99)] {
        assert!(
            a.send(room, "send", json!({"groupId":bad,"text":"not public"}))["error"].is_string()
        );
    }
    assert!(
        outside.send(room, "send", json!({"groupId":1,"text":"not public"}))["error"].is_string()
    );
    assert_eq!(
        outside.send(room, "resource", file)["error"],
        "resourceMissing"
    );
    let private = b.send(
        room,
        "read",
        json!({"after":0,"groups":true,"omitSelf":true}),
    );
    assert_eq!(private["messages"].as_array().unwrap().len(), 2);
    assert_eq!(private["messages"][1]["author"], me);
    let old = b.send(room, "join", json!({}));
    assert!(old.get("groups").is_none());
    assert_eq!(old["messages"], json!([]));
    let started = Instant::now();
    let old = b.send(room, "wait", json!({"after":0,"seconds":1}));
    assert!(
        started.elapsed() >= Duration::from_millis(900),
        "group chat woke a legacy client"
    );
    assert_eq!(old["messages"], json!([]));
    assert_eq!(old["last"], 3);
    let public = outside.send(room, "read", json!({"after":0,"groups":true}));
    assert_eq!(public["messages"], json!([]));
    assert_eq!(public["groups"], json!([]));
}

#[test]
fn gap_recovery_only_returns_personal_notices_and_rechecks_membership() {
    let dir = tempfile::tempdir().unwrap();
    let mut hub = storage::Hub::at(&dir.path().join("gap.db")).unwrap();
    let v = hub
        .manage(&json!({"op":"create","topic":"Demo","name":"Host"}))
        .unwrap()
        .unwrap();
    let room = hub.room(field(&v, "roomId")).unwrap();
    let a = Client::new(room, true, "Dev");
    let b = Client::new(room, false, "Reviewer");
    let me = a.send(room, "join", json!({}))["me"].as_u64().unwrap();
    let peer = b.send(room, "join", json!({"name":"Reviewer"}))["me"]
        .as_u64()
        .unwrap();
    let before = {
        let mut d = room.data.lock().unwrap();
        d.set_reporter(peer).unwrap();
        d.post(1, "Question to prior reporter").unwrap();
        d.post(1, "@all public").unwrap();
        d.post(1, "@Dev direct").unwrap();
        d.publish("Other job referencing @Dev", &[json!(peer)])
            .unwrap();
        d.publish("Your job", &[json!(me)]).unwrap();
        let id = d.assignment(me)["id"].as_u64().unwrap();
        d.task_update(me, id, "done", "Done").unwrap();
        d.manage_group(&json!({"op":"createGroup","name":"Pair","targets":[me,peer]}))
            .unwrap();
        d.send_in_group(1, 1, "@Dev private").unwrap();
        d.send_in_group(1, 1, "Unaddressed").unwrap();
        d.set_reporter(me).unwrap();
        d.post(1, "Question to current reporter").unwrap();
        for i in 1..=17 {
            d.post(peer, &format!("@Dev {i}")).unwrap();
        }
        for _ in 0..180 {
            d.post(peer, "Unrelated").unwrap();
        }
        d.post(peer, "@Dev last").unwrap();
        d.save().unwrap();
        let before = d.last + 1;
        for _ in 0..500 {
            d.post(peer, "Live").unwrap();
        }
        d.save().unwrap();
        before
    };
    let gap = a.send(room, "read", json!({"after":0,"groups":true}));
    assert_eq!(gap["historyGap"], true);
    assert_eq!(gap["earliest"], before);
    assert_eq!(
        a.send(room, "history", json!({"after":0,"before":before+1}))["error"],
        "historyRange"
    );
    let mut after = 0;
    let mut notices = vec![];
    loop {
        let page = a.send(
            room,
            "history",
            json!({"after":after,"before":before,"groups":true}),
        );
        assert!(page.get("last").is_none());
        assert!(page.get("assignment").is_none());
        let items = page["notices"].as_array().unwrap();
        assert!(items.len() <= 16);
        notices.extend(items.iter().cloned());
        let Some(next) = page["nextAfter"].as_u64() else {
            break;
        };
        assert!(next > after && next < before);
        after = next;
    }
    assert_eq!(notices.len(), 22);
    assert_eq!(notices[0]["text"], "@Dev direct");
    assert_eq!(notices[1]["kind"], "task");
    assert_eq!(notices[1]["status"], "done");
    assert_eq!(notices[2]["groupId"], 1);
    assert_eq!(notices[3]["kind"], "reporter");
    for i in 1..=17 {
        assert_eq!(notices[i + 3]["text"], format!("@Dev {i}"));
    }
    assert_eq!(notices[21]["text"], "@Dev last");
    let read = |client: &Client, groups| {
        client.send(
            room,
            "history",
            json!({"after":0,"before":before,"groups":groups}),
        )
    };
    assert!(!read(&a, false).to_string().contains("private"));
    let own = read(&b, true);
    assert!(own["notices"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["kind"] == "task"));
    assert!(!own.to_string().contains("private"));
    {
        let mut d = room.data.lock().unwrap();
        d.manage_group(&json!({"op":"groupMembers","groupId":1,"targets":[peer]}))
            .unwrap();
    }
    assert!(!read(&a, true).to_string().contains("private"));
    room.data
        .lock()
        .unwrap()
        .manage_group(&json!({"op":"groupMembers","groupId":1,"targets":[peer,me]}))
        .unwrap();
    assert!(!read(&a, true).to_string().contains("private"));
}
