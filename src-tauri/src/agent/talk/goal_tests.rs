use super::*;

fn team() -> Data {
    let mut d = Data::new("Launch", "Host").unwrap();
    d.add("Design", "model", None, "local", "Designer").unwrap();
    d.add("Testing", "model", None, "local", "Tester").unwrap();
    d.add("Support", "model", None, "local", "Support").unwrap();
    d
}

#[test]
fn peer_handoff_replacement_and_unanimous_approval() {
    let mut d = team();
    assert!(d.start_goal("plan", 2).is_err());
    assert!(d.start_goal("plan", 61).is_err());
    let stop = d.start_goal("Pick a launch date", 8).unwrap();
    assert!(d.start_goal("other", 3).is_err());
    let room = http::start(d).unwrap();
    let mut order = vec![];
    room.collaborate(&stop, |m, prompt| {
        order.push(m.id);
        let context = prompt[1]["content"].as_str().unwrap();
        assert!(context.contains("Pick a launch date"));
        let reply = match order.len() {
            1 => json!({"text":"Monday","decision":"propose","next":4}),
            2 => {
                assert!(context.contains("Monday"));
                json!({"text":"Monday is a holiday. Tuesday.","decision":"propose","next":3})
            }
            3 => json!({"text":"Tests finish Tuesday","decision":"agree","next":4}),
            4 => json!({"text":"Tuesday works","decision":"agree"}),
            _ => panic!("did not stop"),
        };
        Ok(reply.to_string())
    });
    assert_eq!(order, vec![2, 4, 3, 2]);
    let d = room.data.lock().unwrap();
    let v = d.view(false, 0);
    assert_eq!(v["goal"]["proposal"], "Monday is a holiday. Tuesday.");
    assert_eq!(v["goal"]["status"], "consensus");
    assert_eq!(v["goal"]["approvals"], json!([4, 3, 2]));
    assert_eq!(v["messages"][0]["next"], 4);
    assert!(d.speaker.is_none());
}

#[test]
fn limit_cancellation_and_provider_failure() {
    let mut d = team();
    let stop = d.start_goal("plan", 3).unwrap();
    let room = http::start(d).unwrap();
    room.collaborate(&stop, |_, _| Ok("ordinary answer".to_owned()));
    let mut d = room.data.lock().unwrap();
    assert_eq!(d.messages.len(), 3);
    assert_eq!(d.view(true, 0)["goal"]["status"], "limit");
    let stop = d.start_goal("more", 4).unwrap();
    drop(d);
    room.collaborate(&stop, |_, _| {
        room.data.lock().unwrap().end_goal("stopped");
        Ok("late reply".into())
    });
    let mut d = room.data.lock().unwrap();
    assert_eq!(d.messages.len(), 3);
    assert_eq!(d.view(true, 0)["goal"]["status"], "stopped");
    let stop = d.start_goal("retry", 4).unwrap();
    drop(d);
    room.collaborate(&stop, |_, _| Err("private diagnostics".into()));
    let v = room.data.lock().unwrap().view(true, 0);
    assert_eq!(v["goal"]["status"], "error");
    assert!(!v.to_string().contains("private diagnostics"));
}

#[test]
fn unrelated_posts_leave_the_ticket_and_votes_intact() {
    let mut d = team();
    let bystander = d.add("Bystander", "agent", None, "", "").unwrap();
    d.start_goal("Review", 6).unwrap();
    let ticket = d.assignment(2)["ticket"].clone();
    d.goal_reply(
        2,
        &json!({"decision":"propose","ticket":ticket,"text":"Proposed plan"}),
    )
    .unwrap();
    let next = d.assignment(3);
    for who in [1, bystander] {
        d.send_chat(who, delivery::Channel::Api, &json!({"text":"unrelated"}))
            .unwrap();
        assert_eq!(d.assignment(3), next);
    }
    assert!(d.interject(bystander, "untrusted").is_err());
    d.interject(1, "Updated constraint").unwrap();
    assert!(d.assignment(3)["proposal"].is_null());
    assert_ne!(d.assignment(3)["ticket"], next["ticket"]);
    assert!(d
        .goal_heartbeat(3, next["ticket"].as_u64().unwrap())
        .is_err());
    assert!(d.visible_to(3, d.messages.back().unwrap()));
}

