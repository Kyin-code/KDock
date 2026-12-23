//! Native visual feedback. Only the canvas goes through the WebView.
//! Parsing, image checks and session-owned output stay on the Rust side.
mod summary;

use super::{stop_requested, store, tools::ToolCtx};
use crate::ocr;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tauri::Manager;

const MAX_JSON: usize = 10 * 1024 * 1024;
const NATIVE: &str = "kdock-visual-feedback-1";
const SCHEMAS: &[&str] = &[
    NATIVE,
    "feedback-minimal-2",
    "feedback-minimal-3",
    "feedback-minimal-4",
    "feedback-v1",
    "feedback-v2",
    "video-feedback-1",
];

fn local(path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        if let Some(Component::Prefix(p)) = path.components().next() {
            return matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
                && !path
                    .components()
                    .skip(1)
                    .any(|part| part.as_os_str().to_string_lossy().contains(':'));
        }
    }
    !path.to_string_lossy().starts_with("//")
}

pub(super) fn status() -> String {
    let exe = if cfg!(windows) {
        "edithere-cli.exe"
    } else {
        "edithere-cli"
    };
    let cli = std::env::var_os("PATH").and_then(|paths| {
        std::env::split_paths(&paths)
            .filter(|p| p.is_absolute() && local(p))
            .map(|dir| dir.join(exe))
            .find(|file| file.is_file())
    });
    json!({"builtin":true,"mode":"kdock-native","cli_available":cli.is_some(),
           "cli_path":cli.as_ref().map(|p|p.to_string_lossy()),"supported_schemas":SCHEMAS})
    .to_string()
}

fn workspace_file(root: &Path, requested: &str) -> Result<PathBuf, String> {
    let path = Path::new(requested.trim());
    if !local(path)
        || !local(root)
        || path
            .components()
            .any(|p| p == std::path::Component::ParentDir)
    {
        return Err("只接受本地工作区文件".into());
    }
    let root = root.canonicalize().map_err(|_| "无法访问当前工作区")?;
    let path = store::resolve_read_path(&root, requested)?
        .canonicalize()
        .map_err(|_| "无法访问目标文件")?;
    if !path.starts_with(root) || !path.is_file() {
        return Err("请选择工作区内的常规文件".into());
    }
    Ok(path)
}

pub(super) fn ocr_read(ctx: &ToolCtx, args: &Value) -> Result<String, String> {
    let path = workspace_file(&ctx.workspace, args["path"].as_str().ok_or("缺少图片路径")?)?;
    let result = ocr::recognize_path(&path, args["lang"].as_str(), stop_requested)?;
    serde_json::to_string(&result).map_err(|e| e.to_string())
}

fn parse(bytes: &[u8]) -> Result<Value, String> {
    if bytes.len() > MAX_JSON {
        return Err("反馈 JSON 超过 10 MiB".into());
    }
    let v: Value = serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes))
        .map_err(|_| "无法解析反馈 JSON")?;
    if v["cancelled"] == true || v["canceled"] == true || v["ok"] == false {
        return Err("标注未完成或已取消".into());
    }
    Ok(v)
}

fn prefix(session: &str) -> Result<String, String> {
    if session.is_empty() {
        return Err("缺少标注会话".into());
    }
    Ok(format!(
        "kdock_feedback_{:x}_",
        Sha256::digest(session.as_bytes())
    ))
}

fn save(
    dir: &Path,
    session: &str,
    feedback: &Value,
    check: impl Fn() -> Result<(), String>,
) -> Result<PathBuf, String> {
    let prefix = prefix(session)?;
    let bytes = serde_json::to_vec(feedback).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_JSON {
        return Err("标注结果超过 10 MiB".into());
    }
    // Reuse the unique staging basename and publish only after the last
    // stop/permission check. A collision cannot replace another artifact.
    let staged = crate::atomic_file::stage(&dir.join("feedback.json"), &bytes)?;
    let unique = staged
        .path()
        .file_name()
        .ok_or("无法生成标注文件名")?
        .to_string_lossy();
    let path = dir.join(format!("{prefix}{unique}.json"));
    check()?;
    staged
        .persist_noclobber(&path)
        .map_err(|e| format!("保存标注失败：{}", e.error))?;
    Ok(path)
}

