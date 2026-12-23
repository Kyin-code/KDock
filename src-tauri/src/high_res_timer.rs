//! Connection-bound cyclic sends. RX stays with the slot's sole reader.
//! Never let a late wakeup turn into a burst of back-to-back device commands.
use super::{encode_payload, write_encoded, AppState, MainLinks, WriteTarget};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

#[cfg(windows)]
mod platform {
    use super::*;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
    use windows_sys::Win32::System::Threading::{
        CreateEventW, CreateWaitableTimerExW, SetEvent, SetWaitableTimer, WaitForMultipleObjects,
        CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, INFINITE, TIMER_ALL_ACCESS,
    };

    pub(super) struct Timer {
        timer: OwnedHandle,
        wake: OwnedHandle,
    }

    impl Timer {
        pub(super) fn new() -> Result<Self, String> {
            // Each run owns both handles. A manual-reset event also catches
            // cancellation racing between the final flag check and the wait.
            unsafe {
                let timer = CreateWaitableTimerExW(
                    std::ptr::null(),
                    std::ptr::null(),
                    CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                    TIMER_ALL_ACCESS,
                );
                if timer.is_null() {
                    return Err(format!(
                        "无法创建 Windows 高精度定时器: {}",
                        std::io::Error::last_os_error()
                    ));
                }
                let timer = OwnedHandle::from_raw_handle(timer);
                let wake = CreateEventW(std::ptr::null(), 1, 0, std::ptr::null());
                if wake.is_null() {
                    return Err(std::io::Error::last_os_error().to_string());
                }
                Ok(Self {
                    timer,
                    wake: OwnedHandle::from_raw_handle(wake),
                })
            }
        }

        pub(super) fn signal(&self) -> Result<(), String> {
            if unsafe { SetEvent(self.wake.as_raw_handle()) } == 0 {
                return Err(std::io::Error::last_os_error().to_string());
            }
            Ok(())
        }

