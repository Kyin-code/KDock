use super::*;
use crate::agent::talk::tests::call;

fn grant(id: u64) -> Value {
    json!({"op":"grant","memberId":id,"version":0,"mode":"write",
        "worktreeRoot":std::env::current_dir().unwrap(),
        "paths":["src/lib/","Cargo.toml"],"ttlSeconds":3600})
}

fn invite(d: &mut Data, name: &str) -> String {
    let url = d.connection_url(0, true, name).unwrap();
    url.rsplit('/').next().unwrap().to_owned()
}

fn join(d: &mut Data, name: &str) -> String {
    let key = invite(d, name);
    invoke(d, &key, "talk_join", &json!({})).unwrap();
    key
}

#[test]
fn named_invite_moves_to_one_identity_only() {
    let mut d = Data::new("Room", "Host").unwrap();
    let first = join(&mut d, "Observer");
    let key = invite(&mut d, "Writer");
    let id = &d.bindings[&key].invite_id;
    assert_ne!(id, &key);
    let mut request = grant(2);
    request.as_object_mut().unwrap().remove("memberId");
    request["inviteId"] = json!(id);
    d.manage_authorization(&request).unwrap();
    let host = d.view(true, 0);
    assert_eq!(host["authorizations"][1]["inviteId"], request["inviteId"]);
    assert!(!host.to_string().contains(&key));
    assert!(d.view(false, 0).get("authorizations").is_none());
    let joined = invoke(
        &mut d,
        &key,
        "talk_join",
        &json!({"name":"Other","groups":true}),
    )
    .unwrap();
    let a = &joined["policy"]["authorization"];
    assert_eq!(joined["myName"], "Writer");
    assert_eq!(a["memberId"], 3);
    assert_eq!(a["mode"], "write");
    assert_eq!(a["source"], "host");
    assert_eq!(a["version"], 1);
    assert_eq!(a["paths"], request["paths"]);
    assert!(a.get("inviteId").is_none());
    assert_eq!(
        a["expiresAt"].as_i64().unwrap() - a["issuedAt"].as_i64().unwrap(),
        3600000
    );
    assert_eq!(d.manage_authorization(&request).unwrap_err(), "inviteUsed");
    let observer = invoke(&mut d, &first, "talk_read", &json!({})).unwrap();
    assert!(!observer.to_string().contains("worktreeRoot"));
    assert!(!observer
        .to_string()
        .contains(request["inviteId"].as_str().unwrap()));
    d.remove_by_host(3).unwrap();
    let replacement = join(&mut d, "Writer");
    let v = invoke(&mut d, &replacement, "talk_read", &json!({})).unwrap();
    assert_ne!(v["me"], 3);
    assert!(v["policy"]["authorization"].is_null());
    assert!(d.manage_authorization(&grant(3)).is_err());
}

#[test]
fn generic_expired_and_recovery_urls_cannot_receive_invitation_grants() {
    let mut d = Data::new("Room", "Host").unwrap();
    let mut request = grant(2);
    request.as_object_mut().unwrap().remove("memberId");
    let generic = invite(&mut d, "");
    request["inviteId"] = json!(d.bindings[&generic].invite_id);
    assert_eq!(d.manage_authorization(&request).unwrap_err(), "inviteUsed");
    let key = invite(&mut d, "Writer");
    request["inviteId"] = json!(d.bindings[&key].invite_id);
    d.bindings.get_mut(&key).unwrap().created -= Duration::from_secs(901);
    assert_eq!(d.manage_authorization(&request).unwrap_err(), "inviteUsed");
    join(&mut d, "Writer");
    d.members[1].online = false;
    let url = d.resume_url(0, true, 2).unwrap();
    let key = url.rsplit('/').next().unwrap();
    request["inviteId"] = json!(d.bindings[key].invite_id);
    assert_eq!(d.manage_authorization(&request).unwrap_err(), "inviteUsed");
}

