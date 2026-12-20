//! Use only temporary databases and loopback clients. Neither crash path
//! calls leave, archive, Hub::drop or a normal application shutdown hook.
use super::{storage::Hub, tests::call, *};
use std::{
    path::Path,
    process::Command,
    time::{Duration, Instant},
};

fn create(hub: &mut Hub, topic: &str) -> String {
    let v = hub
        .manage(&json!({"op":"create","topic":topic,"name":"主持人"}))
        .unwrap()
        .unwrap();
    field(&v, "roomId").to_owned()
}

fn join(room: &Room, name: &str) -> String {
    let url = room
        .data
        .lock()
        .unwrap()
        .connection_url(room.port, true, name)
        .unwrap();
    assert_eq!(send(room, &url, json!({"action":"join"}))["myName"], name);
    url
}

fn post(room: &Room, url: &str, body: Value) -> (u16, Value) {
    call(
        room,
        &url[url.find("/agent/").unwrap()..],
        "",
        Some(body),
        "",
    )
}

fn send(room: &Room, url: &str, body: Value) -> Value {
    let (code, value) = post(room, url, body);
    assert_eq!(code, 200);
    value
}

fn assign(room: &Room, brief: &str) -> u64 {
    let mut d = room.data.lock().unwrap();
    d.publish_files(brief, &[json!(2)], &json!(["src/demo.rs"]))
        .unwrap();
    d.assignment(2)["id"].as_u64().unwrap()
}

fn crash_host(path: &Path) -> ! {
    let mut hub = Hub::at(path).unwrap();
    let debate = create(&mut hub, "协作目标");
    let r = hub.room(&debate).unwrap();
    let first = join(r, "甲");
    join(r, "乙");
    let ticket = {
        let mut d = r.data.lock().unwrap();
        d.start_goal("统一输出格式", 6).unwrap();
        d.save().unwrap();
        d.assignment(2)["ticket"].clone()
    };
    send(
        r,
        &first,
        json!({"action":"turn","ticket":ticket,"decision":"propose","text":"建议使用 JSON"}),
    );
    let chat = create(&mut hub, "任务与聊天");
    let room = hub.room(&chat).unwrap();
    let agent = join(room, "开发");
    {
        let mut d = room.data.lock().unwrap();
        d.set_reporter(2).unwrap();
        d.members[1].note = "负责数据导出".into();
        d.update_memory("格式为 UTF-8", 0).unwrap();
        d.interject(1, "@开发 第一步做什么？").unwrap();
        d.save().unwrap();
    }
    send(room, &agent, json!({"action":"send","text":"先解析输入"}));
    let done = assign(room, "解析输入");
    send(
        room,
        &agent,
        json!({"action":"task","id":done,"status":"done","text":"解析完成"}),
    );
    let active = assign(room, "生成输出");
    send(
        room,
        &agent,
        json!({"action":"task","id":active,"status":"working","text":"进度 50%"}),
    );
    // The client already has the HTTP acknowledgement. Exit without running
    // destructors or giving the maintenance loop time to save anything.
    std::process::exit(73)
}

#[test]
fn host_process_crash_recovers_acknowledged_posts_and_continues() {
    const MARKER: &str = "KDOCK_TEST_CRASH_HOST_DIR";
    if let Some(dir) = std::env::var_os(MARKER) {
        let db = Path::new(&dir).join("crash-test.sqlite3");
        assert!(!db.exists());
        crash_host(&db);
    }
    let tmp = tempfile::tempdir().unwrap();
    let child=Command::new(std::env::current_exe().unwrap())
      .args(["--exact","agent::talk::crash_tests::host_process_crash_recovers_acknowledged_posts_and_continues","--nocapture"])
      .env(MARKER,tmp.path()).output().unwrap();
    assert_eq!(
        child.status.code(),
        Some(73),
        "{}",
        String::from_utf8_lossy(&child.stderr)
    );
    let db = tmp.path().join("crash-test.sqlite3");
    let wal = tmp.path().join("crash-test.sqlite3-wal");
    assert!(wal.metadata().unwrap().len() > 0);
    let mut hub = Hub::at(&db).unwrap();
    let list = hub.manage(&json!({"op":"list"})).unwrap().unwrap();
    let rooms = list["rooms"].as_array().unwrap();
    assert_eq!(rooms.len(), 2);
    let chat = field(&list, "selected");
    let debate = rooms.iter().find(|r| r["topic"] == "协作目标").unwrap()["roomId"].clone();
    let view = hub
        .manage(&json!({"op":"open","roomId":chat}))
        .unwrap()
        .unwrap();
    assert_eq!(view["topic"], "任务与聊天");
    assert_eq!(view["reporter"], 2);
    assert_eq!(view["messages"].as_array().unwrap().len(), 6);
    assert_eq!(view["messages"][5]["text"], "进度 50%");
    assert_eq!(view["members"][1]["canResume"], true);
    assert_eq!(view["members"][1]["online"], false);
    assert_eq!(view["jobs"][0]["status"], "done");
    assert_eq!(view["jobs"][1]["status"], "interrupted");
    assert_eq!(view["leases"], json!([]));
    let room = hub.room(chat).unwrap();
    let url = room
        .data
        .lock()
        .unwrap()
        .resume_url(room.port, true, 2)
        .unwrap();
    let restored = send(room, &url, json!({"action":"join"}));
    assert_eq!(restored["me"], 2);
    assert_eq!(restored["resume"]["ownNote"], "负责数据导出");
    assert_eq!(restored["resume"]["projectMemory"], "格式为 UTF-8");
    assert_eq!(restored["messages"][5]["text"], "进度 50%");
    assert!(restored["assignment"].is_null());
    let stale = post(
        room,
        &url,
        json!({"action":"task","id":view["jobs"][1]["id"],"status":"done","text":"迟到的结果"}),
    );
    assert_eq!(stale.0, 400);
    {
        let mut d = room.data.lock().unwrap();
        d.interject(1, "@开发 从上次的进度继续").unwrap();
        d.save().unwrap();
    }
    let next = send(
        room,
        &url,
        json!({"action":"read","after":restored["last"]}),
    );
    assert_eq!(next["messages"][0]["mentionedMe"], true);
    assert_eq!(next["messages"].as_array().unwrap().len(), 1);
    send(
        room,
        &url,
        json!({"action":"send","text":"收到，等待重新派发"}),
    );
    let fresh = assign(room, "生成输出");
    assert_ne!(json!(fresh), view["jobs"][1]["id"]);
    send(
        room,
        &url,
        json!({"action":"task","id":fresh,"status":"done","text":"输出完成"}),
    );
    assert_eq!(room.data.lock().unwrap().last, 10);
    let goal = hub
        .manage(&json!({"op":"open","roomId":debate}))
        .unwrap()
        .unwrap();
    assert_eq!(goal["goal"]["status"], "interrupted");
    assert_eq!(goal["goal"]["proposal"], "建议使用 JSON");
    assert!(goal["speaker"].is_null());
    drop(hub);
    let mut hub = Hub::at(&db).unwrap();
    let verified = hub
        .manage(&json!({"op":"open","roomId":chat}))
        .unwrap()
        .unwrap();
    assert_eq!(verified["jobs"][2]["status"], "done");
    assert_eq!(verified["messages"][9]["text"], "输出完成");
    eprintln!("host recovery: two rooms, 6/6 acknowledged messages, interrupted task and goal, reconnect, one new delivery, 10/10 messages after second reopen");
}

