//! Agent 定时任务：倒计时 / 指定本地时间，支持重复。
//! 任务写 agent/schedules.json，进程内一个轻量 ticker 每秒检查一次。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use chrono::{Local, NaiveDate, NaiveDateTime, NaiveTime, TimeZone};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::os::windows::process::CommandExt;
use tauri::{AppHandle, Emitter, Manager};

use super::store;

static SEQ: AtomicU64 = AtomicU64::new(1);
/// 前端命令和后台 ticker 都会改同一个文件：所有"读-改-写"串起来，避免互相覆盖。
static IO_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScheduleTask {
    pub id: String,
    pub session_id: String,
    pub prompt: String,
    /// countdown / at / resume (one-shot, run in the owning session)
    pub kind: String,
    pub next_at_ms: i64,
    #[serde(default)]
    pub repeat_ms: i64,
    #[serde(default)]
    pub daily: bool,
    #[serde(default)]
    pub created_ms: i64,
    /// Windows Task Scheduler 里的配套任务名。空 = 只依赖应用内 ticker。
    #[serde(default)]
    pub external_task: String,
}

fn now_ms() -> i64 {
    Local::now().timestamp_millis()
}

fn tasks_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(store::agent_dir(app)?.join("schedules.json"))
}

fn load_at(path: &std::path::Path) -> Result<Vec<ScheduleTask>, String> {
    let Some(bytes) = crate::atomic_file::read(path)? else { return Ok(Vec::new()); };
    serde_json::from_slice(&bytes).map_err(|e| {
        let backup = path.with_extension("json.corrupt.bak");
        let status = match crate::atomic_file::read(&backup) {
            Ok(Some(old)) if old == bytes => Ok(()),
            Ok(_) => crate::atomic_file::write(&backup, &bytes),
            Err(err) => Err(err),
        };
        let detail = match status {
            Ok(()) => format!("已备份到 {}", backup.display()),
            Err(err) => format!("备份失败：{err}"),
        };
        format!("{} 格式错误（行 {}，列 {}），已保留原文件，{detail}，请先修复",
            path.display(), e.line(), e.column())
    })
}

fn load(app: &AppHandle) -> Result<Vec<ScheduleTask>, String> {
    load_at(&tasks_path(app)?)
}

fn save(app: &AppHandle, tasks: &[ScheduleTask]) -> Result<(), String> {
    crate::atomic_file::write_json(&tasks_path(app)?, tasks)
}

// /ST cannot express seconds. Never register a time that has already passed.
fn external_minute(ts: i64) -> i64 {
    ts.saturating_add((60_000 - ts.rem_euclid(60_000)) % 60_000)
}

fn external_task_name(id: &str) -> String {
    format!("KDock\\AgentSchedule-{id}")
}

fn repeat_minutes(step: i64) -> Result<i64, String> {
    if step < 60_000 {
        return Err(
            "Windows 外部调度最小重复间隔是 1 分钟；当前任务仍可在 KDock 打开时执行".into(),
        );
    }
    // Rounding a 90s interval to /MO 2 would miss every fourth occurrence.
    Ok(if step % 60_000 == 0 { step / 60_000 } else { 1 })
}

fn skip_minute_poll(task: &ScheduleTask, now: i64) -> bool {
    !task.daily && task.repeat_ms >= 60_000 && task.repeat_ms % 60_000 != 0
        && task.next_at_ms > now
}

fn register_external(task: &ScheduleTask) -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| format!("读取当前程序路径失败：{e}"))?;
    let task_name = external_task_name(&task.id);
    let Some(dt) = Local.timestamp_millis_opt(external_minute(task.next_at_ms)).single() else {
        return Err("定时任务时间无效".into());
    };
    let mut cmd = std::process::Command::new("schtasks.exe");
    cmd.arg("/Create")
        .arg("/TN")
        .arg(&task_name)
        .arg("/TR")
        .arg(format!(
            "\"{}\" --automation-run {}",
            exe.display(),
            task.id
        ))
        .arg("/ST")
        .arg(dt.format("%H:%M").to_string())
        .arg("/F")
        .arg("/IT")
        .creation_flags(0x0800_0000);
    if task.daily {
        cmd.arg("/SC").arg("DAILY");
    } else if task.repeat_ms > 0 {
        cmd.arg("/SC")
            .arg("MINUTE")
            .arg("/MO")
            .arg(repeat_minutes(task.repeat_ms)?.to_string());
    } else {
        cmd.arg("/SC")
            .arg("ONCE")
            .arg("/SD")
            .arg(dt.format("%m/%d/%Y").to_string());
    }
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());
    let out = crate::process_guard::spawn(&mut cmd)
        .map_err(|e| format!("启动 schtasks 失败：{e}"))?
        .wait_with_output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        let err = crate::shell::decode(&out.stderr);
        return Err(format!(
            "注册 Windows 计划任务失败（{}）：{}",
            out.status.code().unwrap_or(-1),
            err.trim()
        ));
    }
    Ok(task_name)
}