#[test]
fn locks_renewals_and_reservations_share_the_same_scope() {
    let mut d = Data::new("Room", "Host").unwrap();
    let key = join(&mut d, "Writer");
    d.manage_authorization(&grant(2)).unwrap();
    let good = json!(["src\\lib\\a.rs", "./Cargo.toml"]);
    for _ in 0..2 {
        assert_eq!(d.file_action(2, "lock", &good).unwrap()["ok"], true);
    }
    let mixed = json!(["src/lib/a.rs", "src/library/a.rs"]);
    assert_eq!(
        d.file_action(2, "lock", &mixed).unwrap_err(),
        "authorizationScope"
    );
    assert_eq!(d.leases.view().as_array().unwrap().len(), 2);
    for path in [
        "src/lib",
        "src/Lib/a.rs",
        "Cargo.toml/next",
        "../bad",
        "src/lib/../x",
        "C:/x",
        "/etc",
        "src/lib/CON",
    ] {
        assert!(d.file_action(2, "lock", &json!([path])).is_err(), "{path}");
    }
    d.file_action(2, "unlock", &json!([])).unwrap();
    assert_eq!(
        d.publish_files("write", &[json!(2)], &mixed).unwrap_err(),
        "authorizationScope"
    );
    assert!(d.jobs.is_empty() && !d.leases.has_owner(2));
    d.publish_files("write", &[json!(2)], &good).unwrap();
    let task = d.assignment(2)["id"].clone();
    d.task_update(2, task.as_u64().unwrap(), "working", "")
        .unwrap();
    d.publish_files("read next", &[json!(2)], &Value::Null)
        .unwrap();
    assert_eq!(d.set_access(2, "review").unwrap_err(), "roleBusy");
    d.manage_authorization(&json!({"op":"revoke","memberId":2,"version":1}))
        .unwrap();
    assert_eq!(d.jobs[0].status, "cancelled");
    assert!(d.jobs[1].active());
    assert!(!d.leases.has_owner(2));
    let renew = json!({"paths":good,"taskId":task});
    assert_eq!(
        invoke(&mut d, &key, "talk_lock", &renew).unwrap_err(),
        "staleTask"
    );
    assert_eq!(
        d.file_action(2, "lock", &good).unwrap_err(),
        "authorizationRequired"
    );
    assert_eq!(d.manage_authorization(&grant(2)).unwrap_err(), "changed");
}

#[test]
fn reviewer_and_task_only_cannot_escalate_or_grant_themselves() {
    let mut d = Data::new("Room", "Host").unwrap();
    let key = join(&mut d, "Reviewer");
    d.set_access(2, "review").unwrap();
    assert_eq!(d.manage_authorization(&grant(2)).unwrap_err(), "readOnly");
    let mut read = grant(2);
    read["mode"] = json!("read");
    d.manage_authorization(&read).unwrap();
    assert_eq!(d.policy(2)["authorization"]["mode"], "read");
    for op in [
        "talk_grant",
        "talk_revoke",
        "talk_grantBatch",
        "talk_requireAuthorization",
    ] {
        assert!(invoke(&mut d, &key, op, &grant(2)).is_err());
    }
    let files = json!(["Cargo.toml"]);
    assert_eq!(d.file_action(2, "lock", &files).unwrap_err(), "readOnly");
    d.set_access(2, "open").unwrap();
    assert_eq!(d.file_action(2, "lock", &files).unwrap_err(), "readOnly");
    assert_eq!(
        d.publish_files("write", &[json!(2)], &files).unwrap_err(),
        "readOnly"
    );
    join(&mut d, "Worker");
    d.members[2].task_only = true;
    assert_eq!(d.manage_authorization(&grant(3)).unwrap_err(), "readOnly");
    d.members[2].task_only = false;
    d.manage_authorization(&grant(3)).unwrap();
    assert_eq!(d.set_access(3, "review").unwrap_err(), "revokeFirst");
}

#[test]
fn write_roots_are_exclusive_across_batches_until_revoked() {
    let mut d = Data::new("Room", "Host").unwrap();
    join(&mut d, "Writer");
    join(&mut d, "Peer");
    d.manage_authorization(&grant(2)).unwrap();
    let mut renewal = grant(2);
    renewal["version"] = json!(1);
    d.manage_authorization(&renewal).unwrap();
    let batch = json!({"op":"grantBatch","mode":"write","ttlSeconds":90,"paths":["other/"],
        "targets":[{"memberId":3,"name":"Peer","access":"focused","version":0,
        "worktreeRoot":std::env::current_dir().unwrap().join(".")}]});
    assert_eq!(d.manage_authorization(&batch).unwrap_err(), "worktreeRoot");
    assert!(d.policy(3)["authorization"].is_null());
    d.manage_authorization(&json!({"op":"revoke","memberId":2,"version":2}))
        .unwrap();
    d.manage_authorization(&batch).unwrap();
}

