//! Local Windows OCR. File and clipboard requests share the same image checks.
use base64::Engine;
use image::ImageFormat;
use serde::{Deserialize, Serialize};
use std::io::{Cursor, Read, Write};
use std::path::Path;
use std::time::Instant;

pub(crate) const MAX_IMAGE: usize = 20 * 1024 * 1024;

pub(crate) mod clipboard;

#[derive(Debug, Serialize)]
pub struct OcrOutput {
    pub text: String,
    pub language: String,
    pub line_count: usize,
    pub elapsed_ms: u64,
}

fn language(lang: Option<&str>) -> Result<&str, String> {
    match lang.unwrap_or("auto") {
        v @ ("auto" | "zh" | "en") => Ok(v),
        _ => Err("OCR 语言仅支持 auto、zh 或 en".into()),
    }
}

pub(crate) fn read_limited(path: &Path, max: usize) -> Result<Vec<u8>, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("无法读取文件：{e}"))?;
    if !meta.is_file() {
        return Err("需要本地常规文件".into());
    }
    let too_large = || format!("文件超过 {} MiB 上限", max / 1024 / 1024);
    if meta.len() > max as u64 {
        return Err(too_large());
    }
    let mut data = Vec::new();
    std::fs::File::open(path)
        .and_then(|f| f.take(max as u64 + 1).read_to_end(&mut data))
        .map_err(|e| format!("读取文件失败：{e}"))?;
    if data.len() > max {
        return Err(too_large());
    }
    Ok(data)
}

fn format_for(ext: &str) -> Result<(ImageFormat, &'static str), String> {
    let ext = ext.strip_prefix('.').unwrap_or(ext);
    match ext.to_ascii_lowercase().as_str() {
        "png" => Ok((ImageFormat::Png, ".png")),
        "jpg" | "jpeg" => Ok((ImageFormat::Jpeg, ".jpg")),
        "webp" => Ok((ImageFormat::WebP, ".webp")),
        "gif" => Ok((ImageFormat::Gif, ".gif")),
        "bmp" => Ok((ImageFormat::Bmp, ".bmp")),
        _ => Err("请选择 PNG、JPEG、WebP、GIF 或 BMP 图片".into()),
    }
}

// A matching signature alone does not make a decodable image. Bound both
// the encoded size and the decoder's working set before accepting the file.
struct ValidatedImage {
    suffix: &'static str,
    size: (u32, u32),
}

fn validate_image(bytes: &[u8], ext: &str) -> Result<ValidatedImage, String> {
    if bytes.len() > MAX_IMAGE {
        return Err("图片超过 20 MiB 上限".into());
    }
    let (format, suffix) = format_for(ext)?;
    if image::guess_format(bytes).ok() != Some(format) {
        return Err("图片内容与扩展名不匹配".into());
    }
    let reader = || image::io::Reader::with_format(Cursor::new(bytes), format);
    let (w, h) = reader().into_dimensions().map_err(|_| "图片头损坏")?;
    if w == 0 || h == 0 || w.max(h) > 16_384 || u64::from(w) * u64::from(h) > 40_000_000 {
        return Err("图片尺寸过大或无效，请先缩小图片".into());
    }
    let mut decoder = reader();
    let mut limits = image::io::Limits::default();
    limits.max_alloc = Some(192 * 1024 * 1024);
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    decoder.limits(limits);
    let decoded = decoder
        .decode()
        .map_err(|_| "图片数据损坏或解码所需内存过大")?;
    Ok(ValidatedImage {
        suffix,
        size: (decoded.width(), decoded.height()),
    })
}

fn extension(path: &Path) -> Result<&str, String> {
    path.extension()
        .and_then(|v| v.to_str())
        .ok_or_else(|| "图片缺少扩展名".into())
}

pub(crate) fn check_file(path: &Path) -> Result<(u32, u32), String> {
    let ext = extension(path)?;
    format_for(ext)?;
    Ok(validate_image(&read_limited(path, MAX_IMAGE)?, ext)?.size)
}