fn delete_external(name: &str) {
    if name.trim().is_empty() {
        return;
    }
    let mut cmd = std::process::Command::new("schtasks.exe");
    cmd.args(["/Delete", "/TN", name, "/F"])
        .creation_flags(0x0800_0000)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let _ = crate::process_guard::spawn(&mut cmd).and_then(|mut c| c.wait());
}

/// 10s / 5m / 2h / 1d
#[cfg(test)]
pub fn parse_delay(s: &str) -> Option<i64> {
    let s = s.trim().to_ascii_lowercase();
    let (num, unit) = s.split_at(s.find(|c: char| !c.is_ascii_digit() && c != '.')?);
    let n: f64 = num.parse().ok()?;
    if !n.is_finite() || n <= 0.0 {
        return None;
    }
    let ms = match unit {
        "s" => n * 1000.0,
        "m" => n * 60_000.0,
        "h" => n * 3_600_000.0,
        "d" => n * 86_400_000.0,
        _ => return None,
    };
    Some(ms as i64)
}

fn parse_clock(s: &str) -> Option<NaiveTime> {
    let (h, m) = s.trim().split_once(':')?;
    let h: u32 = h.parse().ok()?;
    let m: u32 = m.parse().ok()?;
    if h > 23 || m > 59 {
        return None;
    }
    NaiveTime::from_hms_opt(h, m, 0)
}

fn local_at(date: NaiveDate, time: NaiveTime) -> Result<i64, String> {
    Local
        .from_local_datetime(&NaiveDateTime::new(date, time))
        .single()
        .map(|dt| dt.timestamp_millis())
        .ok_or_else(|| "这个本地时间不存在（时区切换）".into())
}

fn next_daily(ts: i64) -> i64 {
    let Some(prev) = Local.timestamp_millis_opt(ts).single() else {
        return ts + 86_400_000;
    };
    let Some(date) = prev.date_naive().succ_opt() else {
        return ts + 86_400_000;
    };
    local_at(date, prev.time()).unwrap_or(ts + 86_400_000)
}

fn parse_at(s: &str) -> Result<i64, String> {
    let s = s.trim();
    let now = Local::now();
    // YYYY-MM-DD HH:MM 或 YYYY-MM-DDTHH:MM（小时可以只写一位）
    let full = s.replace('T', " ");
    if let Some((date, time)) = full.split_once(' ') {
        if let (Ok(date), Some(time)) = (
            NaiveDate::parse_from_str(date, "%Y-%m-%d"),
            parse_clock(time),
        ) {
            let next = local_at(date, time)?;
            if next <= now.timestamp_millis() {
                return Err("指定时间已经过去".into());
            }
            return Ok(next);
        }
    }
    // 只有 HH:MM：今天还没到就用今天，否则明天
    if let Some(t) = parse_clock(s) {
        let today = now.date_naive();
        let mut next = local_at(today, t)?;
        if next <= now.timestamp_millis() {
            next = local_at(today.succ_opt().ok_or("日期超出范围")?, t)?;
        }
        return Ok(next);
    }
    Err("时间格式要写 HH:MM 或 YYYY-MM-DD HH:MM".into())
}