#[test]
fn pending_writer_blocks_a_second_writer_but_allows_a_reader() {
    let mut d = Data::new("Room", "Host").unwrap();
    join(&mut d, "Peer");
    join(&mut d, "Reviewer");
    let key = invite(&mut d, "Writer");
    let mut req = grant(2);
    req.as_object_mut().unwrap().remove("memberId");
    req["inviteId"] = json!(d.bindings[&key].invite_id);
    d.manage_authorization(&req).unwrap();
    assert_eq!(
        d.manage_authorization(&grant(2)).unwrap_err(),
        "worktreeRoot"
    );
    let mut read = grant(3);
    read["mode"] = json!("read");
    d.manage_authorization(&read).unwrap();
    d.manage_authorization(&json!({"op":"revoke","inviteId":req["inviteId"],"version":1}))
        .unwrap();
    d.manage_authorization(&grant(2)).unwrap();
    req["version"] = json!(2);
    assert_eq!(d.manage_authorization(&req).unwrap_err(), "worktreeRoot");
}

#[test]
fn batch_is_atomic_and_requires_explicit_current_identities() {
    let mut d = Data::new("Room", "Host").unwrap();
    join(&mut d, "Writer");
    join(&mut d, "Peer");
    let root = std::env::current_dir().unwrap();
    let mut req = json!({"op":"grantBatch","mode":"read","ttlSeconds":20,
    "paths":["src/"], "targets":[
        {"memberId":2,"name":"Writer","version":0,"access":"focused","worktreeRoot":root},
        {"memberId":3,"name":"Peer","version":0,"access":"focused","worktreeRoot":root}
    ]});
    for (field, value) in [
        ("memberId", json!(2)),
        ("version", json!(1)),
        ("access", json!("review")),
        ("name", json!("Other")),
        ("worktreeRoot", json!("relative")),
    ] {
        let mut bad = req.clone();
        bad["targets"][1][field] = value;
        assert!(d.manage_authorization(&bad).is_err());
        assert!(d.policy(2)["authorization"].is_null());
    }
    req["mode"] = json!("write");
    assert_eq!(d.manage_authorization(&req).unwrap_err(), "worktreeRoot");
    req["mode"] = json!("read");
    d.manage_authorization(&req).unwrap();
    for i in 2..=3 {
        assert_eq!(d.policy(i)["authorization"]["memberId"], i);
    }
    assert_eq!(d.manage_authorization(&req).unwrap_err(), "changed");
}

#[test]
fn unrestricted_legacy_locks_stop_on_explicit_room_enforcement() {
    let mut d = Data::new("Room", "Host").unwrap();
    let key = join(&mut d, "OldClient");
    let paths = json!(["Cargo.toml"]);
    let old = invoke(&mut d, &key, "talk_read", &json!({"after":0})).unwrap();
    assert_eq!(old["policy"]["authorizationRequired"], false);
    assert!(old["policy"]["authorization"].is_null());
    assert_eq!(d.file_action(2, "lock", &paths).unwrap()["ok"], true);
    d.manage_authorization(&json!({"op":"requireAuthorization","enabled":true}))
        .unwrap();
    assert!(!d.leases.has_owner(2));
    assert_eq!(
        d.file_action(2, "lock", &paths).unwrap_err(),
        "authorizationRequired"
    );
    assert_eq!(
        d.publish_files("write", &[json!(2)], &paths).unwrap_err(),
        "authorizationRequired"
    );
    join(&mut d, "Late");
    assert_eq!(d.policy(3)["authorizationRequired"], true);
    d.manage_authorization(&grant(2)).unwrap();
    assert_eq!(d.file_action(2, "lock", &paths).unwrap()["ok"], true);
    assert_eq!(
        d.file_action(3, "lock", &paths).unwrap_err(),
        "authorizationRequired"
    );
}

#[test]
fn expiry_drops_leases_and_recovery_needs_a_fresh_grant() {
    let mut d = Data::new("Room", "Host").unwrap();
    let old = join(&mut d, "Writer");
    let mut req = grant(2);
    req["ttlSeconds"] = json!(1);
    d.manage_authorization(&req).unwrap();
    let files = json!(["Cargo.toml"]);
    d.publish_files("write", &[json!(2)], &files).unwrap();
    std::thread::sleep(Duration::from_millis(1020));
    assert_eq!(
        d.file_action(2, "lock", &files).unwrap_err(),
        "authorizationRequired"
    );
    d.maintenance();
    assert!(!d.leases.has_owner(2));
    assert_eq!(d.jobs[0].status, "cancelled");
    assert!(d.policy(2)["authorization"].is_null());
    let mut again = grant(2);
    again["version"] = json!(2);
    d.manage_authorization(&again).unwrap();
    d.members[1].seen -= Duration::from_secs(91);
    let url = d.resume_url(0, true, 2).unwrap();
    assert!(!d.bindings.contains_key(&old));
    let key = url.rsplit('/').next().unwrap();
    let resumed = invoke(&mut d, key, "talk_join", &json!({})).unwrap();
    assert_eq!(resumed["me"], 2);
    assert!(resumed["policy"]["authorization"].is_null());
    assert_eq!(resumed["policy"]["authorizationRequired"], true);
    assert_eq!(
        d.file_action(2, "lock", &files).unwrap_err(),
        "authorizationRequired"
    );
}

