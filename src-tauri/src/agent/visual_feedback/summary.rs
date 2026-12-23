//! Summaries use a small allow-list. Never follow paths or embed media from
//! imported feedback. Video exports may also contain a flattened object list.
use super::{NATIVE, SCHEMAS};
use serde_json::{json, Value};

fn schema(v: &Value) -> Result<&'static str, String> {
    let raw = v
        .get("schemaVersion")
        .or_else(|| v.get("schema"))
        .or_else(|| v.get("version"))
        .ok_or("缺少反馈格式标识")?;
    let name = match raw.as_str() {
        Some("1" | "1.0" | "1.0.0" | "1.1.0" | "v1") => "feedback-v1",
        Some("2" | "2.0" | "2.0.0" | "v2") => "feedback-v2",
        Some(s) => s,
        None if raw == 1 => "feedback-v1",
        None if raw == 2 => "feedback-v2",
        _ => return Err("反馈格式标识无效".into()),
    };
    SCHEMAS
        .iter()
        .copied()
        .find(|s| *s == name)
        .ok_or_else(|| "不支持的反馈格式".into())
}

pub(super) fn validate_reply(v: &Value, request: &super::CanvasRequest) -> Result<(), String> {
    if v["schemaVersion"] != NATIVE {
        return Err("画布返回了错误的反馈版本".into());
    }
    let images = v["images"].as_array().ok_or("画布结果缺少图片")?;
    let paths = request.args["images"].as_array().ok_or("请求缺少图片")?;
    if images.len() != paths.len() || images.len() != request.sizes.len() {
        return Err("画布图片数量与请求不符".into());
    }
    for ((image, path), &(w, h)) in images.iter().zip(paths).zip(&request.sizes) {
        if image["path"] != *path || image["width"] != w || image["height"] != h {
            return Err("画布图片路径或尺寸与已解码的原图不符".into());
        }
    }
    Ok(())
}

fn native_items<'a>(
    image: &'a Value,
    ids: &mut std::collections::HashSet<u64>,
) -> Result<&'a [Value], String> {
    if !image["path"].as_str().is_some_and(|p| !p.trim().is_empty()) {
        return Err("缺少标注图片路径".into());
    }
    let dimension = |key: &str| {
        image[key]
            .as_u64()
            .filter(|n| (1..=16384).contains(n))
            .ok_or("标注图片尺寸无效")
    };
    let (w, h) = (dimension("width")?, dimension("height")?);
    if w * h > 40_000_000 {
        return Err("标注图片像素数超限".into());
    }
    let items = image["annotations"].as_array().ok_or("缺少 annotations")?;
    for a in items {
        let id = a["id"]
            .as_u64()
            .filter(|i| (1..=200).contains(i))
            .ok_or("标注 id 无效")?;
        if !ids.insert(id) {
            return Err("标注 id 重复".into());
        }
        if !a["comment"]
            .as_str()
            .is_some_and(|s| s.chars().count() <= 1000)
        {
            return Err("缺少标注说明或说明过长".into());
        }
        let pixel = |key: &str, limit: u64| {
            a[key]
                .as_u64()
                .filter(|&n| n < limit)
                .ok_or("标注必须使用图片内的整数像素坐标")
        };
        let start = (pixel("x", w)?, pixel("y", h)?);
        let end = (pixel("x2", w)?, pixel("y2", h)?);
        let valid = match a["type"].as_str() {
            Some("point") => start == end,
            Some("rect") => start.0 != end.0 && start.1 != end.1,
            Some("arrow") => start != end,
            _ => false,
        };
        if !valid {
            return Err("标注形状或端点无效".into());
        }
    }
    Ok(items)
}

fn clipped(s: &str) -> String {
    s.chars().take(120).collect()
}

fn note(v: &Value) -> Option<&str> {
    v.as_str().or_else(|| {
        ["comment", "text", "description", "note", "message"]
            .iter()
            .find_map(|&k| v[k].as_str())
    })
}

fn geometry(v: &Value) -> Value {
    let mut out = json!({});
    for k in [
        "x", "y", "x1", "y1", "x2", "y2", "width", "height", "dx", "dy",
    ] {
        if v[k].is_number() {
            out[k] = v[k].clone();
        }
    }
    out
}

#[derive(Default)]
struct Summary {
    total: usize,
    samples: Vec<Value>,
}

impl Summary {
    fn record(&mut self, object: &Value, annotation: &Value, source: &Value) {
        self.total += 1;
        if self.samples.len() >= 6 {
            return;
        }
        let mut entry = source.clone();
        if let Some(kind) = object["type"].as_str().or_else(|| object["kind"].as_str()) {
            entry["type"] = json!(clipped(kind));
        }
        if let Some(text) = note(annotation).or_else(|| note(object)) {
            entry["comment"] = json!(clipped(text));
        }
        let coords = geometry(object);
        if coords.as_object().is_some_and(|m| !m.is_empty()) {
            entry["bounds"] = coords;
        }
        for key in ["point", "source", "movement", "from", "to", "rect"] {
            let g = geometry(&object[key]);
            if g.as_object().is_some_and(|m| !m.is_empty()) {
                entry[key] = g;
            }
        }
        self.samples.push(entry);
    }