#[tauri::command]
pub fn agent_schedule_add(
    app: AppHandle,
    session_id: String,
    prompt: String,
    kind: String,
    delay_ms: Option<i64>,
    at: Option<String>,
    repeat_ms: Option<i64>,
    daily: Option<bool>,
) -> Result<Value, String> {
    if prompt.trim().is_empty() {
        return Err("任务内容不能为空".into());
    }
    if store::session_meta_of(&app, &session_id).is_none() {
        return Err("找不到这个会话".into());
    }
    let now = now_ms();
    let (next, daily_flag) = match kind.as_str() {
        "resume" => {
            let delay = delay_ms.unwrap_or(0);
            validate_resume(delay, &prompt, repeat_ms, daily)?;
            (now + delay, false)
        }
        "countdown" => {
            let d = delay_ms.unwrap_or(0);
            if d < 0 {
                return Err("倒计时不能是负数".into());
            }
            (now.checked_add(d.max(200)).ok_or("倒计时过长")?, false)
        }
        "at" => (parse_at(&at.unwrap_or_default())?, daily.unwrap_or(false)),
        _ => return Err("kind 只能是 countdown、at 或 resume".into()),
    };
    let mut task = ScheduleTask {
        id: format!("sch{now}-{}", SEQ.fetch_add(1, Ordering::Relaxed)),
        session_id,
        prompt,
        kind,
        next_at_ms: next,
        repeat_ms: repeat_ms.unwrap_or(0).max(0),
        daily: daily_flag,
        created_ms: now,
        external_task: String::new(),
    };
    let _guard = IO_LOCK.lock().map_err(|_| "定时任务锁失效".to_string())?;
    let mut tasks = load(&app)?;
    if task.kind == "resume"
        && tasks
            .iter()
            .any(|t| t.kind == "resume" && t.session_id == task.session_id)
    {
        return Err("会话已有倒计时，请先取消 / Timer already active".into());
    }
    let external = if task.kind == "resume" {
        Value::Null
    } else {
        match register_external(&task) {
            Ok(name) => {
                task.external_task = name;
                json!({ "ok": true })
            }
            Err(error) => json!({ "ok": false, "error": error }),
        }
    };
    tasks.push(task.clone());
    tasks.sort_by_key(|t| t.next_at_ms);
    if let Err(e) = save(&app, &tasks) {
        delete_external(&task.external_task);
        return Err(e);
    }
    Ok(json!({ "ok": true, "task": task, "external": external }))
}

#[tauri::command]
pub fn agent_schedule_list(app: AppHandle) -> Result<Vec<Value>, String> {
    let _guard = IO_LOCK.lock().map_err(|_| "定时任务锁失效".to_string())?;
    let now = now_ms();
    let mut tasks = load(&app)?;
    tasks.sort_by_key(|t| t.next_at_ms);
    Ok(tasks
        .into_iter()
        .map(|t| {
            json!({
                "id": t.id, "session": t.session_id, "prompt": t.prompt, "kind": t.kind,
                "next_at_ms": t.next_at_ms, "in_ms": (t.next_at_ms.saturating_sub(now)).max(0),
                "repeat_ms": t.repeat_ms, "daily": t.daily
                ,"external_task": t.external_task
            })
        })
        .collect())
}

#[tauri::command]
pub fn agent_schedule_cancel(app: AppHandle, id: String) -> Result<Value, String> {
    let _guard = IO_LOCK.lock().map_err(|_| "定时任务锁失效".to_string())?;
    let mut tasks = load(&app)?;
    let before = tasks.len();
    let removed: Vec<ScheduleTask> = if id == "all" {
        let all = tasks.clone();
        tasks.clear();
        all
    } else {
        let all = tasks.iter().filter(|t| t.id == id).cloned().collect();
        tasks.retain(|t| t.id != id);
        all
    };
    save(&app, &tasks)?;
    drop(_guard);
    for task in &removed {
        delete_external(&task.external_task);
    }
    Ok(json!({ "ok": true, "removed": before - tasks.len() }))
}

// Use the scheduled occurrence as the lower bound even if a wake-up is early.
fn advance(task: &mut ScheduleTask, now: i64) -> bool {
    let due = task.next_at_ms;
    let base = now.max(due);
    if task.daily {
        while task.next_at_ms <= base {
            let next = next_daily(task.next_at_ms);
            if next <= task.next_at_ms { return false; }
            task.next_at_ms = next;
        }
    } else if task.repeat_ms > 0 {
        let step = task.repeat_ms;
        let jumps = (base.saturating_sub(due) / step).saturating_add(1);
        task.next_at_ms = due.saturating_add(jumps.saturating_mul(step));
    }
    task.next_at_ms > base
}

fn wake_delay(due: i64, now: i64) -> Result<u64, String> {
    let remaining = due.saturating_sub(now).max(0);
    // Existing Windows tasks were registered by truncating to HH:MM.
    if remaining > 2_000 && due.div_euclid(60_000) != now.div_euclid(60_000) {
        return Err("还不到执行时间（可能已由应用内调度领取）".into());
    }
    Ok(remaining as u64)
}