#[test]
fn grant_wakes_stale_tag_and_revoke_interrupts_a_live_wait() {
    let room = http::start(Data::new("Room", "Host").unwrap()).unwrap();
    let url = room
        .data
        .lock()
        .unwrap()
        .connection_url(room.port, true, "Writer")
        .unwrap();
    let path = &url[url.find("/agent/").unwrap()..];
    let post = |body| call(&room, path, "", Some(body), "").1;
    let start = post(json!({"action":"join","groups":true}));
    room.data
        .lock()
        .unwrap()
        .manage_authorization(&grant(2))
        .unwrap();
    let wait = |tag: &Value| {
        post(json!({"action":"wait","groups":true,"omitSelf":true,
        "after":0,"seconds":4,"contextTag":tag}))
    };
    let t = Instant::now();
    let active = wait(&start["contextTag"]);
    assert!(t.elapsed() < Duration::from_secs(3));
    assert_eq!(active["policy"]["authorization"]["memberId"], 2);
    let unchanged = post(json!({"action":"read","groups":true,"contextTag":active["contextTag"]}));
    assert_eq!(unchanged["contextUnchanged"], true);
    std::thread::scope(|scope| {
        let waiter = scope.spawn(|| wait(&active["contextTag"]));
        let t = Instant::now();
        loop {
            let mut d = room.data.lock().unwrap();
            if d.bindings.values().any(|b| b.waiting) {
                d.manage_authorization(&json!({"op":"revoke","memberId":2,"version":1}))
                    .unwrap();
                break;
            }
            drop(d);
            assert!(t.elapsed() < Duration::from_secs(2));
            std::thread::sleep(Duration::from_millis(10));
        }
        let revoked = waiter.join().unwrap();
        assert!(t.elapsed() < Duration::from_secs(3));
        assert_ne!(active["contextTag"], revoked["contextTag"]);
        assert_ne!(revoked["contextTag"], start["contextTag"]);
        assert_eq!(revoked["policy"]["authorizationVersion"], 2);
        assert!(revoked["policy"]["authorization"].is_null());
    });
    let t = Instant::now();
    assert_eq!(
        wait(&active["contextTag"])["policy"]["authorizationVersion"],
        2
    );
    assert!(t.elapsed() < Duration::from_secs(3));
}

#[test]
fn stale_renewal_and_temporary_write_job_cannot_survive_regrant() {
    let mut d = Data::new("Room", "Host").unwrap();
    let key = join(&mut d, "Writer");
    d.manage_authorization(&grant(2)).unwrap();
    let root = d.policy(2)["authorization"]["worktreeRoot"].clone();
    d.publish("temporary edit", &[json!(2)]).unwrap();
    let mut lock = json!({"authorizationVersion":1,"worktreeRoot":"other","paths":["Cargo.toml"],
        "taskId":d.assignment(2)["id"]});
    assert_eq!(
        invoke(&mut d, &key, "talk_lock", &lock).unwrap_err(),
        "worktreeRoot"
    );
    lock["worktreeRoot"] = root;
    assert_eq!(
        invoke(&mut d, &key, "talk_lock", &lock).unwrap()["ok"],
        true
    );
    invoke(&mut d, &key, "talk_unlock", &lock).unwrap();
    assert!(!d.leases.has_owner(2));
    d.manage_authorization(&json!({"op":"revoke","memberId":2,"version":1}))
        .unwrap();
    assert_eq!(d.jobs[0].status, "cancelled");
    let mut new = grant(2);
    new["version"] = json!(2);
    d.manage_authorization(&new).unwrap();
    lock.as_object_mut().unwrap().remove("taskId");
    assert_eq!(
        invoke(&mut d, &key, "talk_lock", &lock).unwrap_err(),
        "authorizationChanged"
    );
    lock["authorizationVersion"] = json!(3);
    assert_eq!(
        invoke(&mut d, &key, "talk_lock", &lock).unwrap()["ok"],
        true
    );
}

