//! Attachment transfer, single-turn vision consent and isolated report compilation.
use super::{store, workspace_of};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};
use tauri::{ipc::Response, AppHandle};

const LIMIT: usize = 24 * 1024 * 1024;

#[derive(serde::Deserialize)]
pub struct VisionInput {
    endpoint: String,
    model: String,
    images: Vec<String>,
}

impl VisionInput {
    pub fn check(self, provider: &store::Provider) -> Result<Vec<String>, String> {
        if !provider.supports_vision
            || self.endpoint != provider.endpoint
            || self.model != provider.model
        {
            return Err("视觉模型配置有变化或未启用，请重新确认接收方".into());
        }
        if self.images.is_empty() || self.images.len() > 4 {
            return Err("一次可发送 1–4 张图片".into());
        }
        for image in &self.images {
            let data = image
                .strip_prefix("data:image/jpeg;base64,")
                .ok_or("Expected JPEG")?;
            if data.len() > 4_194_304
                || !STANDARD
                    .decode(data)
                    .map_err(err)?
                    .starts_with(&[255, 216, 255])
            {
                return Err("Invalid or oversized image".into());
            }
        }
        Ok(self.images)
    }
}

pub fn add_vision(messages: &mut [Value], text: &str, images: &[String]) {
    if images.is_empty() {
        return;
    }
    if let Some(msg) = messages
        .iter_mut()
        .rev()
        .find(|m| m["role"] == "user" && m["content"] == text)
    {
        let mut parts = vec![json!({"type":"text","text":text})];
        for url in images {
            parts.push(json!({"type":"image_url","image_url":{"url":url}}));
        }
        msg["content"] = Value::Array(parts);
    }
}

pub fn anthropic_block(part: &Value) -> Option<Value> {
    match part["type"].as_str()? {
        "text" => Some(part.clone()),
        "image_url" => {
            let data = part["image_url"]["url"]
                .as_str()?
                .strip_prefix("data:image/jpeg;base64,")?;
            Some(
                json!({"type":"image","source":{"type":"base64","media_type":"image/jpeg","data":data}}),
            )
        }
        _ => None,
    }
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

pub(super) fn attach(ws: &Path, name: &str, data: &[u8]) -> Result<String, String> {
    if data.len() > LIMIT {
        return Err("Attachment exceeds 24 MiB".into());
    }
    let safe = name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || ".-_".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect::<String>();
    let safe = safe.trim_matches('.');
    if safe.is_empty() || safe.len() > 200 {
        return Err("Invalid attachment name".into());
    }
    fs::create_dir_all(ws).map_err(err)?;
    let root = store::resolve_in_workspace(ws, ".kdock-attachments")?;
    fs::create_dir_all(&root).map_err(err)?;
    let root = store::resolve_in_workspace(ws, ".kdock-attachments")?;
    let dir = tempfile::Builder::new()
        .prefix("a-")
        .tempdir_in(&root)
        .map_err(err)?;
    let rel = format!(
        ".kdock-attachments/{}/f-{safe}",
        dir.path().file_name().unwrap().to_string_lossy()
    );
    let file = store::resolve_in_workspace(ws, &rel)?;
    fs::File::create_new(file)
        .and_then(|mut f| f.write_all(data))
        .map_err(err)?;
    let _ = dir.keep();
    Ok(rel)
}

#[tauri::command]
pub async fn agent_attach(
    app: AppHandle,
    session_id: String,
    name: String,
    encoded: String,
) -> Result<String, String> {
    if encoded.len() > LIMIT * 4 / 3 {
        return Err("Attachment exceeds 24 MiB".into());
    }
    if store::session_meta_of(&app, &session_id).is_none() {
        return Err("Unknown session".into());
    }
    attach(
        &workspace_of(&app, &session_id),
        &name,
        &STANDARD.decode(encoded).map_err(err)?,
    )
}

pub(super) fn document_path(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "pdf" | "docx" | "xlsx" | "pptx"
    )
}