fn claim_external(app: &AppHandle, id: &str) -> Result<Option<ScheduleTask>, String> {
    let mut expected = None;
    loop {
        let guard = IO_LOCK.lock().map_err(|_| "定时任务锁失效".to_string())?;
        let mut tasks = load(app)?;
        let now = now_ms();
        let index = tasks.iter().position(|t| t.id == id)
            .ok_or_else(|| format!("找不到定时任务 {id}"))?;
        let task = tasks[index].clone();
        if task.kind == "resume" {
            return Err("Resume timers run inside KDock".into());
        }
        if expected.is_some_and(|due| due != task.next_at_ms) {
            return Err(format!("定时任务 {id} 已被领取"));
        }
        // A polling wake before the next occurrence is a normal no-op.
        if skip_minute_poll(&task, now) { return Ok(None); }
        let delay = wake_delay(task.next_at_ms, now)?;
        if delay > 0 {
            expected = Some(task.next_at_ms);
            drop(guard);
            std::thread::sleep(std::time::Duration::from_millis(delay));
            continue;
        }
        let repeats = advance(&mut tasks[index], now);
        if !repeats { tasks.remove(index); }
        save(app, &tasks)?;
        drop(guard);
        if !repeats { delete_external(&task.external_task); }
        return Ok(Some(task));
    }
}

/// Windows Task Scheduler 拉起 KDock 时调用。
pub fn handle_cli_argv(app: &AppHandle, argv: &[String]) -> bool {
    let Some(pos) = argv.iter().position(|x| x == "--automation-run") else {
        return false;
    };
    let Some(id) = argv.get(pos + 1).cloned() else {
        return false;
    };
    let app2 = app.clone();
    std::thread::spawn(move || {
        let exit_after = std::env::var("KDOCK_AUTOMATION_RUN").ok().as_deref() == Some(id.as_str());
        let task = match claim_external(&app2, &id) {
            Ok(Some(t)) => t,
            Ok(None) => {
                if exit_after { app2.exit(0); }
                return;
            }
            Err(e) => {
                let _ = app2.emit("agent://toast", json!({ "text": e }));
                if exit_after {
                    app2.exit(1);
                }
                return;
            }
        };
        if let Err(e) = super::agent_send(
            app2.clone(),
            task.session_id.clone(),
            task.prompt.clone(),
            None,
            None,
        ) {
            let _ = app2.emit(
                "agent://toast",
                json!({ "text": format!("外部定时任务 {} 触发失败：{e}", task.id) }),
            );
            if exit_after {
                app2.exit(1);
            }
            return;
        }
        let _ = app2.emit(
            "agent://toast",
            json!({ "text": format!("外部定时任务 {} 已触发", task.id) }),
        );
        if !exit_after {
            return;
        }
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3600);
        let start_deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            std::thread::sleep(std::time::Duration::from_millis(500));
            let st = app2
                .state::<std::sync::Arc<super::AgentState>>()
                .inner()
                .clone();
            if !st.running(Some(&task.session_id)) && std::time::Instant::now() < start_deadline {
                continue;
            }
            if !st.running(Some(&task.session_id)) {
                app2.exit(0);
                return;
            }
            if std::time::Instant::now() >= deadline {
                app2.exit(2);
                return;
            }
        }
    });
    true
}

pub fn handle_startup_cli(app: &AppHandle) {
    if let Ok(id) = std::env::var("KDOCK_AUTOMATION_RUN") {
        let argv = vec!["kdock".to_string(), "--automation-run".to_string(), id];
        let _ = handle_cli_argv(app, &argv);
    }
}

fn validate_resume(
    delay: i64,
    prompt: &str,
    repeat: Option<i64>,
    daily: Option<bool>,
) -> Result<(), String> {
    if !(1000..=86_400_000).contains(&delay)
        || prompt.trim().is_empty()
        || prompt.chars().count() > 1000
        || repeat.unwrap_or(0) != 0
        || daily.unwrap_or(false)
    {
        return Err("一次性计时器需 1–86400 秒，任务限 1000 字 / Invalid timer".into());
    }
    Ok(())
}

fn wake_prompt(task: &ScheduleTask) -> String {
    if task.kind == "resume" {
        format!(
            "[KDock 计时器到期 · {}] {}\n请根据当前状态继续，先核实结果，不要重复启动原操作。",
            task.id, task.prompt
        )
    } else {
        task.prompt.clone()
    }
}