#[test]
fn legacy_api_join_and_poll_cannot_grant_or_bypass_scope() {
    let mut d = Data::new("Room", "Host").unwrap();
    d.manage_authorization(&json!({"op":"requireAuthorization","enabled":true}))
        .unwrap();
    let route = format!("/join/{}", d.invite);
    let room = http::start(d).unwrap();
    let (status, joined) = call(
        &room,
        &route,
        "",
        Some(json!({"kind":"agent","name":"Writer"})),
        "",
    );
    assert_eq!(status, 200);
    assert_eq!(joined["policy"]["authorizationRequired"], true);
    let token = field(&joined, "token");
    assert_ne!(
        call(
            &room,
            "/api",
            token,
            Some(json!({"action":"grant","memberId":2})),
            ""
        )
        .0,
        200
    );
    room.data
        .lock()
        .unwrap()
        .manage_authorization(&grant(2))
        .unwrap();
    let (_, view) = call(&room, "/api", token, None, "");
    assert_eq!(view["policy"]["authorization"]["memberId"], 2);
    assert!(view.get("authorizations").is_none());
    let lock = json!({"action":"lock","paths":["outside.rs"]});
    assert_eq!(
        call(&room, "/api", token, Some(lock), "").1["error"],
        "authorizationScope"
    );
}

#[test]
fn cold_reopen_keeps_only_restrictions() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("room.db");
    let mut hub = storage::Hub::at(&path).unwrap();
    let info = hub
        .manage(&json!({"op":"create","topic":"Room","name":"Host"}))
        .unwrap()
        .unwrap();
    let id = field(&info, "roomId");
    {
        let mut d = hub.room(id).unwrap().data.lock().unwrap();
        join(&mut d, "Writer");
        d.manage_authorization(&grant(2)).unwrap();
    }
    drop(hub);
    let mut hub = storage::Hub::at(&path).unwrap();
    let v = hub
        .manage(&json!({"op":"open","roomId":id}))
        .unwrap()
        .unwrap();
    assert!(v["authorizations"][0]["authorization"].is_null());
    assert_eq!(v["authorizations"][0]["required"], true);
    let mut d = hub.room(id).unwrap().data.lock().unwrap();
    let url = d.resume_url(0, true, 2).unwrap();
    let key = url.rsplit('/').next().unwrap();
    let resumed = invoke(&mut d, key, "talk_join", &json!({})).unwrap();
    assert!(resumed["policy"]["authorization"].is_null());
    assert_eq!(
        d.file_action(2, "lock", &json!(["Cargo.toml"]))
            .unwrap_err(),
        "authorizationRequired"
    );
}

#[test]
fn host_can_disable_and_reenable_without_resurrecting_grants() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("policy.db");
    let mut hub = storage::Hub::at(&path).unwrap();
    let room = hub
        .manage(&json!({"op":"create","topic":"Room","name":"Host"}))
        .unwrap()
        .unwrap();
    let id = field(&room, "roomId");
    let toggle = |enabled| json!({"op":"requireAuthorization","enabled":enabled});
    let files = json!(["Cargo.toml"]);
    {
        let mut d = hub.room(id).unwrap().data.lock().unwrap();
        let key = join(&mut d, "Writer");
        let waiting = invite(&mut d, "Reserved");
        let mut read = grant(2);
        read.as_object_mut().unwrap().remove("memberId");
        read["inviteId"] = json!(d.bindings[&waiting].invite_id);
        read["mode"] = json!("read");
        d.manage_authorization(&toggle(true)).unwrap();
        d.manage_authorization(&grant(2)).unwrap();
        d.manage_authorization(&read).unwrap();
        let old = d.policy_revision;
        assert!(invoke(&mut d, &key, "talk_requireAuthorization", &toggle(false)).is_err());
        assert!(d
            .manage_authorization(&json!({"op":"requireAuthorization","enabled":0}))
            .is_err());
        assert!(d.authorization_required);
        d.manage_authorization(&toggle(false)).unwrap();
        assert!(d.policy_revision > old);
        for row in d.authorization_table().as_array().unwrap() {
            assert_eq!(row["required"], false);
            assert!(row["authorization"].is_null());
            assert_eq!(row["version"], 2);
        }
        let joined = invoke(&mut d, &waiting, "talk_join", &json!({})).unwrap();
        assert_eq!(joined["policy"]["authorizationRequired"], false);
        assert_eq!(joined["policy"]["authorizationVersion"], 2);
        assert_eq!(d.file_action(2, "lock", &files).unwrap()["ok"], true);
        d.save().unwrap();
    }
    drop(hub);
    for enabled in [false, true] {
        let mut hub = storage::Hub::at(&path).unwrap();
        let v = hub
            .manage(&json!({"op":"open","roomId":id}))
            .unwrap()
            .unwrap();
        assert_eq!(v["authorizationRequired"], enabled);
        assert!(v["authorizations"][0]["authorization"].is_null());
        let mut d = hub.room(id).unwrap().data.lock().unwrap();
        if !enabled {
            d.manage_authorization(&toggle(true)).unwrap();
        }
        assert_eq!(
            d.authorize_write(2, &files).unwrap_err(),
            "authorizationRequired"
        );
    }
}