pub(super) fn bounded(path: &Path) -> Result<Vec<u8>, String> {
    let file = fs::File::open(path).map_err(err)?;
    let meta = file.metadata().map_err(err)?;
    if !meta.is_file() || meta.len() > LIMIT as u64 {
        return Err("Expected a file up to 24 MiB".into());
    }
    let mut bytes = Vec::new();
    file.take((LIMIT + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(err)?;
    if bytes.len() > LIMIT {
        return Err("File exceeds 24 MiB".into());
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn agent_document(
    app: AppHandle,
    session_id: String,
    path: String,
) -> Result<Response, String> {
    let ws = workspace_of(&app, &session_id);
    let p = store::resolve_read_path(&ws, &path)?;
    if !document_path(&p) && !path.starts_with(".kdock-attachments/") {
        return Err("Unsupported document".into());
    }
    Ok(Response::new(bounded(&p)?))
}

#[tauri::command]
pub async fn agent_page_ocr(encoded: String) -> Result<String, String> {
    if encoded.len() > 12_000_000 {
        return Err("OCR image too large".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let tmp = tempfile::tempdir().map_err(err)?;
        let file = tmp.path().join("page.png");
        let data = STANDARD.decode(encoded).map_err(err)?;
        if !data.starts_with(b"\x89PNG\r\n\x1a\n") {
            return Err("Expected PNG".into());
        }
        fs::write(&file, data).map_err(err)?;
        crate::ocr::ocr_image(&file)
    })
    .await
    .map_err(err)?
}

// Tectonic's Windows CLI queries Known Folders before opening a bundle.
// A report is a restricted data format. Only the validated subset below is
// compiled, never arbitrary model-supplied TeX, packages, file paths or macros.
const TEMPLATE: &str = include_str!("../../../src/agent-template.tex");

fn validate_tex(s: &str) -> Result<(), String> {
    if s.len() > 512 * 1024
        || s.contains("^^")
        || s.contains('\0')
        || s.contains('\r') && s.replace("\r\n", "\n").contains('\r')
    {
        return Err("Unsupported TeX input or file over 512 KiB.".into());
    }
    const SAFE: &str = "maketitle title author date today centering noindent par newline newpage pagebreak smallskip medskip bigskip hfill vfill hrule linewidth textwidth columnwidth textheight linebreak quad qquad enspace indent normalfont small large Large LARGE huge Huge normalsize footnotesize tiny scriptsize bfseries itshape sffamily ttfamily textbf textit texttt textrm textsf textnormal emph underline section subsection subsubsection paragraph item caption label ref pageref hline cline multicolumn raggedright raggedleft fbox mbox framebox rule footnote dots ldots cdots vdots ddots frac dfrac tfrac binom sqrt sum prod int iint oint lim limits infinity infty approx sim simeq equiv neq ne le leq ge geq pm mp times div cdot ast star circ bullet degree partial nabla forall exists neg cap cup in notin subset supset subseteq supseteq to mapsto leftarrow rightarrow leftrightarrow Rightarrow Leftarrow Leftrightarrow implies iff gets perp propto emptyset angle left right big Big bigg Bigg langle rangle lvert rvert lVert rVert vert Vert sin cos tan arcsin arccos arctan log ln exp min max det gcd mod bmod pmod mathrm mathbf mathit mathsf mathcal mathbb mathop operatorname text displaystyle textstyle overline hat widehat tilde bar vec dot ddot underbrace overbrace boxed rm bf alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi pi rho sigma tau upsilon phi varphi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega LaTeX TeX";
    const ENV: &str = "document abstract center flushleft flushright enumerate itemize description quote quotation table table* tabular figure figure* equation equation* align align* aligned gather gather* matrix pmatrix bmatrix cases displaymath math";
    for (idx, line) in s.lines().enumerate() {
        if line.trim_start_matches([' ', '\t']).starts_with('%') {
            continue;
        }
        let bad = || {
            format!(
                "Unsupported TeX at line {}. Use the KDock template.",
                idx + 1
            )
        };
        if line.replace(r"\%", "").contains('%') {
            return Err(bad());
        }
        let mut rest = line;
        while let Some((_, after)) = rest.split_once('\\') {
            let n = after.bytes().take_while(u8::is_ascii_alphabetic).count();
            let cmd = &after[..n];
            rest = &after[n..];
            let group = |tail: &str| -> Result<usize, String> {
                if !tail.starts_with('{') {
                    return Err(bad());
                }
                Ok(tail.find('}').ok_or_else(bad)? + 1)
            };
            match cmd {
                "" => {
                    if !rest.starts_with([
                        '\\', '[', ']', '(', ')', '{', '}', '&', '_', '#', ',', ';', '!', ' ', ':',
                        '$', '|', '%',
                    ]) {
                        return Err(bad());
                    }
                    rest = &rest[1..];
                }
                "documentclass" | "usepackage" | "includegraphics" | "setmainfont" | "begin"
                | "end" | "vspace" | "hspace" => {
                    if rest.starts_with('[') {
                        let pos = rest.find(']').ok_or_else(bad)?;
                        let options = rest[1..pos]
                            .replace("\\linewidth", "linewidth")
                            .replace("\\textwidth", "textwidth");
                        if !options
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || ".,= -".contains(c))
                        {
                            return Err(bad());
                        }
                        rest = &rest[pos + 1..];
                    }
                    let len = group(rest)?;
                    let arg = &rest[1..len - 1];
                    let valid = match cmd {
                        "documentclass" => matches!(arg, "article" | "report"),
                        "usepackage" => arg.split(',').all(|s| {
                            matches!(
                                s.trim(),
                                "fontspec"
                                    | "geometry"
                                    | "xcolor"
                                    | "graphicx"
                                    | "amsmath"
                                    | "amssymb"
                                    | "amsfonts"
                                    | "booktabs"
                            )
                        }),
                        "includegraphics" => arg == "figure.png",
                        "setmainfont" => matches!(
                            arg,
                            "Microsoft YaHei" | "SimSun" | "Arial" | "Times New Roman"
                        ),
                        "begin" | "end" => ENV.split_whitespace().any(|s| s == arg),
                        _ => arg
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || ". -".contains(c)),
                    };
                    if !valid {
                        return Err(bad());
                    }
                    rest = &rest[len..];
                }
                "XeTeXlinebreaklocale" if rest.trim() == r#""zh""# => (),
                "toprule" | "midrule" | "bottomrule" => (),
                _ if SAFE.split_whitespace().any(|s| s == cmd) => (),
                _ => return Err(bad()),
            }
        }
    }
    Ok(())
}

fn compile(source: &str, figure: Option<&str>, initialize: bool) -> Result<Vec<u8>, String> {
    #[cfg(windows)]
    use std::os::windows::process::CommandExt;
    use std::{
        process::{Command, Stdio},
        time::{Duration, Instant},
    };
    // Network dependency setup only sees the fixed, bundled example.
    let source = if initialize { TEMPLATE } else { source };
    validate_tex(source)?;
    let tmp = tempfile::Builder::new()
        .prefix("kdock-tex-")
        .tempdir()
        .map_err(err)?;
    let dir = tmp.path();
    let engine = std::env::var_os("KDOCK_TECTONIC")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
                .filter(|p| p.is_absolute())
                .map(|p| p.join("tectonic.exe"))
                .find(|p| p.is_file())
        })
        .filter(|p| p.is_absolute() && p.is_file())
        .ok_or("Install Tectonic on PATH or set KDOCK_TECTONIC")?;
    fs::write(dir.join("report.tex"), source).map_err(err)?;
    if let Some(s) = figure.filter(|_| !initialize) {
        if s.len() > 16_000_000 {
            return Err("Figure too large".into());
        }
        let bytes = STANDARD.decode(s).map_err(err)?;
        if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            return Err("Expected PNG".into());
        }
        fs::write(dir.join("figure.png"), bytes).map_err(err)?;
    }
    let log = dir.join("build.log");
    let stderr = fs::File::create(&log).map_err(err)?;
    let mut cmd = Command::new(engine);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd.current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(stderr)
        .arg("--untrusted");
    if !initialize {
        cmd.arg("--only-cached");
    }
    cmd.arg("report.tex");
    let mut child = crate::process_guard::spawn(&mut cmd).map_err(err)?;
    let deadline = Instant::now() + Duration::from_secs(if initialize { 300 } else { 60 });
    loop {
        if let Some(status) = child.try_wait().map_err(err)? {
            if status.success() {
                break;
            }
            let msg = fs::read_to_string(&log).unwrap_or_default();
            return Err(format!(
                "Tectonic {status}\n{}",
                msg.chars()
                    .rev()
                    .take(4000)
                    .collect::<String>()
                    .chars()
                    .rev()
                    .collect::<String>()
            ));
        }
        if Instant::now() > deadline
            || fs::metadata(&log)
                .map(|m| m.len() > 4_000_000)
                .unwrap_or(false)
        {
            crate::process_guard::terminate_tree(&mut child);
            let _ = child.wait();
            return Err("Tectonic timeout or log limit exceeded".into());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let bytes = bounded(&dir.join("report.pdf"))?;
    if !bytes.starts_with(b"%PDF-") {
        return Err("No PDF output".into());
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn agent_latex(
    source: String,
    figure: Option<String>,
    initialize: Option<bool>,
) -> Result<Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        compile(&source, figure.as_deref(), initialize.unwrap_or(false)).map(Response::new)
    })
    .await
    .map_err(err)?
}