        pub(super) fn sleep(&self, remaining: Duration) -> Result<(), String> {
            // Negative = relative 100 ns units. Deadlines themselves use the
            // monotonic Instant clock and never depend on UTC adjustments.
            let due = -(remaining.as_nanos().div_ceil(100) as i64);
            let handles = [self.wake.as_raw_handle(), self.timer.as_raw_handle()];
            unsafe {
                if SetWaitableTimer(handles[1], &due, 0, None, std::ptr::null(), 0) == 0 {
                    return Err(std::io::Error::last_os_error().to_string());
                }
                let result = WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE);
                if result != WAIT_OBJECT_0 && result != WAIT_OBJECT_0 + 1 {
                    return Err(std::io::Error::last_os_error().to_string());
                }
            }
            Ok(())
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use super::*;
    pub(super) struct Timer(Mutex<bool>, std::sync::Condvar);
    impl Timer {
        pub(super) fn new() -> Result<Self, String> {
            Ok(Self(Mutex::new(false), std::sync::Condvar::new()))
        }
        pub(super) fn signal(&self) -> Result<(), String> {
            *self.0.lock().map_err(|_| "定时器不可用")? = true;
            self.1.notify_all();
            Ok(())
        }
        pub(super) fn sleep(&self, remaining: Duration) -> Result<(), String> {
            let lock = self.0.lock().map_err(|_| "定时器不可用")?;
            drop(
                self.1
                    .wait_timeout_while(lock, remaining, |wake| !*wake)
                    .map_err(|_| "定时器不可用")?,
            );
            Ok(())
        }
    }
}

struct Clock {
    timer: platform::Timer,
    stopped: AtomicBool,
}

impl Clock {
    fn new() -> Result<Self, String> {
        Ok(Self {
            timer: platform::Timer::new()?,
            stopped: AtomicBool::new(false),
        })
    }
    fn cancelled(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }
    fn stop(&self) -> Result<(), String> {
        self.stopped.store(true, Ordering::Release);
        self.timer.signal()
    }
    fn wait(&self, deadline: Instant, connected: impl Fn() -> bool) -> Result<bool, String> {
        loop {
            if self.cancelled() {
                return Ok(false);
            }
            if !connected() {
                return Err("定时发送的连接已断开或被替换".into());
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(true);
            }
            // Long intervals still notice a lost peer promptly.
            self.timer.sleep(remaining.min(Duration::from_millis(50)))?;
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Step {
    payload: String,
    mode: String,
    line_ending: String,
    #[serde(default)]
    raw: bool,
    interval_ms: u32,
}

struct Frame {
    data: Vec<u8>,
    raw: bool,
    interval: Duration,
}

fn prepare(steps: Vec<Step>) -> Result<Vec<Frame>, String> {
    if !(1..=1024).contains(&steps.len()) {
        return Err("定时序列需包含 1 到 1024 步".into());
    }
    let mut total = 0usize;
    let mut frames = Vec::with_capacity(steps.len());
    for (i, step) in steps.into_iter().enumerate() {
        if !(1..=3_600_000).contains(&step.interval_ms) {
            return Err(format!("第 {} 步间隔需在 1 到 3600000 毫秒之间", i + 1));
        }
        total = total.saturating_add(step.payload.len());
        if total > 1024 * 1024 {
            return Err("定时序列内容超过 1 MiB".into());
        }
        if step.raw && step.mode != "text" {
            return Err("原样发送仅支持文本模式".into());
        }
        let data = encode_payload(&step.payload, &step.mode, &step.line_ending, step.raw)
            .map_err(|e| format!("第 {} 步无效，{e}", i + 1))?;
        if data.is_empty() {
            return Err(format!("第 {} 步无可发送内容", i + 1));
        }
        frames.push(Frame {
            data,
            raw: step.raw,
            interval: Duration::from_millis(step.interval_ms.into()),
        });
    }
    Ok(frames)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Snapshot {
    slot_id: u32,
    connection_id: String,
    run_id: String,
    status: &'static str,
    step_index: Option<usize>,
    sent: u64,
    tx_bytes: u64,
    rx_bytes: u64,
    skipped_intervals: u64,
    max_lateness_us: u64,
    error: Option<String>,
}

struct Current {
    snapshot: Snapshot,
    clock: Option<Arc<Clock>>,
}

// Retain only the latest snapshot. A completed run holds no timer, transport
// or slot reference, and removing a tab drops its history with it.
#[derive(Default)]
pub(super) struct SlotTimer(Mutex<Option<Current>>);

impl SlotTimer {
    fn snapshot(&self) -> Option<Snapshot> {
        self.0
            .lock()
            .expect("timer mutex")
            .as_ref()
            .map(|c| c.snapshot.clone())
    }
    fn stop(&self, id: &str) -> Result<Snapshot, String> {
        let mut guard = self.0.lock().map_err(|_| "定时器状态不可用")?;
        let current = guard
            .as_mut()
            .filter(|c| c.snapshot.run_id == id)
            .ok_or("定时任务已变化，请刷新状态")?;
        if let Some(clock) = &current.clock {
            clock.stop()?;
            current.snapshot.status = "stopping";
        }
        Ok(current.snapshot.clone())
    }
}

fn slot(pool: &MainLinks, id: u32) -> Result<Arc<AppState>, String> {
    pool.slots
        .lock()
        .map_err(|_| "槽位不可用")?
        .get(&id)
        .cloned()
        .ok_or_else(|| "定时发送槽位不存在".into())
}

// Keep phase after a slow write. Skip elapsed time slots, never the next
// command in the sequence. No iteration proportional to suspend duration.
fn next_deadline(previous: Instant, interval: Duration, now: Instant) -> (Instant, u64) {
    let elapsed = now.saturating_duration_since(previous);
    let skipped = elapsed.as_nanos() / interval.as_nanos();
    let remainder = elapsed.as_nanos() % interval.as_nanos();
    (
        now + interval - Duration::from_nanos(remainder as u64),
        skipped as u64,
    )
}

impl SlotTimer {
    // Called while MainLinks serializes changes to the active slot. Even a
    // switch away and back between ticks cancels the previous run.
    pub(super) fn deactivate(&self) {
        if let Some(run) = self.0.lock().expect("timer mutex").as_mut() {
            if let Some(clock) = &run.clock {
                let _ = clock.stop();
                run.snapshot.status = "stopping";
            }
        }
    }
}

// Registration and shutdown share one gate. A run on a just-removed tab
// is still tracked until its final write and event callback have returned.
struct Running {
    clock: std::sync::Weak<Clock>,
    thread: std::thread::JoinHandle<()>,
}

#[derive(Default)]
pub(super) struct Timers {
    exiting: Arc<AtomicBool>,
    running: Mutex<Vec<Running>>,
}

impl Timers {
    fn cancel_all(&self) -> Vec<Running> {
        let mut running = self.running.lock().unwrap_or_else(|e| e.into_inner());
        self.exiting.store(true, Ordering::Release);
        let runs = std::mem::take(&mut *running);
        drop(running);
        for run in &runs {
            if let Some(clock) = run.clock.upgrade() {
                let _ = clock.stop();
            }
        }
        runs
    }

    pub(super) fn shutdown(&self) {
        let runs = self.cancel_all();
        // One shared budget, even with several slots. An in-flight socket or
        // serial system call can take up to its existing five-second timeout.
        let deadline = Instant::now() + Duration::from_secs(6);
        for run in runs {
            while !run.thread.is_finished() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(2));
            }
            if run.thread.is_finished() {
                let _ = run.thread.join();
            } else {
                eprintln!("定时发送退出等待超时");
            }
        }
    }
}

impl Drop for Timers {
    fn drop(&mut self) {
        // Drop may run on a sender thread. Only the application exit hook joins.
        drop(self.cancel_all());
    }
}

pub(super) fn require_bounded_write(conn: &super::Conn) -> Result<(), String> {
    use super::Conn;
    let limit = Duration::from_secs(5);
    match conn {
        Conn::Ssh(_) => {
            return Err("SSH 输入管道不支持限时写入，无法启动定时发送，请使用普通发送".into())
        }
        Conn::Serial(_) => return Ok(()),
        Conn::Tcp(socket) => socket.write_timeout().and_then(|current| {
            if current.is_none_or(|d| d > limit) {
                socket.set_write_timeout(Some(limit))
            } else {
                Ok(())
            }
        }),
        Conn::Udp(endpoint) => {
            let socket = endpoint.socket();
            socket.write_timeout().and_then(|current| {
                if current.is_none_or(|d| d > limit) {
                    socket.set_write_timeout(Some(limit))
                } else {
                    Ok(())
                }
            })
        }
    }
    .map_err(|e| format!("连接无法设置定时写入超时: {e}"))
}

struct Sequence {
    pool: std::sync::Weak<MainLinks>,
    target: WriteTarget,
    clock: Arc<Clock>,
    frames: Vec<Frame>,
    repeat: u32,
    rx_start: u64,
}

impl Sequence {
    fn active(&self) -> bool {
        self.pool
            .upgrade()
            .is_some_and(|pool| pool.active_id() == self.target.state.slot_id)
    }
    fn connected(&self) -> bool {
        let state = &self.target.state;
        self.target.current()
            && self.active()
            && !state.reconnecting.load(Ordering::Acquire)
            && state.link.lock().is_ok_and(|g| g.is_some())
    }

    fn rx_bytes(&self) -> Option<u64> {
        let counters = self.target.state.counters.lock().ok()?;
        self.target
            .current()
            .then(|| counters.1.saturating_sub(self.rx_start))
    }

    fn execute(
        &self,
        emit: &impl Fn(Snapshot),
        write: impl Fn(&WriteTarget, &Frame, &dyn Fn() -> bool) -> Result<(), String>,
    ) -> Result<(), String> {
        let state = &self.target.state;
        let mut deadline = Instant::now();
        let mut report = deadline;
        let mut round = 0u64;
        loop {
            for (index, frame) in self.frames.iter().enumerate() {
                if !self.clock.wait(deadline, || self.connected())? {
                    return Ok(());
                }
                let late = deadline.elapsed().as_micros() as u64;
                let stopped = || self.clock.cancelled() || !self.active();
                write(&self.target, frame, &stopped)?;
                let now = Instant::now();
                let (next, skipped) = next_deadline(deadline, frame.interval, now);
                deadline = next;
                let received = self.rx_bytes();
                let event = {
                    let mut guard = state.timed_send.0.lock().map_err(|_| "定时器状态不可用")?;
                    let s = &mut guard.as_mut().ok_or("定时任务已失效")?.snapshot;
                    s.step_index = Some(index);
                    s.sent += 1;
                    s.tx_bytes += frame.data.len() as u64;
                    if let Some(bytes) = received {
                        s.rx_bytes = bytes;
                    }
                    s.max_lateness_us = s.max_lateness_us.max(late);
                    s.skipped_intervals += skipped;
                    if now >= report {
                        report = now + Duration::from_millis(200);
                        Some(s.clone())
                    } else {
                        None
                    }
                };
                if let Some(event) = event {
                    emit(event);
                }
            }
            round += 1;
            if self.repeat != 0 && round >= u64::from(self.repeat) {
                return Ok(());
            }
        }
    }

    fn finish(&self, result: Result<(), String>) -> Snapshot {
        let received = self.rx_bytes();
        let mut guard = self.target.state.timed_send.0.lock().expect("timer mutex");
        let current = guard.as_mut().expect("active timer");
        let s = &mut current.snapshot;
        if let Some(bytes) = received {
            s.rx_bytes = bytes;
        }
        // Weak::upgrade already fails when the last Arc enters Drop, before
        // Timers::drop can publish cancellation to this thread.
        s.status = if self.clock.cancelled() || self.pool.strong_count() == 0 {
            "stopped"
        } else if let Err(e) = result {
            s.error = Some(e);
            "failed"
        } else {
            "completed"
        };
        current.clock = None;
        s.clone()
    }
}

fn start(
    pool: Arc<MainLinks>,
    slot_id: u32,
    connection_id: String,
    steps: Vec<Step>,
    repeat: u32,
    emit: impl Fn(Snapshot) + Send + 'static,
) -> Result<Snapshot, String> {
    start_with_writer(
        pool,
        slot_id,
        connection_id,
        steps,
        repeat,
        emit,
        |target, frame, stopped| write_encoded(target, &frame.data, frame.raw, Some(stopped)),
    )
}

fn start_with_writer(
    pool: Arc<MainLinks>,
    slot_id: u32,
    connection_id: String,
    steps: Vec<Step>,
    repeat: u32,
    emit: impl Fn(Snapshot) + Send + 'static,
    write: impl Fn(&WriteTarget, &Frame, &dyn Fn() -> bool) -> Result<(), String> + Send + 'static,
) -> Result<Snapshot, String> {
    static NEXT_RUN: AtomicU64 = AtomicU64::new(1);
    let frames = prepare(steps)?;
    let state = slot(&pool, slot_id)?;
    let clock = Arc::new(Clock::new()?);
    let initial = Snapshot {
        slot_id,
        connection_id,
        run_id: NEXT_RUN.fetch_add(1, Ordering::Relaxed).to_string(),
        status: "running",
        step_index: None,
        sent: 0,
        tx_bytes: 0,
        rx_bytes: 0,
        skipped_intervals: 0,
        max_lateness_us: 0,
        error: None,
    };
    let mut workers = pool.timers.running.lock().map_err(|_| "定时器注册失败")?;
    if pool.timers.exiting.load(Ordering::Acquire) {
        return Err("应用正在退出，定时发送已停用".into());
    }
    workers.retain(|r| !r.thread.is_finished());
    let cancel = Arc::downgrade(&clock);
    let exiting = pool.timers.exiting.clone();
    let sequence = {
        let _life = state
            .lifecycle
            .try_lock()
            .map_err(|_| "连接状态正在变化，请刷新")?;
        let target = WriteTarget::capture(state.clone());
        if state.connection_id() != initial.connection_id
            || !target.current()
            || state.reconnecting.load(Ordering::Acquire)
        {
            return Err("定时发送目标已断开或已变化，请重新确认".into());
        }
        let rx_start = state.counters.lock().map_err(|_| "连接计数不可用")?.1;
        let slots = pool.slots.lock().map_err(|_| "槽位不可用")?;
        if pool.active_id() != slot_id
            || !slots.get(&slot_id).is_some_and(|s| Arc::ptr_eq(s, &state))
        {
            return Err("定时发送只允许在当前活动槽位启动".into());
        }
        let mut guard = state.timed_send.0.lock().map_err(|_| "定时器状态不可用")?;
        if guard.as_ref().is_some_and(|c| c.clock.is_some()) {
            return Err("本槽位已有定时任务运行中".into());
        }
        // Socket timeout options are shared with every cloned writer. Only
        // change them once the slot and run have passed admission checks.
        {
            let link = state.link.lock().map_err(|_| "连接不可用")?;
            require_bounded_write(link.as_ref().ok_or("定时发送目标已断开")?)?;
        }
        *guard = Some(Current {
            snapshot: initial.clone(),
            clock: Some(clock.clone()),
        });
        Sequence {
            pool: Arc::downgrade(&pool),
            target,
            clock,
            frames,
            repeat,
            rx_start,
        }
    };
    let thread = std::thread::Builder::new()
        .name(format!("timed-send-{slot_id}"))
        .spawn(move || {
            let report = |s| {
                let Some(_owner) = sequence.pool.upgrade() else {
                    return;
                };
                if !exiting.load(Ordering::Acquire) {
                    emit(s);
                }
            };
            let result = sequence.execute(&report, write);
            report(sequence.finish(result));
        })
        .map_err(|e| {
            *state.timed_send.0.lock().expect("timer mutex") = None;
            format!("无法启动定时发送: {e}")
        })?;
    workers.push(Running {
        clock: cancel,
        thread,
    });
    Ok(initial)
}

#[tauri::command]
pub(super) fn timed_send_start(
    app: AppHandle,
    pool: State<'_, Arc<MainLinks>>,
    slot_id: u32,
    connection_id: String,
    steps: Vec<Step>,
    repeat: Option<u32>,
) -> Result<Snapshot, String> {
    start(
        pool.inner().clone(),
        slot_id,
        connection_id,
        steps,
        repeat.unwrap_or(1),
        move |update| {
            let _ = app.emit("timed-send-state", update);
        },
    )
}

#[tauri::command]
pub(super) fn timed_send_stop(
    pool: State<'_, Arc<MainLinks>>,
    slot_id: u32,
    run_id: String,
) -> Result<Snapshot, String> {
    slot(&pool, slot_id)?.timed_send.stop(&run_id)
}

#[tauri::command]
pub(super) fn timed_send_state(
    pool: State<'_, Arc<MainLinks>>,
    slot_id: u32,
) -> Result<Option<Snapshot>, String> {
    Ok(slot(&pool, slot_id)?.timed_send.snapshot())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Conn;
    use std::io::Read;
    use std::net::{TcpListener, TcpStream};
    use std::sync::mpsc::channel;
    const LIMIT: Duration = Duration::from_secs(3);

    fn check_clock(ms: u64) {
        let clock = Clock::new().unwrap();
        let period = Duration::from_millis(ms);
        let start = Instant::now();
        let mut late = Vec::new();
        let count = 30;
        for i in 1..=count {
            let deadline = start + period * i;
            assert!(clock.wait(deadline, || true).unwrap());
            let now = Instant::now();
            assert!(now >= deadline);
            late.push((now - deadline).as_micros());
        }
        let mean = start.elapsed().as_micros() / u128::from(count);
        late.sort_unstable();
        eprintln!(
            "{ms}ms x {count} mean={mean}us median late={}us p95 late={}us max late={}us",
            late[15], late[28], late[29]
        );
        assert!(mean.abs_diff(period.as_micros()) < 4000, "mean={mean}");
        assert!(late[15] < 5000, "median={}", late[15]);
    }
    #[test]
    fn timer_10ms() {
        check_clock(10);
    }
    #[test]
    fn timer_20ms() {
        check_clock(20);
    }

    #[test]
    fn missed_deadlines_preserve_phase_without_burst() {
        let start = Instant::now();
        let step = Duration::from_millis(10);
        for (elapsed, next, skipped) in [
            (0, 10, 0),
            (3, 10, 0),
            (10, 20, 1),
            (35, 40, 3),
            (1_000_005, 1_000_010, 100_000),
        ] {
            assert_eq!(
                next_deadline(start, step, start + Duration::from_millis(elapsed)),
                (start + Duration::from_millis(next), skipped)
            );
        }
    }

    fn step(payload: &str, ms: u32) -> Step {
        Step {
            payload: payload.to_owned(),
            mode: "hex".into(),
            raw: false,
            line_ending: "none".into(),
            interval_ms: ms,
        }
    }

    fn connection() -> (Arc<MainLinks>, Arc<AppState>, TcpStream) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let peer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        peer.set_read_timeout(Some(LIMIT)).unwrap();
        let pool = Arc::new(MainLinks::new());
        let slot = pool.slot(Some(1));
        slot.install_reader(
            Conn::Tcp(listener.accept().unwrap().0),
            0,
            Arc::new(AtomicBool::new(false)),
            false,
            None,
            |_, _| {},
        )
        .unwrap();
        (pool, slot, peer)
    }

    #[test]
    fn rejects_invalid_sequence_and_stale_connection_before_first_byte() {
        let (pool, slot, _peer) = connection();
        for steps in [
            vec![],
            vec![step("41", 0)],
            vec![step("41", 3_600_001)],
            vec![step("41", 10), step("GG", 10)],
        ] {
            assert!(start(pool.clone(), 1, slot.connection_id(), steps, 1, |_| {}).is_err());
        }
        assert!(start(
            pool.clone(),
            1,
            "old".into(),
            vec![step("41", 10)],
            1,
            |_| {}
        )
        .is_err());
        assert!(start(
            pool.clone(),
            99,
            slot.connection_id(),
            vec![step("41", 10)],
            1,
            |_| {}
        )
        .is_err());
        assert_eq!(pool.slots.lock().unwrap().len(), 1);
        pool.activate(2);
        assert!(start(
            pool.clone(),
            1,
            slot.connection_id(),
            vec![step("41", 10)],
            1,
            |_| {}
        )
        .is_err());
        assert!(slot.timed_send.snapshot().is_none());
        assert_eq!(slot.counters.lock().unwrap().0, 0);
    }

    #[test]
    fn timed_steps_use_normal_bytes_logs_and_rx_counter() {
        let (pool, slot, mut peer) = connection();
        let (tx, rx) = channel();
        let state = slot.clone();
        let first = start(
            pool.clone(),
            1,
            slot.connection_id(),
            vec![step("41", 10), step("42", 20)],
            2,
            move |s| {
                if s.sent == 1 && s.status == "running" {
                    state.counters.lock().unwrap().1 += 3;
                }
                tx.send(s).unwrap();
            },
        )
        .unwrap();
        let last = loop {
            let s = rx.recv_timeout(LIMIT).unwrap();
            if s.status != "running" {
                break s;
            }
        };
        assert_eq!(last.run_id, first.run_id);
        assert_eq!(last.status, "completed");
        assert_eq!(
            (last.sent, last.tx_bytes, last.rx_bytes, last.step_index),
            (4, 4, 3, Some(1))
        );
        let mut got = [0u8; 4];
        peer.read_exact(&mut got).unwrap();
        assert_eq!(&got, b"ABAB");
        assert_eq!(slot.counters.lock().unwrap().0, 4);
        assert_eq!(slot.log.lock().unwrap().len(), 4);
    }

    #[test]
    fn stop_switch_and_reopen_interrupt_a_long_interval() {
        let (pool, slot, mut peer) = connection();
        let mut stale = String::new();
        for reason in ["manual", "switch", "reopen"] {
            let (tx, rx) = channel();
            let first = start(
                pool.clone(),
                1,
                slot.connection_id(),
                vec![step("41", 60_000)],
                0,
                move |s| tx.send(s).unwrap(),
            )
            .unwrap();
            assert_eq!(rx.recv_timeout(LIMIT).unwrap().sent, 1);
            assert!(start(
                pool.clone(),
                1,
                slot.connection_id(),
                vec![step("42", 10)],
                1,
                |_| {}
            )
            .is_err());
            assert!(slot.timed_send.stop(&stale).is_err());
            stale = first.run_id;
            match reason {
                "manual" => assert_eq!(slot.timed_send.stop(&stale).unwrap().status, "stopping"),
                "switch" => {
                    pool.activate(2);
                    pool.activate(1);
                }
                _ => {
                    slot.reader_seq.fetch_add(1, Ordering::SeqCst);
                }
            }
            let last = rx.recv_timeout(LIMIT).unwrap();
            assert_eq!(
                last.status,
                if reason == "reopen" {
                    "failed"
                } else {
                    "stopped"
                }
            );
            assert_eq!(last.sent, 1);
            assert_eq!(last.run_id, stale);
        }
        slot.link.lock().unwrap().take();
        let mut got = Vec::new();
        peer.read_to_end(&mut got).unwrap();
        assert_eq!(&got, b"AAA");
    }

    #[test]
    fn cancellation_releases_blocked_writer_without_next_step() {
        let (pool, slot, _) = connection();
        let (tx, rx) = channel();
        let (started, entered) = channel();
        let writes = Arc::new(AtomicU64::new(0));
        let calls = writes.clone();
        let run = start_with_writer(
            pool.clone(),
            1,
            slot.connection_id(),
            vec![step("41", 10), step("42", 10)],
            0,
            move |s| tx.send(s).unwrap(),
            move |target, _, cancel| {
                let _guard = target.state.write_lock.lock().unwrap();
                calls.fetch_add(1, Ordering::SeqCst);
                started.send(()).unwrap();
                let until = Instant::now() + LIMIT;
                while !cancel() && Instant::now() < until {
                    std::thread::sleep(Duration::from_millis(1));
                }
                Err("模拟写端取消".into())
            },
        )
        .unwrap();
        entered.recv_timeout(LIMIT).unwrap();
        assert!(slot.write_lock.try_lock().is_err());
        slot.timed_send.stop(&run.run_id).unwrap();
        let end = rx.recv_timeout(Duration::from_secs(1)).unwrap();
        assert_eq!((end.status, end.sent), ("stopped", 0));
        assert_eq!(writes.load(Ordering::SeqCst), 1);
        assert!(slot.write_lock.try_lock().is_ok());
    }

    #[test]
    fn app_shutdown_joins_senders_releases_callbacks_and_prevents_restart() {
        let (pool, slot, _peer) = connection();
        let (tx, rx) = channel();
        let owner = Arc::new(());
        let weak_owner = Arc::downgrade(&owner);
        let weak_pool = Arc::downgrade(&pool);
        start(
            pool.clone(),
            1,
            slot.connection_id(),
            vec![step("41", 60_000)],
            0,
            move |s| {
                let _keep = &owner;
                let _ = tx.send(s);
            },
        )
        .unwrap();
        assert_eq!(rx.recv_timeout(LIMIT).unwrap().sent, 1);
        assert!(weak_owner.upgrade().is_some());
        let before = Instant::now();
        pool.timers.shutdown();
        assert!(before.elapsed() < Duration::from_secs(1));
        assert_eq!(slot.timed_send.snapshot().unwrap().status, "stopped");
        assert!(pool.timers.running.lock().unwrap().is_empty());
        assert!(weak_owner.upgrade().is_none());
        assert!(slot.write_lock.try_lock().is_ok());
        assert!(start(
            pool.clone(),
            1,
            slot.connection_id(),
            vec![step("42", 10)],
            1,
            |_| {}
        )
        .is_err());
        pool.timers.shutdown();
        drop(pool);
        assert!(weak_pool.upgrade().is_none());
    }

    #[test]
    fn dropping_pool_wakes_waiter_without_retaining_the_owner() {
        let (pool, slot, _peer) = connection();
        let weak = Arc::downgrade(&pool);
        let (tx, rx) = channel();
        start(
            pool.clone(),
            1,
            slot.connection_id(),
            vec![step("41", 60_000)],
            0,
            move |s| {
                let _ = tx.send(s);
            },
        )
        .unwrap();
        assert_eq!(rx.recv_timeout(LIMIT).unwrap().sent, 1);
        drop(pool);
        assert!(rx.recv_timeout(Duration::from_secs(1)).is_err());
        assert!(weak.upgrade().is_none());
        assert_eq!(slot.timed_send.snapshot().unwrap().status, "stopped");
    }

    #[test]
    fn rejected_requests_do_not_change_shared_write_timeout() {
        let (pool, slot, _peer) = connection();
        let timeout = |clear| {
            let link = slot.link.lock().unwrap();
            let Some(Conn::Tcp(socket)) = link.as_ref() else {
                unreachable!()
            };
            if clear {
                socket.set_write_timeout(None).unwrap();
            }
            socket.write_timeout().unwrap()
        };
        assert_eq!(timeout(true), None);
        pool.activate(2);
        assert!(start(
            pool.clone(),
            1,
            slot.connection_id(),
            vec![step("41", 1000)],
            1,
            |_| {}
        )
        .is_err());
        assert_eq!(timeout(false), None);
        pool.activate(1);
        let (tx, rx) = channel();
        let run = start(
            pool.clone(),
            1,
            slot.connection_id(),
            vec![step("41", 60_000)],
            0,
            move |s| {
                let _ = tx.send(s);
            },
        )
        .unwrap();
        assert_eq!(rx.recv_timeout(LIMIT).unwrap().sent, 1);
        assert_eq!(timeout(false), Some(Duration::from_secs(5)));
        assert_eq!(timeout(true), None);
        assert!(start(
            pool.clone(),
            1,
            slot.connection_id(),
            vec![step("42", 1)],
            1,
            |_| {}
        )
        .is_err());
        assert_eq!(timeout(false), None);
        slot.timed_send.stop(&run.run_id).unwrap();
        assert_eq!(rx.recv_timeout(LIMIT).unwrap().status, "stopped");
    }
}
