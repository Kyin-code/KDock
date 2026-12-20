use super::*;
use std::io::Write;

#[test]
fn task_authorization_queue_and_failure_isolation() {
    let mut d = Data::new("Demo", "Host").unwrap();
    let a = d.add("A", "agent", None, "", "").unwrap();
    let b = d.add("B", "model", None, "model", "review").unwrap();
    assert!(d.publish("first", &[json!(a)]).is_err());
    d.members[1].tasks = true;
    assert_eq!(d.publish("first", &[json!(a), json!(b)]).unwrap(), vec![b]);
    assert!(d.publish("bad", &[json!(a), json!(a)]).is_err());
    assert!(d
        .publish("second", &[json!(a), json!(b)])
        .unwrap()
        .is_empty());
    let id = d.assignment(a)["id"].as_u64().unwrap();
    assert!(d.task_update(b, id, "done", "forged").is_err());
    assert!(d.task_update(a, id, "working", "started").is_ok());
    assert!(d.task_update(a, id, "done", "delivered").is_ok());
    assert!(d.task_update(a, id, "done", "duplicate").is_err());
    assert_eq!(d.assignment(a)["brief"], "second");
    d.leave(a);
    assert_eq!(d.view(true, 0)["jobs"][2]["status"], "offline");
    let room = http::start(d).unwrap();
    let mut calls = 0;
    room.run_jobs(b, |_, prompt, _| {
        calls += 1;
        if calls == 1 {
            return Err("private error".into());
        }
        assert!(prompt[1]["content"].as_str().unwrap().ends_with("second"));
        Ok("result".into())
    });
    let d = room.data.lock().unwrap();
    assert_eq!(calls, 2);
    let v = d.view(true, 0);
    assert_eq!(v["jobs"][1]["status"], "error");
    assert_eq!(v["jobs"][3]["status"], "done");
    assert!(!v.to_string().contains("private error"));
    assert!(!d.busy_tasks());
    assert!(d.view(false, 0).get("jobs").is_none());
}

#[test]
fn cancellation_and_late_results() {
    let mut d = Data::new("Demo", "Host").unwrap();
    let a = d.add("Worker", "model", None, "demo", "").unwrap();
    d.publish("one", &[json!(a)]).unwrap();
    let first = d.assignment(a)["id"].as_u64().unwrap();
    d.publish("two", &[json!(a)]).unwrap();
    let room = http::start(d).unwrap();
    let mut count = 0;
    room.run_jobs(a, |_, _, stop| {
        count += 1;
        if count == 1 {
            room.data
                .lock()
                .unwrap()
                .cancel_jobs(None, Some(first), "cancelled");
            assert!(stop.load(Ordering::Acquire));
            return Ok("late result".into());
        }
        Ok("next".into())
    });
    let v = room.data.lock().unwrap().view(true, 0);
    assert_eq!(count, 2);
    assert!(!v.to_string().contains("late result"));
    assert_eq!(v["jobs"][1]["status"], "done");
}

#[test]
fn remaining_reviewers_continue_after_disconnect() {
    let mut d = Data::new("Demo", "Host").unwrap();
    for n in ["one", "two", "three"] {
        d.add(n, "model", None, "demo", "").unwrap();
    }
    let stop = d.start_goal("draft", 6).unwrap();
    d.leave(2);
    assert!(!stop.load(Ordering::Acquire));
    assert_eq!(d.speaker, Some(3));
    assert_eq!(d.view(true, 0)["goal"]["team"], json!([3, 4]));
}