pub(crate) fn decode_base64(data: &str) -> Result<Vec<u8>, String> {
    if data.len() > MAX_IMAGE.div_ceil(3) * 4 {
        return Err("图片超过 20 MiB 上限".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|_| "图片 Base64 格式无效")?;
    if bytes.len() > MAX_IMAGE {
        return Err("图片超过 20 MiB 上限".into());
    }
    Ok(bytes)
}

#[cfg(windows)]
const SCRIPT: &str = r#"
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$Path = $env:KDOCK_OCR_INPUT
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
function Await($op, [Type]$type) {
  $task = $asTaskGeneric.MakeGenericMethod($type).Invoke($null, @($op))
  $task.Wait()
  $task.Result
}
[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine,Windows.Media.Ocr,ContentType=WindowsRuntime] | Out-Null
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
if ($decoder.PixelWidth -gt [Windows.Media.Ocr.OcrEngine]::MaxImageDimension -or $decoder.PixelHeight -gt [Windows.Media.Ocr.OcrEngine]::MaxImageDimension) {
  throw "Image exceeds Windows OCR dimensions"
}
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$requested = $env:KDOCK_OCR_LANG
$available = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
$zh = $available | Where-Object { $_.LanguageTag -like "zh*" } | Select-Object -First 1
$en = $available | Where-Object { $_.LanguageTag -like "en*" } | Select-Object -First 1
$selected = if ($requested -eq "en") { $en } else { $zh }
if ($selected) {
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($selected)
} elseif ($requested -eq "auto") {
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
} else {
  throw "Requested Windows OCR language pack unavailable"
}
if (-not $engine) { throw "Windows OCR language pack unavailable" }
$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
if ($requested -eq "auto" -and $zh -and $en -and $result.Text -notmatch '[\u3400-\u9fff]') {
  $fallback = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($en)
  if ($fallback) {
    $second = Await ($fallback.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    if ($second.Text) { $engine = $fallback; $result = $second }
  }
}
$lines = @($result.Lines | ForEach-Object { $_.Text -replace '(?<=[\u3400-\u9fff]) +(?=[\u3400-\u9fff])','' })
[pscustomobject]@{ text=($lines -join [Environment]::NewLine); language=$engine.RecognizerLanguage.LanguageTag } | ConvertTo-Json -Compress
"#;

fn normalize(raw: &str, started: Instant) -> Result<OcrOutput, String> {
    #[derive(Deserialize)]
    struct Recognition {
        text: String,
        language: String,
    }
    let result: Recognition = serde_json::from_str(raw.trim_start_matches('\u{feff}').trim())
        .map_err(|_| "系统 OCR 返回的数据格式无效")?;
    let text = result.text.replace("\r\n", "\n");
    Ok(OcrOutput {
        line_count: text.lines().count(),
        text,
        language: result.language,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

fn recognize(path: &Path, lang: &str, stop: impl Fn() -> bool) -> Result<String, String> {
    #[cfg(not(windows))]
    {
        let _ = (path, lang, stop);
        Err("OCR 目前只在 Windows 上可用".into())
    }
    #[cfg(windows)]
    {
        let mut command = std::process::Command::new("powershell.exe");
        command
            .env("KDOCK_OCR_INPUT", path)
            .env("KDOCK_OCR_LANG", lang)
            .args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT]);
        crate::device_command::run(
            &mut command,
            "Windows OCR",
            std::time::Duration::from_secs(60),
            4 * 1024 * 1024,
            None,
            stop,
        )
        .map(|output| output.stdout)
        .map_err(|e| {
            if e.contains("language pack unavailable") {
                format!(
                    "未安装所需的 Windows OCR 语言包（{lang}），请在系统语言设置中安装文字识别功能"
                )
            } else if e.contains("exceeds Windows OCR dimensions") {
                "图片尺寸超过系统 OCR 限制，请缩小后重试".to_string()
            } else {
                e
            }
        })
    }
}

fn with_image<T>(
    bytes: &[u8],
    ext: &str,
    use_image: impl FnOnce(&Path) -> Result<T, String>,
) -> Result<T, String> {
    let suffix = validate_image(bytes, ext)?.suffix;
    let mut temp = tempfile::Builder::new()
        .prefix("kdock-ocr-")
        .suffix(suffix)
        .tempfile()
        .map_err(|e| format!("创建 OCR 临时文件失败：{e}"))?;
    temp.write_all(bytes)
        .and_then(|_| temp.flush())
        .map_err(|e| format!("暂存 OCR 图片失败：{e}"))?;
    // Close the writer so WinRT can reopen it, retain the cleanup guard.
    let path = temp.into_temp_path();
    use_image(&path)
}

fn run(
    bytes: &[u8],
    ext: &str,
    lang: Option<&str>,
    stop: impl Fn() -> bool,
) -> Result<OcrOutput, String> {
    let started = Instant::now();
    let lang = language(lang)?;
    if stop() {
        return Err("用户已停止 OCR".into());
    }
    let raw = with_image(bytes, ext, |path| recognize(path, lang, stop))?;
    normalize(&raw, started)
}

pub fn ocr_image_bytes(bytes: &[u8], ext: &str, lang: Option<&str>) -> Result<OcrOutput, String> {
    run(bytes, ext, lang, || false)
}

pub(crate) fn recognize_path(
    path: &Path,
    lang: Option<&str>,
    stop: impl Fn() -> bool,
) -> Result<OcrOutput, String> {
    if stop() { return Err("OCR 已取消".into()); }
    let ext = extension(path)?;
    format_for(ext)?;
    run(&read_limited(path, MAX_IMAGE)?, ext, lang, stop)
}

/// Compatibility for existing material and screenshot commands.
pub fn ocr_image(path: &Path) -> Result<String, String> {
    ocr_image_with_stop(path, || false)
}

pub(crate) fn ocr_image_with_stop(path: &Path, stop: impl Fn() -> bool) -> Result<String, String> {
    let result = recognize_path(path, None, stop)?;
    Ok(if result.text.trim().is_empty() {
        "（OCR 没有识别出文字）".into()
    } else {
        result.text
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png() -> Vec<u8> {
        let mut data = Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(2, 2)
            .write_to(&mut data, ImageFormat::Png)
            .unwrap();
        data.into_inner()
    }

    #[test]
    fn cancelled_path_returns_before_touching_the_image() {
        let err = recognize_path(Path::new("unreachable.invalid"), None, || true).err().unwrap();
        assert!(err.contains("取消"));
    }

    #[test]
    fn image_checks_reject_mismatch_incomplete_pixels_and_over_limit() {
        let bytes = png();
        assert!(validate_image(&bytes, ".PNG").is_ok());
        for ext in ["jpg", "../png", "svg", ""] {
            assert!(validate_image(&bytes, ext).is_err());
        }
        assert!(validate_image(&bytes[..12], "png").is_err());
        assert!(validate_image(b"pretend image", "png").is_err());
        assert!(validate_image(&vec![0; MAX_IMAGE + 1], "png").is_err());
        assert!(decode_base64("not base64").is_err());
        assert_eq!(
            decode_base64(&base64::engine::general_purpose::STANDARD.encode(&bytes)).unwrap(),
            bytes
        );
    }

    #[test]
    fn ocr_temp_image_removed_on_success_error_and_early_stop() {
        for fail in [false, true] {
            let mut seen = std::path::PathBuf::new();
            let data = png();
            let result = with_image(&data, "png", |path| {
                seen = path.to_owned();
                assert_eq!(std::fs::read(path).unwrap(), data);
                if fail {
                    Err("cancelled".into())
                } else {
                    Ok(())
                }
            });
            assert_eq!(result.is_err(), fail);
            assert!(!seen.exists());
        }
        assert!(run(&png(), "png", None, || true).is_err());
    }

    #[test]
    fn ocr_language_selection_and_line_counts_are_explicit() {
        assert_eq!(language(None).unwrap(), "auto");
        for lang in ["auto", "zh", "en"] {
            assert_eq!(language(Some(lang)).unwrap(), lang);
        }
        for lang in ["", "zh-CN", "en;exit"] {
            assert!(language(Some(lang)).is_err());
        }
        for (text, count) in [("", 0), ("你好\r\nworld", 2)] {
            let mock = serde_json::json!({"text":text,"language":"zh-Hans-CN"});
            let result = normalize(&mock.to_string(), Instant::now()).unwrap();
            assert_eq!(result.line_count, count);
            assert_eq!(result.language, "zh-Hans-CN");
            assert_eq!(result.text, text.replace("\r\n", "\n"));
        }
    }
}

#[cfg(all(test, windows))]
#[test]
#[ignore = "requires Windows OCR language packs and a scan fixture"]
fn scan_fixture() {
    let path = std::env::var_os("KDOCK_TEST_SCAN").expect("KDOCK_TEST_SCAN");
    let text = ocr_image(Path::new(&path)).unwrap();
    assert!(text.contains("KDock"), "missing test marker");
    assert!(
        text.contains("图片") || text.contains("附件"),
        "missing CJK"
    );
}
