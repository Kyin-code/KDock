//! One immutable full-resolution acquisition per channel. Never serialize raw samples to the model.
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex,
};

struct Trace {
    id: u64,
    channel: u8,
    y: Vec<f64>,
    dt: f64,
    origin: f64,
}
static NEXT: AtomicU64 = AtomicU64::new(1);
static LAST: Mutex<[Option<Arc<Trace>>; 4]> = Mutex::new([None, None, None, None]);

pub fn remember(channel: u8, y: Vec<f64>, dt: f64, origin: f64) -> u64 {
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    LAST.lock().unwrap_or_else(|e| e.into_inner())[channel as usize - 1] = Some(Arc::new(Trace {
        id,
        channel,
        y,
        dt,
        origin,
    }));
    id
}

fn analyze(t: &Trace, start: usize, count: usize, bins: usize) -> Result<Value, String> {
    let end = start.saturating_add(count).min(t.y.len());
    if start >= end {
        return Err("Empty sample interval".into());
    }
    let y = &t.y[start..end];
    let mut min = 0;
    let mut max = 0;
    let mut sum = 0.;
    let mut power = 0.;
    for (i, &v) in y.iter().enumerate() {
        if !v.is_finite() {
            return Err("Invalid sample".into());
        }
        if v < y[min] {
            min = i
        }
        if v > y[max] {
            max = i
        }
        sum += v;
        power += v * v;
    }
    let n = y.len();
    let mean = sum / n as f64;
    // Schmitt thresholds avoid counting small excursions near the mean as periods.
    let band = (y[max] - y[min]) * 0.05;
    let mut low = false;
    let (mut first, mut last, mut edges) = (0, 0, 0usize);
    for (i, &v) in y.iter().enumerate() {
        if v < mean - band {
            low = true
        }
        if low && v > mean + band {
            if edges == 0 {
                first = i
            }
            last = i;
            edges += 1;
            low = false;
        }
    }
    let hz = if t.dt > 0. && edges >= 2 && last - first >= 8 * (edges - 1) {
        Some((edges - 1) as f64 / ((last - first) as f64 * t.dt))
    } else {
        None
    };
    let bins = bins.clamp(1, n);
    let envelope: Vec<_> = (0..bins)
        .map(|b| {
            let slice = &y[b * n / bins..(b + 1) * n / bins];
            let (lo, hi) = slice
                .iter()
                .fold((f64::INFINITY, f64::NEG_INFINITY), |(l, h), &v| {
                    (l.min(v), h.max(v))
                });
            [lo, hi]
        })
        .collect();
    Ok(
        json!({"capture":t.id,"channel":t.channel,"total":t.y.len(),"start":start,"count":n,
        "t0_s":t.origin+start as f64*t.dt,"dt_s":t.dt,"span_s":(n-1) as f64*t.dt,
        "min_v":y[min],"min_at":min+start,"max_v":y[max],"max_at":max+start,
        "mean_v":mean,"rms_v":(power/n as f64).sqrt(),"vpp":y[max]-y[min],"estimated_hz":hz,
        "rising_edges":edges,"envelope_v":envelope}),
    )
}

fn window(args: &Value, bins: usize) -> Result<Value, String> {
    let ch = args["channel"].as_u64().unwrap_or(1);
    if !(1..=4).contains(&ch) {
        return Err("CH1–CH4".into());
    }
    let t = LAST.lock().map_err(|_| "capture lock")?[ch as usize - 1]
        .clone()
        .ok_or("No capture · 请先读取该通道波形")?;
    if args["capture"].as_u64().is_some_and(|id| id != t.id) {
        return Err("Capture replaced · 采集已更新，请重新读取摘要".into());
    }
    analyze(
        &t,
        args["start"].as_u64().unwrap_or(0) as usize,
        args["count"].as_u64().unwrap_or(u64::MAX) as usize,
        bins,
    )
}

pub fn report(args: &Value) -> Result<Value, String> {
    window(
        args,
        args["bins"].as_u64().unwrap_or(16).clamp(1, 32) as usize,
    )
}

#[tauri::command]
pub fn inspector_wave(webview: tauri::Webview, args: Value) -> Result<Value, String> {
    if webview.label() != "main" {
        return Err("Main window only".into());
    }
    window(&args, 384)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn spike_is_preserved_before_decimation_and_in_subwindow() {
        let mut y = vec![0.; 120000];
        y[95873] = 8.;
        y[95874] = -3.;
        let id = remember(4, y, 1e-6, -0.06);
        let v = report(&json!({"channel":4,"capture":id,"bins":100000})).unwrap();
        assert_eq!(v["max_at"], 95873);
        assert_eq!(v["envelope_v"].as_array().unwrap().len(), 32);
        assert!(v["envelope_v"]
            .as_array()
            .unwrap()
            .contains(&json!([-3., 8.])));
        assert!(v.to_string().len() < 2048);
        let part = report(&json!({"channel":4,"start":95872,"count":4})).unwrap();
        assert_eq!(part["min_at"], 95874);
        assert_eq!(part["mean_v"], 1.25);
        assert!(report(&json!({"channel":4,"start":120000})).is_err());
        assert!(report(&json!({"channel":4,"capture":id+1})).is_err());
    }
    #[test]
    fn frequency_uses_original_timebase() {
        let t = Trace {
            id: 0,
            channel: 1,
            y: (0..10000)
                .map(|i| if i % 100 < 50 { -1. } else { 1. })
                .collect(),
            dt: 0.00001,
            origin: 0.,
        };
        let v = analyze(&t, 0, 10000, 8).unwrap();
        assert!((v["estimated_hz"].as_f64().unwrap() - 1000.).abs() < 0.01);
        assert_eq!(v["rms_v"], 1.);
    }
}
