use super::*;

fn setup() -> (Data, Value) {
    let mut d = Data::new("Scope test", "Host").unwrap();
    for name in ["QA", "Dev", "Peer"] {
        d.add(name, "agent", None, "", "").unwrap();
        let member = d.members.last_mut().unwrap();
        member.tasks = true;
        member.goals = name != "QA";
    }
    let request = json!({"access":"review","targets":[
        {"id":2,"name":"QA","access":"focused"},
        {"id":3,"name":"Dev","access":"focused"}
    ]});
    (d, request)
}

#[test]
fn applies_only_confirmed_members_in_one_revision() {
    let (mut d, mut request) = setup();
    d.post(1, "unrelated activity").unwrap();
    let revision = d.revision;
    d.set_access_batch(&request).unwrap();
    assert_eq!(d.revision, revision + 1);
    assert_eq!(d.policy_revision, d.revision);
    assert_eq!(d.members[1].access, "review");
    assert_eq!(d.members[2].access, "review");
    assert_eq!(d.members[3].access, "focused");
    assert!(d.file_action(2, "lock", &json!(["tmp.txt"])).is_err());
    request["access"] = json!("open");
    assert_eq!(d.set_access_batch(&request).unwrap_err(), "changed");
    assert_eq!(d.members[1].access, "review");
}

#[test]
fn invalid_or_busy_second_target_never_changes_first() {
    for reason in [
        "reporter",
        "task",
        "goal",
        "lease",
        "renamed",
        "left",
        "duplicate",
        "missing",
    ] {
        let (mut d, mut request) = setup();
        match reason {
            "reporter" => d.reporter = Some(3),
            "task" => {
                d.publish("test", &[json!(3)]).unwrap();
            }
            "goal" => {
                d.start_goal("test", 4).unwrap();
            }
            "lease" => {
                d.file_action(3, "lock", &json!(["tmp.txt"])).unwrap();
            }
            "renamed" => d.rename(3, "Other").unwrap(),
            "left" => d.leave(3),
            "duplicate" => request["targets"][1] = request["targets"][0].clone(),
            _ => request["targets"][1]["access"] = Value::Null,
        }
        let revision = d.revision;
        assert!(d.set_access_batch(&request).is_err(), "{reason}");
        assert_eq!(d.revision, revision);
        assert_eq!(d.members[1].access, "focused");
    }
}
