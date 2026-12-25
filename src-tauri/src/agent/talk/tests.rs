use super::*;
use std::io::{Read, Write};

pub(super) fn call(
    room: &Room,
    path: &str,
    auth: &str,
    body: Option<Value>,
    origin: &str,
) -> (u16, Value) {
    let addr = format!("127.0.0.1:{}", room.port);
    let mut stream = std::net::TcpStream::connect(&addr).unwrap();
    stream
        .set_read_timeout(Some(std::time::Duration::from_secs(6)))
        .unwrap();
    let method = if body.is_some() { "POST" } else { "GET" };
    let text = body.map(|v| v.to_string()).unwrap_or_default();
    write!(stream,"{method} {path} HTTP/1.1\r\nHost: {addr}\r\n{origin}Authorization: Bearer {auth}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{text}",text.len()).unwrap();
    let mut out = String::new();
    stream.read_to_string(&mut out).unwrap();
    let (head, text) = out.split_once("\r\n\r\n").unwrap();
    (
        head[9..12].parse().unwrap(),
        serde_json::from_str(text).unwrap(),
    )
}

#[test]
fn agent_join_read_send_leave_and_revocation() {
    let mut d = Data::new("Demo", "Host").unwrap();
    let join = format!("/join/{}", d.invite);
    d.add("Editor", "model", None, "private-profile", "private-role")
        .unwrap();
    let room = http::start(d).unwrap();
    assert_eq!(call(&room, &join, "", None, "").1["topic"], "Demo");
    let agent = json!({"name":"Guest","kind":"agent"});
    assert_eq!(
        call(
            &room,
            &join,
            "",
            Some(agent.clone()),
            "Origin: https://example.org\r\n"
        )
        .0,
        403
    );
    assert_eq!(
        call(
            &room,
            &join,
            "",
            Some(json!({"name":"Admin","kind":"host"})),
            ""
        )
        .0,
        400
    );
    let (code, session) = call(&room, &join, "", Some(agent.clone()), "");
    assert_eq!(code, 200);
    let token = session["token"].as_str().unwrap();
    assert_eq!(call(&room, &join, "", Some(agent), "").0, 409);
    assert_eq!(call(&room, "/api", "invalid", None, "").0, 403);
    assert_eq!(
        call(&room, "/api", token, Some(json!({"action":"round"})), "").0,
        403
    );
    let guest = call(
        &room,
        &join,
        "",
        Some(json!({"name":"Reader","kind":"human"})),
        "",
    )
    .1;
    room.data
        .lock()
        .unwrap()
        .rename(session["id"].as_u64().unwrap(), "Reviewer")
        .unwrap();
    assert_eq!(
        call(
            &room,
            "/api",
            token,
            Some(json!({"action":"send","author":1,"text":"hello"})),
            ""
        )
        .0,
        200
    );
    let reader = guest["token"].as_str().unwrap();
    let view = call(&room, "/api?after=0", reader, None, "").1;
    assert_eq!(view["messages"][0]["name"], "Reviewer");
    assert_eq!(view["messages"][0]["text"], "hello");
    for private in [token, reader, "private-role", "private-profile", &join[6..]] {
        assert!(!view.to_string().contains(private));
    }
    assert_eq!(
        call(&room, "/api?after=1", reader, None, "").1["messages"],
        json!([])
    );
    room.data.lock().unwrap().invite = secret().unwrap();
    assert_eq!(call(&room, &join, "", None, "").0, 403);
    assert_eq!(
        call(&room, "/api", token, Some(json!({"action":"leave"})), "").0,
        200
    );
    assert_eq!(call(&room, "/api", token, None, "").0, 403);
    room.close();
}

#[test]
fn model_round_shares_previous_posts_and_can_stop() {
    let mut d = Data::new("Demo", "Host").unwrap();
    d.add("First", "model", None, "demo", "Design").unwrap();
    d.add("Second", "model", None, "demo", "Test").unwrap();
    d.post(1, "start").unwrap();
    let agents = d.members[1..].to_vec();
    let room = http::start(d).unwrap();
    room.round(agents.clone(), &AtomicBool::new(false), |m, prompt| {
        assert!(prompt[1]["content"].as_str().unwrap().contains("start"));
        if m.name == "Second" {
            assert!(prompt[1]["content"].as_str().unwrap().contains("idea one"));
        }
        Ok("idea one".to_owned())
    });
    let stop = Arc::new(AtomicBool::new(false));
    room.data.lock().unwrap().stop = Some(stop.clone());
    room.round(agents, &stop, |_, _| {
        room.data.lock().unwrap().cancel();
        Ok("discard me".to_owned())
    });
    let mut d = room.data.lock().unwrap();
    assert_eq!(d.messages.len(), 3);
    assert!(d.speaker.is_none());
    assert_eq!(d.rename(1, "first").unwrap_err(), "duplicate");
    d.rename(2, "Renamed").unwrap();
    assert_eq!(d.messages[1]["name"], "Renamed");
    assert!(!d.prompt(&d.members[2])[1]["content"]
        .as_str()
        .unwrap()
        .contains("First"));
    for i in 0..501 {
        d.post(1, &i.to_string()).unwrap();
    }
    assert_eq!(d.messages.len(), 500);
}

