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