#[test]
fn human_intervention_invalidates_pending_approval() {
    let mut d = team();
    let stop = d.start_goal("plan", 3).unwrap();
    let room = http::start(d).unwrap();
    room.collaborate(&stop, |m, _| {
        if m.id == 3 {
            room.data
                .lock()
                .unwrap()
                .interject(1, "New constraint")
                .unwrap();
        }
        Ok(json!({"text":"yes","decision":if m.id==2{"propose"}else{"agree"}}).to_string())
    });
    let v = room.data.lock().unwrap().view(true, 0);
    assert_eq!(v["goal"]["status"], "limit");
    assert_eq!(v["goal"]["approvals"], json!([]));
    assert!(v["goal"]["proposal"].is_null());
}

#[test]
fn external_agents_opt_in_and_cannot_impersonate_or_replay() {
    let d = Data::new("Goal", "Host").unwrap();
    let join = format!("/join/{}", d.invite);
    let room = http::start(d).unwrap();
    let add = |name: &str, goals: bool| {
        let v = tests::call(
            &room,
            &join,
            "",
            Some(json!({"kind":"agent","name":name,"goals":goals})),
            "",
        )
        .1;
        v["token"].as_str().unwrap().to_owned()
    };
    let a = add("A", true);
    let observer = add("Observer", false);
    assert!(room.data.lock().unwrap().start_goal("plan", 5).is_err());
    let b = add("B", true);
    room.data.lock().unwrap().start_goal("plan", 5).unwrap();
    let read = || tests::call(&room, "/api", &a, None, "").1;
    let turn = |token: &str, ticket: &Value, decision: &str| {
        tests::call(
            &room,
            "/api",
            token,
            Some(json!({"action":"turn","text":"solution","decision":decision,"ticket":ticket})),
            "",
        )
        .0
    };
    let ticket = &read()["goal"]["ticket"];
    assert_eq!(turn(&observer, ticket, "propose"), 400);
    assert_eq!(turn(&b, ticket, "propose"), 400);
    assert_eq!(turn(&a, ticket, "propose"), 200);
    assert_eq!(turn(&a, ticket, "propose"), 400);
    assert_eq!(turn(&b, ticket, "agree"), 400);
    assert_eq!(turn(&b, &read()["goal"]["ticket"], "agree"), 200);
    assert_eq!(read()["goal"]["status"], "consensus");
    room.data.lock().unwrap().start_goal("plan", 5).unwrap();
    assert_eq!(turn(&a, ticket, "propose"), 400);
    assert_eq!(
        tests::call(&room, "/api", &b, Some(json!({"action":"leave"})), "").0,
        200
    );
    assert_eq!(read()["goal"]["status"], "left");
}

#[test]
fn mixed_team_routes_to_external_reviewer_and_back() {
    let mut d = Data::new("Launch", "Host").unwrap();
    d.add("Planner", "model", None, "local", "Design").unwrap();
    let join = format!("/join/{}", d.invite);
    let room = http::start(d).unwrap();
    let guest = tests::call(
        &room,
        &join,
        "",
        Some(json!({"name":"Reviewer","kind":"agent","goals":true})),
        "",
    )
    .1;
    let token = guest["token"].as_str().unwrap();
    let stop = room
        .data
        .lock()
        .unwrap()
        .start_goal("Choose date", 4)
        .unwrap();
    let worker = room.clone();
    let thread = std::thread::spawn(move || {
        let mut calls = 0;
        worker.collaborate(&stop, |agent, prompt| {
            assert_eq!(agent.id, 2);
            calls += 1;
            if calls == 1 {
                return Ok(json!({"text":"Monday","decision":"propose","next":3}).to_string());
            }
            assert!(prompt[1]["content"].as_str().unwrap().contains("Tuesday"));
            Ok(json!({"text":"Tuesday works","decision":"agree"}).to_string())
        });
        calls
    });
    let mut pending = Value::Null;
    for _ in 0..20 {
        pending = tests::call(&room, "/api", token, None, "").1;
        if pending["speaker"] == guest["id"] {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert_eq!(pending["goal"]["proposal"], "Monday");
    let response = json!({"action":"turn","ticket":pending["goal"]["ticket"],"text":"Tuesday","decision":"propose","next":2});
    assert_eq!(tests::call(&room, "/api", token, Some(response), "").0, 200);
    assert_eq!(thread.join().unwrap(), 2);
    let final_view = tests::call(&room, "/api", token, None, "").1;
    assert_eq!(final_view["goal"]["status"], "consensus");
    assert_eq!(final_view["goal"]["proposal"], "Tuesday");
    assert_eq!(final_view["goal"]["turn"], 3);
}
