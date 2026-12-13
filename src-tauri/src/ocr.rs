//! Windows 自带 OCR（Windows.Media.Ocr）的薄封装。
//!
//! 不引入 Tesseract/本地模型：Win10/11 已经带 OCR 引擎和语言包，缺语言包时返回
//! 一句能看懂的错。只做“把 PNG 里的文字读出来”，图片理解仍交给视觉模型。

use std::path::Path;
use std::process::Command;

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
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$zh = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | Where-Object { $_.LanguageTag -like "zh-*" } | Select-Object -First 1
$engine = if ($zh) { [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($zh) } else { [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
if (-not $engine) { throw "No Windows OCR language pack is available" }
$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
if ($zh -and $result.Text -notmatch '[\u3400-\u9fff]') {
  $fallback = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if ($fallback) { $result = Await ($fallback.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult]) }
}
$result.Text -replace '(?<=[\u3400-\u9fff]) +(?=[\u3400-\u9fff])',''
"#;

/// 对一张本地图片跑 Windows OCR
pub fn ocr_image(path: &Path) -> Result<String, String> {
    #[cfg(not(windows))]
    {
        let _ = path;
        return Err("OCR 目前只在 Windows 上可用".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = Command::new("powershell.exe");
        cmd.env("KDOCK_OCR_INPUT", path).args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            SCRIPT,
        ]);
        cmd.creation_flags(0x0800_0000);
        let out = cmd
            .output()
            .map_err(|e| format!("启动 Windows OCR 失败: {e}"))?;
        let text = crate::shell::decode(&out.stdout).trim().to_string();
        if !out.status.success() {
            let err = crate::shell::decode(&out.stderr).trim().to_string();
            return Err(format!(
                "Windows OCR 失败（退出码 {:?}）：{}",
                out.status.code(),
                if err.is_empty() { &text } else { &err }
            ));
        }
        if text.is_empty() {
            Ok("（OCR 没有识别出文字）".into())
        } else {
            Ok(text)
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