// Keep overdue wake timers on disk until their original session has finished.
fn take_ready(
    tasks: Vec<ScheduleTask>,
    now: i64,
    busy: impl Fn(&str) -> bool,
) -> (Vec<ScheduleTask>, Vec<ScheduleTask>) {
    tasks.into_iter().partition(|task| {
        task.next_at_ms > now || (task.kind == "resume" && busy(&task.session_id))
    })
}

fn tick_once(app: &AppHandle) -> Result<(), String> {
    let now = now_ms();
    let mut due = Vec::new();
    let mut removed = Vec::new();
    {
        let _guard = IO_LOCK.lock().map_err(|_| "定时任务锁失效".to_string())?;
        let (mut keep, ready) = take_ready(load(app)?, now, |id| {
            app.state::<std::sync::Arc<super::AgentState>>()
                .running(Some(id))
        });
        if ready.is_empty() { return Ok(()); }
        for mut t in ready {
            if store::session_meta_of(app, &t.session_id).is_none() {
                removed.push((t, true));
                continue;
            }
            due.push(t.clone());
            if advance(&mut t, now) {
                keep.push(t);
            } else {
                removed.push((t, false));
            }
        }
        save(app, &keep)?;
    }
    for (task, missing) in removed {
        delete_external(&task.external_task);
        if missing {
            let _ = app.emit("agent://toast",
                json!({ "text": format!("定时任务 {} 的会话已不存在，已取消", task.id) }));
        }
    }
    for t in due {
        match super::send_message(
            app.clone(),
            t.session_id.clone(),
            wake_prompt(&t),
            None,
            None,
            true,
        ) {
            Ok(_) => {
                let _ = app.emit(
                    "agent://toast",
                    json!({ "text": format!("定时任务 {} 已触发", t.id) }),
                );
            }
            Err(e) => {
                let _ = app.emit(
                    "agent://toast",
                    json!({ "text": format!("定时任务 {} 触发失败：{e}", t.id) }),
                );
            }
        }
    }
    Ok(())
}