struct CanvasRequest {
    args: Value,
    // Keep decoded dimensions locally, independent of frontend input.
    sizes: Vec<(u32, u32)>,
}

fn payload(
    root: &Path,
    args: &Value,
    check: impl Fn() -> Result<(), String>,
) -> Result<CanvasRequest, String> {
    let files = match (args.get("image_path"), args["images"].as_array()) {
        (Some(file), None) => std::slice::from_ref(file),
        (None, Some(files)) if (1..=16).contains(&files.len()) => files.as_slice(),
        _ => return Err("请提供 1 至 16 张图片".into()),
    };
    let mut images = Vec::with_capacity(files.len());
    let mut sizes = Vec::with_capacity(files.len());
    for file in files {
        check()?;
        let path = workspace_file(root, file.as_str().ok_or("图片路径无效")?)?;
        sizes.push(ocr::check_file(&path)?);
        images.push(
            path.to_str()
                .ok_or("图片路径不是有效的 Unicode")?
                .to_owned(),
        );
    }
    Ok(CanvasRequest {
        args: json!({"images":images,"title":args["title"].as_str().unwrap_or("图片标注"),
                  "prompt":args["prompt"].as_str().unwrap_or_default(),
                  "timeout_s":args["timeout_s"].as_u64().unwrap_or(300)}),
        sizes,
    })
}

fn finish_reply(
    request: &CanvasRequest,
    raw: &str,
    secrets: &super::redact::Secrets,
    publish: impl FnOnce(&Value) -> Result<PathBuf, String>,
) -> Result<String, String> {
    let feedback = parse(raw.as_bytes())?;
    summary::validate_reply(&feedback, request)?;
    let safe = secrets.args("edithere_annotate", &feedback);
    let mut brief = summary::summarize(&safe)?;
    brief["artifact_path"] = json!(publish(&safe)?);
    Ok(brief.to_string())
}

pub(super) fn annotate(
    ctx: &ToolCtx,
    args: &Value,
    recheck: impl Fn() -> Result<(), String>,
) -> Result<String, String> {
    let request = payload(&ctx.workspace, args, || {
        if stop_requested() {
            Err("用户已停止标注".into())
        } else {
            Ok(())
        }
    })?;
    recheck()?;
    let raw = (ctx.host)(
        "edithere_annotate",
        &request.args,
        request.args["timeout_s"].as_u64().unwrap_or(300) * 1000,
    )?;
    recheck()?;
    finish_reply(&request, &raw, ctx.secrets, |safe| {
        save(
            &store::tool_output_dir(ctx.app)?,
            ctx.session,
            safe,
            recheck,
        )
    })
}

fn owned(dir: &Path, session: &str, file: &Path) -> Result<PathBuf, String> {
    let name = file
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("无效的标注文件名")?;
    let dir = dir.canonicalize().map_err(|_| "无法访问标注目录")?;
    if !name.starts_with(&prefix(session)?) || file != dir.join(name) || !file.is_file() {
        return Err("只能读取当前会话的标注产物".into());
    }
    Ok(file.to_owned())
}