#[test]
fn validates_report_format() {
    validate_tex(TEMPLATE).unwrap();
    for not_allowed in [
        r"\input{secret}",
        r"\write18{abc}",
        r"\includegraphics{../file.png}",
        r"\usepackage{shellesc}",
        r"\csname input\endcsname",
        r"\begin{filecontents}",
        r"^^5cinput",
    ] {
        assert!(validate_tex(not_allowed).is_err(), "{not_allowed}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn homonyms_are_exclusive() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("a.txt"), "original").unwrap();
        let a = attach(root, "a.txt", b"1").unwrap();
        let b = attach(root, "a.txt", b"2").unwrap();
        assert_ne!(a, b);
        assert_eq!(fs::read(root.join(a)).unwrap(), b"1");
        assert_eq!(fs::read(root.join(b)).unwrap(), b"2");
        assert_eq!(fs::read(root.join("a.txt")).unwrap(), b"original");
        assert!(!attach(root, "../a.txt", b"3").unwrap().contains("../"));
    }
    #[test]
    fn consent_is_provider_bound() {
        let mut p: store::Provider = serde_json::from_value(
            json!({"id":"demo","name":"demo","endpoint":"local","model":"a"}),
        )
        .unwrap();
        let make = || VisionInput {
            endpoint: "local".into(),
            model: "a".into(),
            images: vec!["data:image/jpeg;base64,/9j/".into()],
        };
        assert!(make().check(&p).is_err());
        p.supports_vision = true;
        let mut messages = vec![
            json!({"role":"user","content":"older"}),
            json!({"role":"user","content":"new"}),
        ];
        add_vision(&mut messages, "new", &make().check(&p).unwrap());
        assert_eq!(messages[0]["content"], "older");
        assert_eq!(messages[1]["content"][1]["type"], "image_url");
        let (_, blocks) = super::super::anthropic::to_anthropic_messages(&messages);
        assert_eq!(blocks[0]["content"][2]["source"]["data"], "/9j/");
        p.endpoint = "changed".into();
        assert!(make().check(&p).is_err());
    }
    #[test]
    #[ignore = "local Tectonic and primed cache"]
    fn offline_tex() {
        let pdf=compile(r"\documentclass{article}\usepackage{fontspec,xcolor,geometry,graphicx}\setmainfont{Microsoft YaHei}\begin{document}中文 $V=IR$\end{document}",None,false).unwrap();
        assert!(pdf.starts_with(b"%PDF-"));
        let template = compile(TEMPLATE, None, false).unwrap();
        assert!(template.starts_with(b"%PDF-"));
        let source = TEMPLATE.replace(
            r"\end{document}",
            r"\includegraphics[width=0.8\linewidth]{figure.png}\end{document}",
        );
        let fig = STANDARD.encode(include_bytes!("../../icons/icon.png"));
        assert!(compile(&source, Some(&fig), false)
            .unwrap()
            .starts_with(b"%PDF-"));
    }
}

// Scan in fixed-size buffers, including BOM-tagged UTF-16, without keeping
// the prefix or a potentially huge line in memory.
pub(super) fn read_lines(
    path: &Path,
    start: u64,
    end: u64,
    max: usize,
) -> Result<(Vec<u8>, u64, bool), String> {
    use std::io::{BufRead, BufReader};
    if end < start {
        return Err("end_line < start_line".into());
    }
    let mut input = BufReader::new(fs::File::open(path).map_err(err)?);
    let initial = input.fill_buf().map_err(err)?;
    let bom = initial
        .get(..2)
        .filter(|v| *v == [255, 254] || *v == [254, 255])
        .map(|s| s.to_vec());
    let mut output = Vec::new();
    let mut line = 1;
    let mut previous = 0;
    let mut position = 0usize;
    let mut clipped = false;
    loop {
        if super::stop_requested() {
            return Err("Stopped".into());
        }
        let block = input.fill_buf().map_err(err)?;
        if block.is_empty() {
            break;
        }
        for &b in block {
            if line >= start {
                if output.len() >= max {
                    clipped = true;
                    break;
                }
                if output.is_empty() && start > 1 {
                    if let Some(v) = &bom {
                        output.extend(v);
                    }
                }
                output.push(b);
            }
            let newline = match &bom {
                Some(v) if v[0] == 255 => position % 2 == 1 && previous == 10 && b == 0,
                Some(_) => position % 2 == 1 && previous == 0 && b == 10,
                None => b == 10,
            };
            position += 1;
            previous = b;
            if newline {
                line += 1;
                if line > end {
                    break;
                }
            }
        }
        if clipped || line > end {
            break;
        }
        let len = block.len();
        input.consume(len);
    }
    if clipped && bom.is_none() {
        if let Err(e) = std::str::from_utf8(&output) {
            if e.error_len().is_none() {
                output.truncate(e.valid_up_to());
            }
        }
    }
    Ok((output, line, clipped))
}

#[test]
fn lines_beyond_prefix() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("log");
    fs::write(&file, "中文\n".repeat(300000) + "tail\nextra").unwrap();
    assert_eq!(read_lines(&file, 300001, 300001, 32).unwrap().0, b"tail\n");
    fs::write(&file, [0xff, 0xfe, b'A', 0, 10, 0, b'B', 0]).unwrap();
    assert_eq!(read_lines(&file, 2, 2, 32).unwrap().0, [255, 254, b'B', 0]);
}