#[test]
#[ignore = "requires Node.js 18+"]
fn resident_workers_keep_polling_across_jobs_and_goals() {
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};
    let room = http::start(Data::new("Room", "Host").unwrap()).unwrap();
    let url = format!(
        "http://127.0.0.1:{}/join/{}",
        room.port,
        room.data.lock().unwrap().invite
    );
    let wait_for = |condition: fn(&Data) -> bool| {
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(24) {
            if condition(&room.data.lock().unwrap()) {
                return;
            }
            std::thread::sleep(Duration::from_millis(120));
        }
        room.close();
        panic!("Timed out waiting for worker");
    };
    let mut children = vec![];
    let script = r#"
      const line=require('fs').readFileSync(0,'utf8').trim().split('\n').at(-1);
      if(line.includes('/join/')||line.includes('Bearer '))process.exit(3);
      const {assignment:a,policy}=JSON.parse(line);
      if(!policy?.worktree?.includes("Git worktree"))process.exit(8);
      if(a.brief==='auth error'){console.error("401 Unauthorized PRIVATE_DIAGNOSTIC");process.exit(7);}
      if(a.brief==='empty')process.exit(0);
      if(a.brief==='hold until revoked'){Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);}
      if(a.brief==='long'){console.log("x".repeat(4001));process.exit(0);}
      if(a.type==='goal')console.log(JSON.stringify({decision:a.turn===1?'discuss':a.turn===2?'propose':'agree',text:'review '+a.turn}));
      else console.log('delivered '+a.brief);
    "#;
    for name in ["A", "B"] {
        let mut c = Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/src/agent/talk/talk-worker.mjs"
            ))
            .args([name, "--", "node", "-e", script])
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        writeln!(c.stdin.take().unwrap(), "{url}").unwrap();
        children.push(c);
    }
    wait_for(|d| d.members.len() == 3);
    let targets = [json!(2), json!(3)];
    for task in ["first", "second"] {
        room.data.lock().unwrap().publish(task, &targets).unwrap();
    }
    wait_for(|d| !d.busy_tasks());
    {
        let mut d = room.data.lock().unwrap();
        let v = d.view(true, 0);
        assert_eq!(v["jobs"].as_array().unwrap().len(), 4);
        assert!(v["jobs"]
            .as_array()
            .unwrap()
            .iter()
            .all(|j| j["status"] == "done"));
        d.start_goal("agree on plan", 6).unwrap();
    }
    wait_for(|d| d.speaker.is_none());
    {
        let mut d = room.data.lock().unwrap();
        assert_eq!(d.view(true, 0)["goal"]["status"], "consensus");
        assert_eq!(d.members.len(), 3);
        d.publish("auth error", &targets[..1]).unwrap();
        d.publish("empty", &targets[1..]).unwrap();
        d.publish("long", &targets[1..]).unwrap();
        d.publish("after consensus", &targets).unwrap();
    }
    wait_for(|d| !d.busy_tasks());
    assert_eq!(
        room.data
            .lock()
            .unwrap()
            .messages
            .iter()
            .filter(|m| m["text"] == "delivered after consensus")
            .count(),
        2
    );
    let transcript = room.data.lock().unwrap().view(true, 0).to_string();
    for hint in ["exit code 7", "authentication", "Empty CLI stdout", "4001"] {
        assert!(transcript.contains(hint), "missing {hint}");
    }
    assert!(!transcript.contains("PRIVATE_DIAGNOSTIC"));
    // Revoke one busy worker and one idle worker while the room remains up.
    room.data
        .lock()
        .unwrap()
        .publish("hold until revoked", &targets[..1])
        .unwrap();
    wait_for(|d| d.assignment(2)["status"] == "working");
    {
        let mut d = room.data.lock().unwrap();
        d.remove_by_host(2).unwrap();
        d.remove_by_host(3).unwrap();
        assert!(!d.busy_tasks());
    }
    for mut c in children {
        let start = Instant::now();
        while c.try_wait().unwrap().is_none() {
            if start.elapsed() > Duration::from_secs(10) {
                let _ = c.kill();
                panic!("Worker did not stop");
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(c.wait().unwrap().success());
    }
    assert!(room
        .data
        .lock()
        .unwrap()
        .removal_status()
        .as_array()
        .unwrap()
        .iter()
        .all(|r| r["status"] == "notified"));
    room.close();
}