pub(super) fn export(ctx: &ToolCtx, args: &Value) -> Result<String, String> {
    let requested = args["path"].as_str().ok_or("缺少反馈路径")?.trim();
    if !local(Path::new(requested)) || !local(&ctx.workspace) {
        return Err("仅支持本地反馈文件".into());
    }
    let path = store::resolve_read_path(&ctx.workspace, requested)?
        .canonicalize()
        .map_err(|_| "无法读取反馈文件")?;
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
    {
        return Err("请选择 JSON 反馈文件".into());
    }
    let file = if path
        .file_name()
        .is_some_and(|name| name.to_string_lossy().starts_with("kdock_feedback_"))
    {
        // Read only an existing output directory. In particular, do not
        // initialize a new one if the preference changed after annotation.
        let default = ctx
            .app
            .path()
            .app_data_dir()
            .map_err(|e| e.to_string())?
            .join("agent")
            .join("tool-output");
        let configured = crate::preferred_output_dir(ctx.app).map(|p| p.join("agent-tool-output"));
        configured
            .into_iter()
            .chain([default])
            .filter(|dir| local(dir))
            .find_map(|dir| owned(&dir, ctx.session, &path).ok())
            .ok_or("只能读取当前会话的标注产物")?
    } else {
        workspace_file(&ctx.workspace, requested)?
    };
    let feedback = parse(&ocr::read_limited(&file, MAX_JSON)?)?;
    Ok(summary::summarize(&feedback)?.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn native_status_and_workspace_image_payload_need_no_external_cli() {
        let s: Value = serde_json::from_str(&status()).unwrap();
        assert_eq!(s["builtin"], true);
        assert_eq!(s["mode"], "kdock-native");
        assert_eq!(s["supported_schemas"], json!(SCHEMAS));
        assert_eq!(s["cli_available"], s["cli_path"].is_string());
        let tmp = tempdir().unwrap();
        let root = tmp.path().join("ws");
        std::fs::create_dir(&root).unwrap();
        let file = root.join("样例.png");
        image::RgbImage::new(4, 3).save(&file).unwrap();
        let escaped = tmp.path().join("outside.png");
        std::fs::copy(&file, &escaped).unwrap();
        assert!(workspace_file(&root, "../outside.png").is_err());
        assert!(workspace_file(&root, escaped.to_str().unwrap()).is_err());
        assert!(workspace_file(&root, ".").is_err());
        let args = json!({"image_path":"样例.png","timeout_s":5});
        let req = payload(&root, &args, || Ok(())).unwrap();
        assert_eq!(req.args["images"], json!([file.canonicalize().unwrap()]));
        assert_eq!(req.args["timeout_s"], 5);
        assert_eq!(req.sizes, [(4, 3)]);
        assert!(payload(&root, &args, || Err("停止".into())).is_err());
        assert!(payload(&root, &json!({"images":[file,"missing.png"]}), || Ok(())).is_err());
        std::fs::write(&file, b"bad").unwrap();
        assert!(payload(&root, &args, || Ok(())).is_err());
    }

    #[test]
    fn cancelled_oversize_and_inconsistent_replies_are_rejected() {
        assert!(parse(br#"{"cancelled":true}"#).is_err());
        assert!(parse(&vec![b' '; MAX_JSON + 1]).is_err());
        let tmp = tempdir().unwrap();
        let large = tmp.path().join("large.json");
        std::fs::File::create(&large)
            .unwrap()
            .set_len(MAX_JSON as u64 + 1)
            .unwrap();
        assert!(ocr::read_limited(&large, MAX_JSON).is_err());
        let mut v = json!({"schemaVersion":NATIVE,"images":[{"path":"a","width":24,"height":30,
            "annotations":[{"id":1,"type":"arrow","x":2,"y":3,"x2":3,"y2":29,"comment":"指向这里"}]}],"comment":""});
        let req = CanvasRequest {
            args: json!({"images":["a"]}),
            sizes: vec![(24, 30)],
        };
        assert!(summary::validate_reply(&v, &req).is_ok());
        assert_eq!(summary::summarize(&v).unwrap()["annotation_count"], 1);
        v["images"][0]["path"] = json!("b");
        assert!(summary::validate_reply(&v, &req).is_err());
        v["images"][0]["path"] = json!("a");
        v["schemaVersion"] = json!("feedback-v1");
        assert!(summary::validate_reply(&v, &req).is_err());
    }

    #[test]
    fn native_validation_accepts_last_pixel_and_rejects_inconsistent_artifacts_before_save() {
        let ws = tempdir().unwrap();
        let out = tempdir().unwrap();
        for (name, w, h) in [("a.png", 4, 3), ("b.png", 8, 1)] {
            image::RgbImage::new(w, h)
                .save(ws.path().join(name))
                .unwrap();
        }
        let request = payload(ws.path(), &json!({"images":["a.png","b.png"]}), || Ok(())).unwrap();
        let mut v = json!({"schemaVersion":NATIVE,"comment":"","images":[
            {"path":request.args["images"][0],"width":4,"height":3,"annotations":[
                {"id":1,"type":"point","x":3,"y":2,"x2":3,"y2":2,"comment":""},
                {"id":2,"type":"rect","x":3,"y":2,"x2":0,"y2":0,"comment":"整图"}]},
            {"path":request.args["images"][1],"width":8,"height":1,"annotations":[
                {"id":3,"type":"arrow","x":0,"y":0,"x2":7,"y2":0,"comment":"水平"}]}]});
        let accept = |data: &Value| {
            finish_reply(&request, &data.to_string(), &Default::default(), |safe| {
                save(out.path(), "a", safe, || Ok(()))
            })
        };
        let brief: Value = serde_json::from_str(&accept(&v).unwrap()).unwrap();
        assert_eq!(brief["annotation_count"], 3);
        let artifact = PathBuf::from(brief["artifact_path"].as_str().unwrap());
        assert_eq!(parse(&std::fs::read(artifact).unwrap()).unwrap(), v);
        for (pointer, bad) in [
            ("/images/0/width", json!(5)),
            ("/images/1/height", json!(2)),
            ("/images/0/annotations/0/x", json!(4)),
            ("/images/0/annotations/0/y", json!(3)),
            ("/images/0/annotations/0/x2", json!(2)),
            ("/images/0/annotations/0/y", json!(-1)),
            ("/images/0/annotations/1/x", json!(1.5)),
            ("/images/0/annotations/1/x2", json!(4)),
            ("/images/0/annotations/1/y2", json!(3)),
            ("/images/0/annotations/1/x2", json!(3)),
            ("/images/0/annotations/1/y2", json!(2)),
            ("/images/1/annotations/0/x2", json!(0)),
            ("/images/1/annotations/0/id", json!(1)),
            ("/images/0/annotations/1/id", json!(1)),
            ("/images/0/annotations/0/id", json!(0)),
            ("/images/0/annotations/0/id", json!(201)),
            ("/images/1/annotations/0/comment", json!("字".repeat(1001))),
            ("/comment", json!("字".repeat(4001))),
        ] {
            let mut candidate = v.clone();
            *candidate.pointer_mut(pointer).unwrap() = bad;
            assert!(accept(&candidate).is_err(), "accepted {pointer}");
        }
        for key in ["id", "type", "x", "y", "x2", "y2", "comment"] {
            let mut candidate = v.clone();
            candidate["images"][0]["annotations"][0]
                .as_object_mut()
                .unwrap()
                .remove(key);
            assert!(accept(&candidate).is_err(), "missing {key}");
        }
        v.as_object_mut().unwrap().remove("comment");
        assert!(accept(&v).is_err());
        assert_eq!(std::fs::read_dir(out.path()).unwrap().count(), 1);
    }

    #[test]
    fn staging_cancel_leaves_no_file_and_artifacts_are_session_owned() {
        let tmp = tempdir().unwrap();
        let dir = tmp.path();
        let v = json!({"schemaVersion":NATIVE,"images":[{"path":"x","width":20,"height":30,"annotations":[]}],"comment":"整体通过"});
        assert!(save(dir, "a", &v, || Err("拒绝".into())).is_err());
        assert_eq!(std::fs::read_dir(dir).unwrap().count(), 0);
        let path = save(dir, "a", &v, || Ok(()))
            .unwrap()
            .canonicalize()
            .unwrap();
        assert!(owned(dir, "b", &path).is_err());
        let file = owned(dir, "a", &path).unwrap();
        let reread = parse(&ocr::read_limited(&file, MAX_JSON).unwrap()).unwrap();
        assert_eq!(reread, v);
        assert_eq!(summary::summarize(&reread).unwrap()["comment"], "整体通过");
    }
}
