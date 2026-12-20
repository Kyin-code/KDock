use super::*;

fn room() -> Data {
    let mut d = Data::new("Test", "主持人").unwrap();
    for (name, kind) in [
        ("甲", "agent"),
        ("乙", "agent"),
        ("审查", "agent"),
        ("旁听", "human"),
        ("内置", "model"),
        ("汇报", "agent"),
    ] {
        d.add(name, kind, None, "", "").unwrap();
    }
    d.set_access(3, "open").unwrap();
    d.set_access(4, "review").unwrap();
    d.reporter = Some(7);
    d.manage_group(&json!({"op":"createGroup","name":"小组","targets":[2]}))
        .unwrap();
    d
}

#[test]
fn private_audience_precedes_room_roles_and_mentions() {
    let mut d = room();
    d.send_in_group(1, 1, "组内简报").unwrap();
    d.send_in_group(2, 1, "@所有人 看这里").unwrap();
    assert!(d.messages[0].get("reportTo").is_none());
    assert_eq!(d.messages[1]["mentions"], json!([1, 2]));
    assert_eq!(d.messages[1]["audience"], json!([1, 2]));
    for id in 1..=7 {
        assert_eq!(
            d.group_list(id).as_array().unwrap().len(),
            usize::from(id <= 2)
        );
        for msg in &d.messages {
            assert_eq!(d.visible_to(id, msg), id <= 2);
        }
    }
    assert!(!d.prompt(&d.members[5])[1]["content"]
        .as_str()
        .unwrap()
        .contains("组内简报"));
    assert_eq!(
        d.send_in_group(1, 1, "@all @乙 测试").unwrap_err(),
        "groupMention"
    );
    assert_eq!(d.send_in_group(3, 1, "测试").unwrap_err(), "group");
    assert_eq!(d.send_in_group(1, 0, "测试").unwrap_err(), "group");
    assert_eq!(d.last, 2);
    d.post(1, "例行汇报").unwrap();
    assert_eq!(d.messages[2]["reportTo"], 7);
    assert!(d.visible_to(7, &d.messages[2]));
}

#[test]
fn group_changes_keep_visibility_scoped_to_current_enrollment() {
    let mut d = room();
    d.send_in_group(2, 1, "旧消息").unwrap();
    let original =
        json!({"op":"groupMembers","groupId":1,"targets":[2,3],"expectedGroupMembers":[1,2]});
    d.manage_group(&original).unwrap();
    assert_eq!(d.check_group_members(1, &original).unwrap_err(), "changed");
    assert!(!d.visible_to(3, &d.messages[0]));
    assert!(d.visible_to(2, &d.messages[0]));
    d.send_in_group(3, 1, "第二条").unwrap();
    d.manage_group(&json!({"op":"groupMembers","groupId":1,"targets":[3]}))
        .unwrap();
    assert_eq!(d.group_list(2), json!([]));
    assert!(!d.visible_to(2, &d.messages[0]));
    d.manage_group(&json!({"op":"groupMembers","groupId":1,"targets":[2,3]}))
        .unwrap();
    assert!(!d.visible_to(2, &d.messages[0]));
    assert!(!d.visible_to(2, &d.messages[1]));
    assert!(d.visible_to(3, &d.messages[1]));
    d.send_in_group(3, 1, "第三条").unwrap();
    assert!(d.visible_to(2, &d.messages[2]));
    d.leave(2);
    let new_id = d.add("甲", "agent", None, "", "").unwrap();
    assert!(!d.visible_to(new_id, &d.messages[2]));
    assert_eq!(d.group_list(new_id), json!([]));
    assert_eq!(d.group_list(1)[0]["members"], json!([1, 3]));
    d.manage_group(&json!({"op":"archiveGroup","groupId":1}))
        .unwrap();
    assert!(d.visible_to(3, &d.messages[2]));
    assert_eq!(
        d.send_in_group(3, 1, "已归档").unwrap_err(),
        "groupArchived"
    );
    assert_eq!(d.group_list(3)[0]["archived"], true);
}

#[test]
fn invalid_groups_do_not_change_membership_or_ongoing_goal() {
    let mut d = room();
    let rev = d.revision;
    for targets in [
        json!([]),
        json!([1]),
        json!([2, 2]),
        json!([2, 6]),
        json!([99]),
    ] {
        assert_eq!(
            d.manage_group(&json!({"op":"groupMembers","groupId":1,"targets":targets}))
                .unwrap_err(),
            "groupMembers"
        );
    }
    assert_eq!(
        d.manage_group(&json!({"op":"createGroup","name":"小组","targets":[4]}))
            .unwrap_err(),
        "groupName"
    );
    assert_eq!(d.revision, rev);
    assert_eq!(d.group_list(1)[0]["members"], json!([1, 2]));
    d.members[1].goals = true;
    d.start_goal("Review", 5).unwrap();
    let ticket = d.assignment(2)["ticket"].clone();
    d.goal_reply(
        2,
        &json!({"ticket":ticket,"decision":"propose","text":"proposal"}),
    )
    .unwrap();
    let before = d.view(true, 0)["goal"].clone();
    d.send_in_group(1, 1, "独立问题").unwrap();
    assert_eq!(d.view(true, 0)["goal"], before);
}