// This optional integration waits for the real 90-second offline deadline.
#[test]
#[ignore = "requires Node 18+ and a 90-second network timeout"]
fn external_process_crash_before_and_after_offline_timeout() {
    let tmp = tempfile::tempdir().unwrap();
    let mut hub = Hub::at(&tmp.path().join("client-test.sqlite3")).unwrap();
    let id = create(&mut hub, "网络中断");
    let room = hub.room(&id).unwrap();
    let url = join(room, "开发");
    let run = |finish: bool| {
        use std::{
            io::{BufRead, BufReader},
            process::Stdio,
        };
        let js = r#"
        (async()=>{
          const send=async body=>{
            const res=await fetch(process.env.TALK_TEST_URL,{method:"POST",
              headers:{"Content-Type":"application/json; charset=utf-8"},
              body:JSON.stringify(body),signal:AbortSignal.timeout(5000)});
            if(!res.ok)process.exit(2);
            return res.json();
          };
          const v=await send({action:"join"});
          const finish=process.env.TALK_TEST_FINISH==="yes";
          if(v.me!==2 || !v.assignment || v.assignment.status!==(finish?"working":"queued"))process.exit(3);
          if(finish && v.messages.at(-1)?.text!=="完成一半")process.exit(4);
          await send({action:"task",id:v.assignment.id,status:finish?"done":"working",text:finish?"完成交付":"完成一半"});
          if(!finish){
            // Let the test kill only this disposable client after the server ACK.
            console.log("ready");
            setTimeout(()=>process.exit(6),15000);
          }
        })().catch(()=>{process.exitCode=5})
        "#;
        let mut child = Command::new("node")
            .args(["-e", js])
            .env("TALK_TEST_URL", &url)
            .env("TALK_TEST_FINISH", if finish { "yes" } else { "no" })
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        if finish {
            assert!(child.wait().unwrap().success());
        } else {
            let mut ack = String::new();
            BufReader::new(child.stdout.take().unwrap())
                .read_line(&mut ack)
                .unwrap();
            if ack.trim() != "ready" {
                panic!(
                    "test agent failed before acknowledging progress: {:?}",
                    child.wait()
                );
            }
            child.kill().unwrap();
            assert!(!child.wait().unwrap().success());
        }
    };
    assign(room, "短时断开");
    run(false);
    run(true);
    assert_eq!(
        room.data.lock().unwrap().view(true, 0)["jobs"][0]["status"],
        "done"
    );
    eprintln!("client recovery: new process with original URL received working assignment and finished it");
    assign(room, "长时断开");
    run(false);
    let start = Instant::now();
    loop {
        {
            let d = room.data.lock().unwrap();
            if !d.members[1].online {
                assert_eq!(d.view(true, 0)["jobs"][1]["status"], "offline");
                assert!(d.leases.view().as_array().unwrap().is_empty());
                break;
            }
        }
        assert!(
            start.elapsed() < Duration::from_secs(105),
            "background offline sweep did not run"
        );
        std::thread::sleep(Duration::from_millis(250));
    }
    let resume = room
        .data
        .lock()
        .unwrap()
        .resume_url(room.port, true, 2)
        .unwrap();
    assert_eq!(post(room, &url, json!({"action":"join"})).0, 403);
    let agent = send(room, &resume, json!({"action":"join"}));
    assert_eq!(agent["me"], 2);
    assert_eq!(
        agent["messages"].as_array().unwrap().last().unwrap()["text"],
        "完成一半"
    );
    assert!(agent["assignment"].is_null());
    let new_id = assign(room, "长时断开");
    send(
        room,
        &resume,
        json!({"action":"task","id":new_id,"status":"done","text":"重新派发后完成"}),
    );
    assert!(!room.data.lock().unwrap().busy_tasks());
    eprintln!("client recovery after {:?}: offline, locks released, previous link invalidated, same identity and progress recovered, reassignment delivered",start.elapsed());
}