pub fn start(app: AppHandle) {
    // A dedicated automation process must not race its own CLI for the same task.
    if std::env::var("KDOCK_AUTOMATION_RUN").is_ok() { return; }
    std::thread::spawn(move || {
        let mut last_error = None;
        loop {
            std::thread::sleep(std::time::Duration::from_millis(1000));
            let error = tick_once(&app).err();
            if error != last_error {
                if let Some(e) = &error {
                    let _ = app.emit("agent://toast", json!({ "text": e }));
                }
                last_error = error;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_minutes_and_legacy_early_wakes() {
        assert_eq!(external_minute(60_000), 60_000);
        assert_eq!(external_minute(60_001), 120_000);
        assert_eq!(external_minute(86_399_999), 86_400_000);
        assert_eq!(wake_delay(59_999, 10).unwrap(), 59_989);
        assert_eq!(wake_delay(59_999, 60_000).unwrap(), 0);
        assert!(wake_delay(125_000, 60_100).is_err());
    }

    #[test]
    fn ninety_second_external_repeats_use_minute_polls_without_skipping() {
        assert!(repeat_minutes(59_999).is_err());
        assert_eq!(repeat_minutes(120_000).unwrap(), 2);
        let mut task: ScheduleTask = serde_json::from_value(json!({
            "id": "a", "session_id": "s", "prompt": "test",
            "kind": "countdown", "next_at_ms": 95_000, "repeat_ms": 90_000
        })).unwrap();
        let step = repeat_minutes(task.repeat_ms).unwrap() * 60_000;
        assert_eq!(step, 60_000);
        let mut now = external_minute(task.next_at_ms);
        let mut fired = Vec::new();
        while now <= 480_000 {
            if !skip_minute_poll(&task, now) {
                assert!(task.next_at_ms <= now);
                fired.push(task.next_at_ms);
                assert!(advance(&mut task, now));
            }
            now += step;
        }
        assert_eq!(fired, [95_000, 185_000, 275_000, 365_000, 455_000]);
        assert_eq!(task.next_at_ms, 545_000);
    }

    #[test]
    fn advancing_an_early_or_overdue_repeat_claims_exactly_one_occurrence() {
        let mut task: ScheduleTask = serde_json::from_value(json!({
            "id": "a", "session_id": "s", "prompt": "test",
            "kind": "at", "next_at_ms": 59_999, "repeat_ms": 60_000
        })).unwrap();
        assert!(advance(&mut task, 59_001));
        assert_eq!(task.next_at_ms, 119_999);
        assert!(advance(&mut task, 300_000));
        assert_eq!(task.next_at_ms, 359_999);
        task.daily = true;
        let expected = next_daily(task.next_at_ms);
        assert!(advance(&mut task, 359_000));
        assert_eq!(task.next_at_ms, expected);
        task.daily = false;
        task.repeat_ms = 0;
        assert!(!advance(&mut task, expected));
    }

    #[test]
    fn missing_schedules_are_empty_but_unreadable_or_corrupt_schedules_fail_closed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("schedules.json");
        assert!(load_at(&path).unwrap().is_empty());
        assert!(load_at(dir.path()).is_err());
        let bad = b"[{";
        std::fs::write(&path, bad).unwrap();
        for _ in 0..2 {
            assert!(load_at(&path).unwrap_err().contains("格式错误"));
            assert_eq!(std::fs::read(&path).unwrap(), bad);
            assert_eq!(std::fs::read(path.with_extension("json.corrupt.bak")).unwrap(), bad);
        }
    }

    #[test]
    fn persisted_wake_waits_for_session_then_is_claimed_once() {
        let task = ScheduleTask {
            id: "wake".into(),
            kind: "resume".into(),
            prompt: "read status".into(),
            session_id: "original".into(),
            created_ms: 10,
            next_at_ms: 1010,
            daily: false,
            repeat_ms: 0,
            external_task: String::new(),
        };
        let (pending, ready) = take_ready(vec![task], 1009, |_| false);
        assert!(ready.is_empty());
        let saved = serde_json::to_vec(&pending).unwrap();
        let (pending, ready) = take_ready(serde_json::from_slice(&saved).unwrap(), 3000, |id| {
            id == "original"
        });
        assert!(ready.is_empty());
        let (pending, ready) = take_ready(pending, 4000, |_| false);
        assert_eq!(ready.len(), 1);
        assert_eq!(ready[0].session_id, "original");
        assert!(wake_prompt(&ready[0]).contains("read status"));
        assert!(take_ready(pending, 5000, |_| false).1.is_empty());
    }

    #[test]
    fn resumes_are_bounded_and_one_shot() {
        assert!(validate_resume(1000, "read log", None, None).is_ok());
        for ms in [0, -1, 86400001, i64::MAX] {
            assert!(validate_resume(ms, "a", None, None).is_err())
        }
        assert!(validate_resume(1000, "a", Some(1000), None).is_err());
        assert!(validate_resume(1000, "a", None, Some(true)).is_err());
        assert!(validate_resume(1000, " ", None, None).is_err());
    }

    #[test]
    fn parses_durations() {
        assert_eq!(parse_delay("10s"), Some(10_000));
        assert_eq!(parse_delay("5m"), Some(300_000));
        assert_eq!(parse_delay("2h"), Some(7_200_000));
        assert_eq!(parse_delay("1d"), Some(86_400_000));
        assert_eq!(parse_delay("0m"), None);
        assert_eq!(parse_delay("abc"), None);
    }

    #[test]
    fn external_tasks_are_namespaced_per_schedule() {
        assert_eq!(
            external_task_name("sch123-1"),
            "KDock\\AgentSchedule-sch123-1"
        );
    }

    #[test]
    fn parses_clock_and_daily_rollover() {
        assert_eq!(
            parse_clock("9:30"),
            Some(NaiveTime::from_hms_opt(9, 30, 0).unwrap())
        );
        assert_eq!(
            parse_clock("23:59"),
            Some(NaiveTime::from_hms_opt(23, 59, 0).unwrap())
        );
        assert_eq!(parse_clock("24:00"), None);
        let t = Local
            .with_ymd_and_hms(2026, 10, 12, 9, 30, 0)
            .single()
            .unwrap();
        let n = Local
            .timestamp_millis_opt(next_daily(t.timestamp_millis()))
            .single()
            .unwrap();
        assert_eq!(
            n.date_naive(),
            NaiveDate::from_ymd_opt(2026, 10, 13).unwrap()
        );
        assert_eq!(n.time(), NaiveTime::from_hms_opt(9, 30, 0).unwrap());
    }
}
