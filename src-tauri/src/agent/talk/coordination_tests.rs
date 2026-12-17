use super::tests::call;
use super::*;
use std::time::Duration;

fn agent(d: &mut Data, name: &str) -> u64 {
    let id = d.add(name, "agent", None, "", "").unwrap();
    d.members.last_mut().unwrap().tasks = true;
    id
}

fn feed(d: &Data, id: u64) -> Vec<u64> {
    d.messages
        .iter()
        .filter(|m| d.visible_to(id, m))
        .map(|m| m["id"].as_u64().unwrap())
        .collect()
}

#[test]
fn focused_routing_tracks_member_ids_and_the_reporter_at_send_time() {
    let mut d = Data::new("Demo", "Host").unwrap();
    let ui = agent(&mut d, "UI");
    let api = agent(&mut d, "API");
    let lead = agent(&mut d, "Lead");
    let guest = d.add("Guest", "human", None, "", "").unwrap();
    let model = d.add("Model", "model", None, "local", "").unwrap();

    // Only an online, non-reviewer with a direct or MCP binding can report.
    assert!(d.set_reporter(ui).is_err());
    d.connection_url(1, true, "").unwrap();
    d.bindings.values_mut().next().unwrap().member = Some(lead);
    d.set_access(lead, "review").unwrap();
    assert!(d.set_reporter(lead).is_err());
    d.set_access(lead, "focused").unwrap();
    d.post(1, "stand-up").unwrap(); // 1
    d.set_reporter(lead).unwrap();
    assert_eq!(d.policy(lead)["isReporter"], true);
    assert_eq!(d.policy(ui)["reporter"]["id"], lead);
    assert!(d.set_access(lead, "review").is_err());
    d.post(1, "status for lead").unwrap(); // 2
    d.post(api, "internal progress").unwrap(); // 3
    d.post(1, "@UI screen ready?").unwrap(); // 4
    d.post(ui, "@API please confirm").unwrap(); // 5
    d.post(1, "@all check in").unwrap(); // 6
    d.publish("ask @UI about contract", &[json!(api)]).unwrap(); // 7
    assert_eq!(feed(&d, ui), [1, 4, 5, 6]);
    assert_eq!(feed(&d, api), [1, 3, 5, 6, 7]);
    assert_eq!(feed(&d, lead), [1, 2, 3, 4, 5, 6, 7]);
    assert_eq!(feed(&d, guest), feed(&d, lead));
    assert_eq!(feed(&d, model), [1, 6]);
    let history = d.prompt(d.members.last().unwrap())[1]["content"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(history.contains("check in"));
    assert!(!history.contains("internal progress"));
    assert!(!history.contains("status for lead"));

    for access in ["open", "review"] {
        d.set_access(ui, access).unwrap();
        assert_eq!(feed(&d, ui), feed(&d, guest));
    }
    d.set_access(ui, "focused").unwrap();
    d.rename(ui, "Frontend").unwrap();
    d.rename(api, "UI").unwrap();
    d.leave(lead);
    assert!(d.reporter.is_none());
    assert!(d.bindings.is_empty());
    d.post(1, "stand-up again").unwrap();
    assert_eq!(feed(&d, ui), [1, 4, 5, 6, 8]);
    assert_eq!(feed(&d, api), [1, 3, 5, 6, 7, 8]);
}

#[test]
fn file_reservations_are_atomic_and_owned_by_the_queue_head() {
    let mut d = Data::new("Demo", "Host").unwrap();
    let a = agent(&mut d, "Writer");
    let b = agent(&mut d, "Peer");
    let cr = agent(&mut d, "Reviewer");
    let model = d.add("Model", "model", None, "local", "").unwrap();
    d.set_access(cr, "review").unwrap();
    let files = json!(["src/form.ts"]);
    for owners in [
        vec![json!(cr)],
        vec![json!(model)],
        vec![json!(a), json!(b)],
    ] {
        assert_eq!(
            d.publish_files("write", &owners, &files).unwrap_err(),
            "writer"
        );
    }
    assert!(d.jobs.is_empty() && d.messages.is_empty());
    d.publish_files("write", &[json!(a)], &files).unwrap();
    let task = d.assignment(a);
    let first = task["id"].as_u64().unwrap();
    assert_eq!(task["files"], files);
    assert_eq!(d.set_access(a, "review").unwrap_err(), "roleBusy");
    assert_eq!(
        d.publish_files(
            "parallel",
            &[json!(b)],
            &json!(["other.ts", "SRC\\FORM.ts"])
        )
        .unwrap_err(),
        "conflict"
    );
    assert_eq!(
        d.publish_files("queued", &[json!(a)], &json!(["other.ts"]))
            .unwrap_err(),
        "writer"
    );
    assert_eq!(d.jobs.len(), 1);
    assert_eq!(d.messages.len(), 1);
    assert_eq!(d.leases.view().as_array().unwrap().len(), 1);
    assert_eq!(
        d.file_action(a, "unlock", &files).unwrap()["released"],
        json!([])
    );

    d.task_update(a, first, "working", "").unwrap();
    d.publish("later", &[json!(a)]).unwrap();
    let second = d.jobs.last().unwrap().view()["id"].as_u64().unwrap();
    d.cancel_jobs(None, Some(second), "cancelled");
    assert!(d.task_update(b, first, "done", "forged").is_err());
    assert_eq!(d.file_action(b, "lock", &files).unwrap()["ok"], false);
    d.task_update(a, first, "done", "saved").unwrap();
    assert!(!d.leases.has_owner(a));
    d.publish_files("next write", &[json!(b)], &files).unwrap();
    assert!(d.task_update(a, first, "done", "stale").is_err());
    assert!(d.leases.has_owner(b));
    d.cancel_jobs(Some(b), None, "cancelled");
    assert_eq!(d.leases.view(), json!([]));
}

#[test]
fn stale_task_cannot_claim_or_release_files_of_its_successor() {
    let mut d = Data::new("project", "Host").unwrap();
    let a = agent(&mut d, "Writer");
    d.publish("first", &[json!(a)]).unwrap();
    let old = d.assignment(a)["id"].as_u64().unwrap();
    let stale = json!({"taskId":old,"paths":["src/a.rs"]});
    assert!(d.lease_request(a, "lock", &stale).is_ok());
    d.cancel_jobs(None, Some(old), "cancelled");
    assert!(d.lease_request(a, "lock", &stale).is_err());
    d.publish("next", &[json!(a)]).unwrap();
    let fresh = json!({"taskId":d.assignment(a)["id"],"paths":["src/a.rs"]});
    assert!(d.lease_request(a, "lock", &fresh).is_ok());
    assert!(d.lease_request(a, "unlock", &stale).is_err());
    assert!(d.lease_request(a, "unlock", &json!({"paths":[]})).is_err());
    assert!(d.leases.has_owner(a));
    assert!(d.lease_request(a, "unlock", &fresh).is_ok());
    assert!(!d.leases.has_owner(a));
    d.cancel_jobs(Some(a), None, "cancelled");
    let chat = json!({"paths":["src/a.rs"]});
    d.lease_request(a, "lock", &chat).unwrap();
    assert!(d.publish("other", &[json!(a)]).is_err());
    assert!(d.leases.has_owner(a));
    d.lease_request(a, "unlock", &chat).unwrap();
    assert!(d.publish("other", &[json!(a)]).is_ok());
}

#[test]
fn abandoning_work_releases_reservations_and_dynamic_locks() {
    for reason in ["blocked", "offline", "leave"] {
        let mut d = Data::new("Demo", "Host").unwrap();
        let a = agent(&mut d, "Writer");
        let b = agent(&mut d, "Next");
        d.publish_files("write", &[json!(a)], &json!(["one.ts"]))
            .unwrap();
        assert_eq!(
            d.file_action(a, "lock", &json!(["two.ts"])).unwrap()["ok"],
            true
        );
        let id = d.assignment(a)["id"].as_u64().unwrap();
        match reason {
            "blocked" => d.task_update(a, id, "blocked", "cannot continue").unwrap(),
            "offline" => {
                d.members[1].seen -= Duration::from_secs(91);
                d.maintenance();
                assert_eq!(d.jobs[0].view()["status"], "offline");
            }
            _ => d.leave(a),
        }
        assert!(d.assignment(a).is_null());
        assert!(d.task_update(a, id, "done", "late").is_err());
        d.publish_files("retry", &[json!(b)], &json!(["one.ts", "two.ts"]))
            .unwrap();
    }
}

#[test]
fn http_agents_receive_scoped_history_goals_and_write_permissions() {
    let mut d = Data::new("Demo", "Host").unwrap();
    let join = format!("/join/{}", d.invite);
    let writer = agent(&mut d, "Writer");
    let partner = agent(&mut d, "Partner");
    d.members[1].goals = true;
    d.members[2].goals = true;
    let room = http::start(d).unwrap();
    let (status, session) = call(
        &room,
        &join,
        "",
        Some(json!({"kind":"agent","name":"Observer","tasks":true,"access":"open"})),
        "",
    );
    assert_eq!(status, 200);
    let me = session["id"].as_u64().unwrap();
    let auth = session["token"].as_str().unwrap();
    let get = |after: u64| {
        let (code, view) = call(&room, &format!("/api?after={after}"), auth, None, "");
        assert_eq!(code, 200);
        view
    };
    let post = |req| call(&room, "/api", auth, Some(req), "");
    {
        let mut d = room.data.lock().unwrap();
        d.post(writer, "not addressed").unwrap();
        d.post(1, "@Observer ready?").unwrap();
        d.start_goal("team design", 6).unwrap();
        let ticket = d.assignment(writer)["ticket"].clone();
        d.goal_reply(
            writer,
            &json!({"ticket":ticket,"decision":"propose","text":"team proposal"}),
        )
        .unwrap();
        assert_eq!(feed(&d, partner), [3]);
    }
    let view = get(0);
    assert_eq!(view["policy"]["access"], "focused");
    assert_eq!(view["messages"].as_array().unwrap().len(), 1);
    assert_eq!(view["messages"][0]["mentionedMe"], true);
    assert!(view["goal"].is_null() && view["speaker"].is_null());
    assert!(!view.to_string().contains("team proposal"));
    assert_eq!(view["last"], 3);
    assert_eq!(get(3)["messages"], json!([]));
    assert_eq!(post(json!({"action":"reporter","id":me})).0, 403);
    assert_eq!(post(json!({"action":"access","access":"open"})).0, 403);
    room.data.lock().unwrap().set_access(me, "review").unwrap();
    let review = get(0);
    assert_eq!(review["policy"]["access"], "review");
    assert_eq!(review["goal"]["proposal"], "team proposal");
    assert_eq!(review["messages"].as_array().unwrap().len(), 3);
    let lock = json!({"action":"lock","owner":writer,"paths":["shared.rs"]});
    let (code, denied) = post(lock.clone());
    assert_eq!(code, 400);
    assert_eq!(denied["error"], "readOnly");
    {
        let mut d = room.data.lock().unwrap();
        d.end_goal("stopped");
        d.set_access(me, "open").unwrap();
    }
    assert_eq!(post(lock).1["ok"], true);
    assert!(room.data.lock().unwrap().leases.has_owner(me));
    assert!(get(0).get("leases").is_none());
    assert_eq!(
        post(json!({"action":"unlock","paths":["shared.rs"]})).1["released"],
        json!(["shared.rs"])
    );
    assert_eq!(post(json!({"action":"leave"})).0, 200);
    assert_eq!(call(&room, "/api", auth, None, "").0, 403);
    room.close();
}