#[test]
fn old_room_gains_persisted_groups_and_keeps_checkout_hint_host_only() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("test.sqlite3");
    std::fs::write(tmp.path().join(".git"), b"synthetic").unwrap();
    let mut hub = storage::Hub::at(&path).unwrap();
    let view = hub
        .manage(&json!({"op":"create","topic":"Test","name":"Host","project":tmp.path()}))
        .unwrap()
        .unwrap();
    let id = field(&view, "roomId").to_owned();
    assert_eq!(view["linkedCheckout"], true);
    drop(hub);
    let mut hub = storage::Hub::at(&path).unwrap();
    let open = json!({"op":"open","roomId":id});
    assert_eq!(hub.manage(&open).unwrap().unwrap()["groups"], json!([]));
    {
        let mut d = hub.room(&id).unwrap().data.lock().unwrap();
        d.add("A", "agent", None, "", "").unwrap();
        d.add("B", "agent", None, "", "").unwrap();
        d.manage_group(&json!({"op":"createGroup","name":"Design","targets":[2]}))
            .unwrap();
        d.send_in_group(1, 1, "early").unwrap();
        d.manage_group(&json!({"op":"groupMembers","groupId":1,"targets":[2,3]}))
            .unwrap();
        d.send_in_group(2, 1, "later").unwrap();
        d.save().unwrap();
    }
    drop(hub);
    let mut hub = storage::Hub::at(&path).unwrap();
    let restored = hub.manage(&open).unwrap().unwrap();
    assert_eq!(
        restored["groups"],
        json!([{"id":1,"name":"Design","members":[1,2,3],"archived":false}])
    );
    let d = hub.room(&id).unwrap().data.lock().unwrap();
    assert!(d.visible_to(2, &d.messages[0]));
    assert!(!d.visible_to(3, &d.messages[0]));
    assert!(d.visible_to(3, &d.messages[1]));
    assert!(d.view(false, 0).get("linkedCheckout").is_none());
}

#[test]
fn guest_history_and_downloads_recheck_identity_after_membership_changes() {
    let tmp = tempfile::tempdir().unwrap();
    let mut hub = storage::Hub::at(&tmp.path().join("rooms.db")).unwrap();
    let view = hub
        .manage(&json!({"op":"create","name":"Host","topic":"Test"}))
        .unwrap()
        .unwrap();
    let room = hub.room(field(&view, "roomId")).unwrap();
    let join = format!("/join/{}", room.data.lock().unwrap().invite);
    let guest = tests::call(
        room,
        &join,
        "",
        Some(json!({"kind":"human","name":"A"})),
        "",
    )
    .1;
    let agent = tests::call(
        room,
        &join,
        "",
        Some(json!({"kind":"agent","name":"B"})),
        "",
    )
    .1;
    let get =
        |member: &Value, opts: &str| tests::call(room, opts, field(member, "token"), None, "").1;
    let post = |member: &Value, req: Value| {
        tests::call(room, "/api", field(member, "token"), Some(req), "")
    };
    let file = json!({"action":"resource","messageId":1,"groups":true});
    let read = "/api?after=0&groups=1";
    let stale =
        json!({"action":"send","groupId":1,"text":"@all hello","expectedGroupMembers":[1,2,3]});
    {
        let mut d = room.data.lock().unwrap();
        d.manage_group(&json!({"op":"createGroup","name":"Private","targets":[2,3]}))
            .unwrap();
        d.share_resource(&json!({"groupId":1,"name":"group.txt","text":"initial","data":"YWJj"}))
            .unwrap();
    }
    assert_eq!(get(&guest, "/api?after=0")["messages"], json!([]));
    assert_eq!(get(&guest, read)["groups"][0]["name"], "Private");
    assert_eq!(post(&guest, stale.clone()).0, 200);
    assert_eq!(post(&guest, file.clone()).1["data"], "YWJj");
    assert_eq!(post(&agent, file.clone()).1["data"], "YWJj");
    {
        let mut d = room.data.lock().unwrap();
        d.manage_group(&json!({"op":"groupMembers","groupId":1,"targets":[3]}))
            .unwrap();
        d.set_access(3, "review").unwrap();
        d.rename(2, "Guest").unwrap();
        d.rename(3, "A").unwrap();
    }
    let denied = get(&guest, read);
    assert_eq!(denied["groups"], json!([]));
    assert_eq!(denied["messages"], json!([]));
    assert!(!denied.to_string().contains("group.txt"));
    assert_eq!(post(&guest, file.clone()).1["error"], "resourceMissing");
    assert_eq!(post(&agent, stale.clone()).1["error"], "changed");
    assert_eq!(
        post(&guest, json!({"action":"send","groupId":1,"text":"denied"})).1["error"],
        "group"
    );
    {
        let mut d = room.data.lock().unwrap();
        d.manage_group(&json!({"op":"groupMembers","groupId":1,"targets":[2]}))
            .unwrap();
        d.send_in_group(1, 1, "@Guest latest").unwrap();
    }
    // A human and a CR can read the entire main room, never another group's history.
    let resumed = get(&guest, read);
    assert_eq!(resumed["messages"].as_array().unwrap().len(), 1);
    assert_eq!(resumed["messages"][0]["text"], "@Guest latest");
    assert_eq!(post(&guest, file.clone()).1["error"], "resourceMissing");
    assert_eq!(get(&agent, read)["messages"], json!([]));
    assert_eq!(post(&agent, file).1["error"], "resourceMissing");
}