// Opt-in integration with the browser smoke test. The invite is passed only
// to the child process; neither credentials nor its URL are printed.
#[test]
#[ignore = "requires Node and a browser"]
fn guest_browser() {
    let room = http::start(Data::new("Review", "Host").unwrap()).unwrap();
    let url = format!(
        "http://127.0.0.1:{}/join/{}",
        room.port,
        room.data.lock().unwrap().invite
    );
    let result = std::process::Command::new("node")
        .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/.."))
        .arg("tests/agent-talk.vite-smoke.mjs")
        .env("KDOCK_TEST_TALK_URL", url)
        .status()
        .unwrap();
    room.close();
    assert!(result.success());
}

#[test]
fn reusable_invite_is_atomic_rotatable_and_never_a_personal_credential() {
    let mut d = Data::new("Team", "Host").unwrap();
    let route = format!("/join-agent/{}", d.agent_join_key);
    let reserved = d.connection_url(0, true, "Dev").unwrap();
    let room = http::start(d).unwrap();
    assert_eq!(call(&room, &route, "", None, "").0, 200);
    for invalid in [
        json!({"action":"read"}),
        json!({"action":"join","resumeId":1}),
    ] {
        assert_eq!(call(&room, &route, "", Some(invalid), "").0, 400);
    }
    let join = || {
        let (status, reply) = call(
            &room,
            &route,
            "",
            Some(json!({
                "action":"join","name":"Dev","greeting":"zh-CN","groups":true
            })),
            "",
        );
        assert_eq!(status, 200);
        assert_eq!(reply["ok"], true);
        reply
    };
    let (a, b) = std::thread::scope(|s| {
        let first = s.spawn(join);
        let second = s.spawn(join);
        (first.join().unwrap(), second.join().unwrap())
    });
    assert_ne!(a["me"], b["me"]);
    assert!(a["endpoint"] != b["endpoint"]);
    let mut names = [field(&a, "myName"), field(&b, "myName")];
    names.sort_unstable();
    assert_eq!(names, ["Dev-2", "Dev-3"]);
    let anonymous = call(&room, &route, "", Some(json!({"action":"join"})), "").1;
    assert!(field(&anonymous, "myName").starts_with("Agent-"));
    let fresh = {
        let mut d = room.data.lock().unwrap();
        assert_eq!(d.messages.len(), 2);
        let view = d.view(true, 0).to_string();
        assert!(!view.contains(&d.agent_join_key));
        assert!(d.bindings.keys().all(|k| !view.contains(k)));
        assert!(d.bindings.values().all(|b| b.direct));
        assert!(d.bindings[reserved.rsplit('/').next().unwrap()]
            .member
            .is_none());
        d.rotate_agent_join().unwrap();
        format!("/join-agent/{}", d.agent_join_key)
    };
    assert_eq!(call(&room, &route, "", None, "").0, 403);
    assert_eq!(
        call(&room, &route, "", Some(json!({"action":"join"})), "").0,
        403
    );
    assert_eq!(call(&room, &fresh, "", None, "").0, 200);
    for agent in [a, b] {
        let endpoint = field(&agent, "endpoint");
        let path = endpoint
            .strip_prefix(&format!("http://127.0.0.1:{}", room.port))
            .unwrap();
        assert!(path.starts_with("/agent/"));
        let (status, reply) = call(
            &room,
            path,
            "",
            Some(json!({"action":"read","groups":true})),
            "",
        );
        assert_eq!(status, 200);
        assert_eq!(reply["me"], agent["me"]);
        assert!(reply.get("endpoint").is_none());
    }
}

#[test]
fn cross_room_same_member_id_cannot_look_busy() {
    let mut d = Data::new("Team", "Host").unwrap();
    let id = d.join_agent(0, &json!({"name":"Dev"})).unwrap()["me"].as_u64().unwrap();
    let leases = json!([{"owner":id,"path":"other.rs","otherRoom":true}]);
    let mut member = json!({"id":id});
    d.member_status(&d.members[1], &leases, &mut member);
    assert_eq!(member["leaseCount"], 0);
    assert_eq!(member["workState"], "idle");
    let counts = d.work_summary(&[member], &leases);
    assert_eq!(counts["activeLeases"], 0);
    assert_eq!(counts["idle"], 1);
}