    fn collect(&mut self, items: &[Value], source: Value) -> Result<(), String> {
        for object in items {
            if !object.is_object() && !object.is_string() {
                return Err("反馈条目格式无效".into());
            }
            if let Some(notes) = object.get("annotations") {
                let notes = notes.as_array().ok_or("反馈批注格式无效")?;
                if !notes.is_empty() {
                    for a in notes {
                        if !a.is_object() && !a.is_string() {
                            return Err("批注格式无效".into());
                        }
                        self.record(object, a, &source);
                    }
                    continue;
                }
            }
            self.record(object, object, &source);
        }
        Ok(())
    }
}

fn items(v: &Value) -> Result<&[Value], String> {
    ["objects", "annotations", "changes", "items"]
        .iter()
        .find_map(|&k| v.get(k))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .ok_or_else(|| "缺少反馈条目列表".into())
}

pub(super) fn summarize(v: &Value) -> Result<Value, String> {
    let version = schema(v)?;
    let mut summary = Summary::default();
    let (mut image_count, mut frame_count) = (0, 0);
    if version == "video-feedback-1" {
        let frames = v["frames"].as_array().ok_or("缺少视频帧列表")?;
        frame_count = frames.len();
        for (i, frame) in frames.iter().enumerate() {
            let mut source = json!({"frame":i+1});
            if frame["timestampMs"].is_number() {
                source["timestampMs"] = frame["timestampMs"].clone();
            }
            summary.collect(items(frame.get("feedback").unwrap_or(frame))?, source)?;
        }
    } else if version == NATIVE || v["images"].is_array() {
        let images = v["images"].as_array().ok_or("缺少图片列表")?;
        if version == NATIVE
            && (!(1..=16).contains(&images.len())
                || !v["comment"]
                    .as_str()
                    .is_some_and(|s| s.chars().count() <= 4000))
        {
            return Err("标注图片数量或总评无效".into());
        }
        image_count = images.len();
        let mut ids = std::collections::HashSet::new();
        for (i, image) in images.iter().enumerate() {
            let rows = if version == NATIVE {
                native_items(image, &mut ids)?
            } else {
                items(image)?
            };
            summary.collect(rows, json!({"image":i+1}))?;
        }
    } else {
        image_count = 1;
        summary.collect(items(v)?, json!({"image":1}))?;
    }
    Ok(
        json!({"schemaVersion":version,"image_count":image_count,"frame_count":frame_count,
        "annotation_count":summary.total,"truncated":summary.total>summary.samples.len(),
        "annotations":summary.samples,"comment":note(v).map(clipped).unwrap_or_default()}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_minimal_and_legacy_feedback_without_embedding_images() {
        for version in [
            "feedback-minimal-2",
            "feedback-minimal-3",
            "feedback-minimal-4",
        ] {
            let v = json!({"schemaVersion":version,"image":{"data":"do-not-return"},
                "objects":[{"kind":"region","source":{"x1":4,"y1":12,"x2":80,"y2":44},
                "movement":{"dx":5,"dy":0},"annotations":[{"number":1,"text":"移动"},"左对齐"]}]});
            let s = summarize(&v).unwrap();
            assert_eq!(s["annotation_count"], 2);
            assert_eq!(s["annotations"][0]["source"]["x2"], 80);
            assert_eq!(s["annotations"][1]["comment"], "左对齐");
            assert!(!s.to_string().contains("do-not-return"));
        }
        for version in ["feedback-v1", "feedback-v2", "1.0.0", "2.0.0"] {
            let v = json!({"schemaVersion":version,"changes":[{"type":"move","from":{"x":0},"to":{"x":3}}]});
            assert_eq!(summarize(&v).unwrap()["annotations"][0]["to"]["x"], 3);
        }
    }
    #[test]
    fn video_counts_each_annotation_once_and_bounds_unicode_samples() {
        let rows = vec![
            json!({"kind":"point","point":{"x":3,"y":2},"annotations":[{"text":"标".repeat(500)}]});
            9
        ];
        let v = json!({"schemaVersion":"video-feedback-1","objects":rows,
            "frames":[{"timestampMs":1234,"feedback":{"objects":rows}}]});
        let s = summarize(&v).unwrap();
        assert_eq!(s["frame_count"], 1);
        assert_eq!(s["annotation_count"], 9);
        assert_eq!(s["truncated"], true);
        assert_eq!(s["annotations"][0]["timestampMs"], 1234);
        assert_eq!(
            s["annotations"][0]["comment"]
                .as_str()
                .unwrap()
                .chars()
                .count(),
            120
        );
        assert!(summarize(&json!({"schemaVersion":"unknown","objects":[]})).is_err());
        assert!(summarize(&json!({"schemaVersion":"feedback-minimal-4"})).is_err());
        assert!(summarize(&json!({"schemaVersion":"video-feedback-1","frames":[{}]})).is_err());
    }
}
