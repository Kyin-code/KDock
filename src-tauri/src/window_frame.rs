//! Main window only. The OS owns the zoom state; the epoch invalidates queued work.
use super::{clamp_to_work_area, fit_work_area, strip_native_frame, NativeWindowHandle};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use tauri::Emitter;

static EPOCH: AtomicU64 = AtomicU64::new(0);
static LAST_SENT: AtomicU32 = AtomicU32::new(2);

#[link(name = "user32")]
extern "system" {
    fn IsZoomed(hwnd: isize) -> i32;
    fn IsIconic(hwnd: isize) -> i32;
    fn ShowWindow(hwnd: isize, cmd: i32) -> i32;
    fn GetDpiForWindow(hwnd: isize) -> u32;
    fn MonitorFromWindow(hwnd: isize, flags: u32) -> isize;
    fn GetMonitorInfoW(mon: isize, info: *mut MonitorInfo) -> i32;
}

pub(super) fn zoomed(hwnd: isize) -> bool {
    unsafe { IsZoomed(hwnd) != 0 }
}

#[repr(C)]
#[derive(Default)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[repr(C)]
#[derive(Default)]
struct MonitorInfo {
    size: u32,
    bounds: Rect,
    work: Rect,
    flags: u32,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct FrameEpoch {
    epoch: u64,
    monitor: isize,
    dpi: u32,
    work: [i32; 4],
}

pub(super) fn epoch(h: isize) -> FrameEpoch {
    let epoch = EPOCH.load(Ordering::SeqCst);
    let mut info = MonitorInfo {
        size: std::mem::size_of::<MonitorInfo>() as u32,
        ..MonitorInfo::default()
    };
    unsafe {
        let monitor = MonitorFromWindow(h, 2);
        if monitor != 0 {
            GetMonitorInfoW(monitor, &mut info);
        }
        let Rect { left, top, right, bottom } = info.work;
        FrameEpoch {
            epoch, monitor, dpi: GetDpiForWindow(h),
            work: [left, top, right, bottom],
        }
    }
}

impl FrameEpoch {
    pub(super) fn minimum(self) -> (i32, i32) {
        let scale = if self.dpi == 0 { 1.0 } else { self.dpi as f64 / 96.0 };
        let (width, height) = minimum(scale);
        let [left, top, right, bottom] = self.work;
        (
            if right > left { width.min(right - left) } else { width },
            if bottom > top { height.min(bottom - top) } else { height },
        )
    }
}

pub(super) fn invalidate() {
    EPOCH.fetch_add(1, Ordering::SeqCst);
}

pub(super) fn notify(w: &tauri::Window) {
    if let Some(h) = w.native_hwnd() {
        let maximized = zoomed(h);
        if LAST_SENT.swap(maximized as u32, Ordering::Relaxed) != maximized as u32 {
            let _ = w.emit(
                "window://maximized-changed",
                serde_json::json!({ "maximized": maximized }),
            );
        }
    }
}

// These synchronous commands run on the window thread. ShowWindow applies the
// style change before GetWindowRect/SetWindowPos, even for a frameless HWND.
pub(super) fn set_zoom(w: &tauri::Window, h: isize, want: bool) -> Result<(), String> {
    invalidate();
    if zoomed(h) != want {
        const SW_RESTORE: i32 = 9;
        const SW_MAXIMIZE: i32 = 3;
        unsafe { ShowWindow(h, if want { SW_MAXIMIZE } else { SW_RESTORE }) };
        strip_native_frame(w);
        notify(w);
        if zoomed(h) != want {
            return Err("系统未完成窗口状态切换".into());
        }
        if want {
            fit_work_area(w);
        }
    }
    Ok(())
}

fn still_current(queued: u64, current: u64, was_max: bool, is_max: bool) -> bool {
    queued == current && was_max == is_max
}

pub(super) fn refit(w: &tauri::Window, queued: FrameEpoch, was_max: bool, clamp: bool) {
    let Some(h) = w.native_hwnd() else { return };
    let valid = || {
        let current = epoch(h);
        queued == current && still_current(queued.epoch, current.epoch, was_max, zoomed(h))
            && unsafe { IsIconic(h) == 0 }
            && !w.is_fullscreen().unwrap_or(true)
    };
    if !valid() {
        return;
    }
    strip_native_frame(w);
    notify(w);
    if !valid() {
        return;
    }
    if was_max {
        fit_work_area(w);
    } else if clamp {
        clamp_to_work_area(w);
    }
}

pub(super) fn minimum(scale: f64) -> (i32, i32) {
    (
        (900.0 * scale).round() as i32,
        (600.0 * scale).round() as i32,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scale_and_display_changes_invalidate_queued_work_and_cap_minimum() {
        let frame = FrameEpoch { epoch: 3, monitor: 1, dpi: 144, work: [-1280, 0, 0, 688] };
        assert_eq!(frame.minimum(), (1280, 688));
        assert!(frame != FrameEpoch { monitor: 2, ..frame });
        assert!(frame != FrameEpoch { dpi: 96, ..frame });
        assert!(frame != FrameEpoch { work: [0, 0, 1920, 1040], ..frame });
    }

    #[test]
    fn queued_watchdog_cannot_undo_a_user_resize_or_a_later_maximize() {
        assert!(still_current(4, 4, true, true));
        assert!(!still_current(4, 5, true, false));
        assert!(!still_current(4, 5, true, true));
        assert!(!still_current(4, 4, true, false));
        assert!(!still_current(4, 4, false, true));
    }

    #[test]
    fn manual_resize_uses_main_window_logical_minimum_at_monitor_scale() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let main = config["app"]["windows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|w| w["label"] == "main")
            .unwrap();
        assert_eq!(
            minimum(1.0),
            (
                main["minWidth"].as_i64().unwrap() as i32,
                main["minHeight"].as_i64().unwrap() as i32
            )
        );
        assert_eq!(minimum(1.0), (900, 600));
        assert_eq!(minimum(1.25), (1125, 750));
        assert_eq!(minimum(1.5), (1350, 900));
    }
}