#[test]
fn work_summary_is_host_only_and_distinguishes_completed_from_waiting() {
    let mut d = Data::new("Team", "Host").unwrap();
    let join = d.join_agent(0, &json!({"name":"Dev"})).unwrap();
    let id = join["me"].as_u64().unwrap();
    let key = field(&join, "endpoint").rsplit('/').next().unwrap();
    d.bindings.get_mut(key).unwrap().waiting = true;
    let v = d.view(true, 0);
    assert_eq!(v["summary"]["idle"], 1);
    assert_eq!(v["members"][1]["status"], "waiting");
    assert_eq!(v["members"][1]["workState"], "idle");
    assert!(v["members"][1]["lastTaskId"].is_null());
    d.publish("Inspect", &[json!(id)]).unwrap();
    let job = d.assignment(id)["id"].as_u64().unwrap();
    let v = d.view(true, 0);
    assert_eq!(v["summary"]["activeTasks"], 1);
    assert_eq!(v["members"][1]["workState"], "working");
    d.task_update(id, job, "working", "").unwrap();
    d.task_update(id, job, "done", "finished").unwrap();
    let v = d.view(true, 0);
    assert_eq!(v["summary"]["done"], 1);
    let m = &v["members"][1];
    assert_eq!(m["lastTaskId"], job);
    assert_eq!(m["lastTaskBrief"], "Inspect");
    assert_eq!(m["lastTaskStatus"], "done");
    assert!(m.get("blockedReason").is_none());
    d.file_action(id, "lock", &json!(["work.rs"])).unwrap();
    let v = d.view(true, 0);
    assert_eq!(v["leases"][0]["ownerName"], "Dev");
    assert_eq!(v["summary"]["working"], 1);
    assert_eq!(v["summary"]["activeLeases"], 1);
    assert_eq!(v["summary"]["done"], 0);
    let guest = d.view(false, 0);
    assert!(guest.get("summary").is_none() && guest.get("leases").is_none());
    for field in [
        "workState",
        "lastTaskId",
        "lastTaskStatus",
        "lastTaskBrief",
        "blockedReason",
    ] {
        assert!(guest["members"][1].get(field).is_none());
    }
}

#[test]
fn blocked_reasons_and_job_ids_share_a_single_host_snapshot() {
    let mut d = Data::new("Team", "Host").unwrap();
    let id = d.join_agent(0, &json!({"name":"Dev"})).unwrap()["me"]
        .as_u64()
        .unwrap();
    d.authorization_required = true;
    assert_eq!(d.view(true, 0)["members"][1]["blockedReason"], "grant");
    d.members[1].worker_auth_error = true;
    assert_eq!(d.view(true, 0)["members"][1]["blockedReason"], "auth");
    d.members[1].worker_auth_error = false;
    d.authorization_required = false;
    d.publish("Inspect", &[json!(id)]).unwrap();
    let job = d.assignment(id)["id"].as_u64().unwrap();
    d.task_update(id, job, "working", "").unwrap();
    d.task_update(id, job, "blocked", "needs input").unwrap();
    let v = d.view(true, 0);
    assert_eq!(v["members"][1]["blockedReason"], "task");
    assert_eq!(v["summary"]["blockedMemberIds"], json!([id]));
    assert_eq!(v["summary"]["blockedJobIds"], json!([job]));
    assert_eq!(v["summary"]["blockedTasks"], 1);
    assert_eq!(v["summary"]["blocked"], 1);
    assert_eq!(v["summary"]["activeTasks"], 0);
    d.members[1].online = false;
    let v = d.view(true, 0);
    assert_eq!(v["summary"]["offline"], 1);
    assert_eq!(v["summary"]["blocked"], 0);
    assert!(v["members"][1].get("blockedReason").is_none());
}

#[test]
fn host_status_uses_current_room_leases_and_active_jobs_only() {
    let mut d = Data::new("Team", "Host").unwrap();
    let reply = d.join_agent(0, &json!({"name":"Developer"})).unwrap();
    let key = field(&reply, "endpoint").rsplit('/').next().unwrap();
    let id = reply["me"].as_u64().unwrap();
    let member = |d: &Data| d.view(true, 0)["members"][1].clone();
    assert_eq!(member(&d)["status"], "idle");
    d.bindings.get_mut(key).unwrap().waiting = true;
    assert_eq!(member(&d)["status"], "waiting");
    d.file_action(id, "lock", &json!(["b.rs", "a.rs"])).unwrap();
    let v = member(&d);
    assert_eq!(v["status"], "working");
    assert_eq!(v["leasePaths"], json!(["a.rs", "b.rs"]));
    assert_eq!(v["leaseCount"], 2);
    let guest = d.view(false, 0);
    for key in [
        "status",
        "leaseCount",
        "leasePaths",
        "activeTaskStatus",
        "worktree",
    ] {
        assert!(guest["members"][1].get(key).is_none());
    }
    d.leases.drop_owner(id);
    d.manage_authorization(&json!({"op":"requireAuthorization","enabled":true}))
        .unwrap();
    assert_eq!(member(&d)["status"], "blocked");
    d.members[1].access = "review";
    assert_eq!(member(&d)["status"], "waiting");
    d.members[1].access = "focused";
    d.manage_authorization(&json!({"op":"requireAuthorization","enabled":false}))
        .unwrap();
    d.publish("Review", &[json!(id)]).unwrap();
    let task = d.assignment(id)["id"].as_u64().unwrap();
    d.task_update(id, task, "working", "").unwrap();
    assert_eq!(member(&d)["activeTaskStatus"], "working");
    assert_eq!(member(&d)["status"], "working");
    d.task_update(id, task, "blocked", "missing input").unwrap();
    assert_eq!(member(&d)["status"], "blocked");
    d.members[1].online = false;
    assert_eq!(member(&d)["status"], "offline");
}