#[test]
fn failed_disable_does_not_relax_a_live_room_or_create_a_ghost_seat() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("policy.db");
    let mut hub = storage::Hub::at(&path).unwrap();
    let info = hub
        .manage(&json!({"op":"create","topic":"Room","name":"Host"}))
        .unwrap()
        .unwrap();
    let mut d = hub
        .room(field(&info, "roomId"))
        .unwrap()
        .data
        .lock()
        .unwrap();
    join(&mut d, "Writer");
    invite(&mut d, "Pending");
    d.manage_authorization(&json!({"op":"requireAuthorization","enabled":true}))
        .unwrap();
    d.manage_authorization(&grant(2)).unwrap();
    let policy = d.authorization_table();
    let revision = d.policy_revision;
    let credentials = d.bindings.len();
    let db = rusqlite::Connection::open(&path).unwrap();
    db.execute_batch(
        "CREATE TRIGGER fail_save BEFORE UPDATE ON rooms BEGIN SELECT RAISE(ABORT,'test'); END;",
    )
    .unwrap();
    assert!(d
        .manage_authorization(&json!({"op":"requireAuthorization","enabled":false}))
        .is_err());
    assert!(d.authorization_required);
    assert_eq!(d.authorization_table(), policy);
    assert_eq!(d.policy_revision, revision);
    assert!(d
        .join_agent(0, &json!({"name":"New","greeting":"en"}))
        .is_err());
    assert_eq!(d.members.len(), 2);
    assert!(d.messages.is_empty());
    assert_eq!(d.bindings.len(), credentials);
    db.execute_batch("DROP TRIGGER fail_save").unwrap();
}

#[test]
fn shared_link_does_not_survive_storage_or_reactivate_a_member() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("private.db");
    let mut hub = storage::Hub::at(&path).unwrap();
    let info = hub
        .manage(&json!({"op":"create","topic":"Team","name":"Host"}))
        .unwrap()
        .unwrap();
    let id = field(&info, "roomId");
    let (shared, personal) = {
        let mut d = hub.room(id).unwrap().data.lock().unwrap();
        let response = d.join_agent(0, &json!({"name":"Writer"})).unwrap();
        d.manage_authorization(&grant(2)).unwrap();
        let shown = d.view(true, 0);
        let tree = field(&shown["members"][1], "worktree");
        assert!(!tree.is_empty() && !tree.contains(['/', '\\']));
        assert!(d.view(false, 0)["members"][1].get("worktree").is_none());
        (
            d.agent_join_key.clone(),
            field(&response, "endpoint")
                .rsplit('/')
                .next()
                .unwrap()
                .to_owned(),
        )
    };
    let db = rusqlite::Connection::open(&path).unwrap();
    let snapshot: String = db
        .query_row(
            "SELECT CAST(snapshot AS TEXT) FROM rooms WHERE id=?1",
            [id],
            |r| r.get(0),
        )
        .unwrap();
    assert!(!snapshot.contains(&shared) && !snapshot.contains(&personal));
    drop(hub);
    let mut hub = storage::Hub::at(&path).unwrap();
    hub.manage(&json!({"op":"open","roomId":id})).unwrap();
    let mut d = hub.room(id).unwrap().data.lock().unwrap();
    assert!(d.agent_join_key != shared);
    assert!(!d.bindings.contains_key(&personal));
    let next = d.join_agent(0, &json!({"name":"writer"})).unwrap();
    assert_eq!(next["myName"], "writer-2");
    assert_eq!(next["me"], 3);
    assert!(next["policy"]["authorization"].is_null());
}
