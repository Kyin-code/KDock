//! Read one native clipboard snapshot per explicit paste request.
//! No clipboard polling or content-based suppression of a later user paste.
use super::{validate_image, MAX_IMAGE};
use base64::Engine;
use image::{ImageEncoder, RgbaImage};
use serde::Serialize;
use std::io::Write;

const MAX_DIB: usize = 64 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClipboardImage {
    request_id: String,
    data_base64: Option<String>,
}

#[derive(Clone, Copy)]
enum Format {
    Png,
    DibV5,
    Dib,
}

struct Output(Vec<u8>);

impl Write for Output {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if buf.len() > MAX_IMAGE - self.0.len() {
            return Err(std::io::Error::other("图片超过 20 MiB 上限"));
        }
        self.0.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn word(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap())
}

// Packed BITMAPINFOHEADER/V4/V5 in CF_DIB has no BITMAPFILEHEADER.
// Accept only uncompressed BGR/BGRA or the corresponding explicit byte masks.
fn dib_png(bytes: &[u8]) -> Result<Vec<u8>, String> {
    if !(40..=MAX_DIB).contains(&bytes.len()) {
        return Err("DIB 数据截断或过大".into());
    }
    let header = word(bytes, 0) as usize;
    if !matches!(header, 40 | 52 | 56 | 108 | 124) || bytes.len() < header {
        return Err("不支持的 DIB 头".into());
    }
    let width = word(bytes, 4);
    let signed_height = word(bytes, 8) as i32;
    let height = signed_height.unsigned_abs();
    if width == 0
        || height == 0
        || width.max(height) > 16_384
        || u64::from(width) * u64::from(height) > 40_000_000
    {
        return Err("DIB 尺寸无效".into());
    }
    let planes_bits = word(bytes, 12);
    let depth = planes_bits >> 16;
    let compression = word(bytes, 16);
    if planes_bits & 0xffff != 1
        || !matches!(depth, 24 | 32)
        || !(compression == 0 || (depth == 32 && matches!(compression, 3 | 6)))
        || word(bytes, 32) != 0
        || (header == 124 && (word(bytes, 112) != 0 || word(bytes, 116) != 0))
    {
        return Err("不支持的 DIB 编码".into());
    }
    let mut offset = header;
    let mut alpha = false;
    if matches!(compression, 3 | 6) {
        if header == 40 {
            offset += if compression == 6 { 16 } else { 12 };
        }
        if bytes.len() < offset
            || word(bytes, 40) != 0xff0000
            || word(bytes, 44) != 0xff00
            || word(bytes, 48) != 0xff
        {
            return Err("不支持的 DIB 颜色掩码".into());
        }
        alpha = (header >= 56 || offset == 56) && word(bytes, 52) == 0xff000000;
        if compression == 6 && !alpha { return Err("不支持的 DIB 透明度掩码".into()); }
    }
    // The dimension bounds above also bound every offset on 32-bit targets.
    let channels = (depth / 8) as usize;
    let stride = (width as usize * channels).next_multiple_of(4);
    let pixels = bytes
        .get(offset..offset + stride * height as usize)
        .ok_or("DIB 像素截断")?;
    // Some Windows screenshot producers declare an alpha mask but leave
    // the reserved byte at zero throughout an otherwise opaque bitmap.
    let alpha = alpha && pixels.chunks_exact(4).any(|p| p[3] != 0);
    let rgba = RgbaImage::from_fn(width, height, |x, y| {
        let row = if signed_height < 0 { y } else { height - 1 - y };
        let i = row as usize * stride + x as usize * channels;
        image::Rgba([
            pixels[i + 2],
            pixels[i + 1],
            pixels[i],
            if alpha { pixels[i + 3] } else { 255 },
        ])
    });
    let mut png = Output(Vec::new());
    image::codecs::png::PngEncoder::new(&mut png)
        .write_image(rgba.as_raw(), width, height, image::ColorType::Rgba8)
        .map_err(|_| "剪贴板 PNG 编码失败或超过 20 MiB")?;
    Ok(png.0)
}

// GlobalSize reports the allocation, including any padding. Keep only the
// actual PNG stream through IEND, never unrelated bytes after that chunk.
fn png_stream(mut bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    if bytes.len() > MAX_IMAGE || !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("剪贴板 PNG 格式无效或过大".into());
    }
    let mut offset = 8;
    while let Some(header) = bytes.get(offset..offset + 8) {
        let size = u32::from_be_bytes(header[..4].try_into().unwrap()) as usize;
        let end = offset
            .checked_add(12)
            .and_then(|n| n.checked_add(size))
            .filter(|n| *n <= bytes.len())
            .ok_or("PNG 数据截断")?;
        if &header[4..] == b"IEND" && size == 0 {
            bytes.truncate(end);
            validate_image(&bytes, "png")?;
            return Ok(bytes);
        }
        offset = end;
    }
    Err("PNG 缺少结束块".into())
}

fn select_image(
    request_id: String,
    mut get: impl FnMut(Format) -> Result<Option<Vec<u8>>, String>,
) -> Result<ClipboardImage, String> {
    let mut error = None;
    for format in [Format::Png, Format::DibV5, Format::Dib] {
        let result = get(format).and_then(|data| match data {
            None => Ok(None),
            Some(bytes) if matches!(format, Format::Png) => png_stream(bytes).map(Some),
            Some(bytes) => dib_png(&bytes).map(Some),
        });
        match result {
            Ok(Some(bytes)) => {
                return Ok(ClipboardImage {
                    request_id,
                    data_base64: Some(base64::engine::general_purpose::STANDARD.encode(bytes)),
                })
            }
            Ok(None) => (),
            Err(e) => error = Some(e),
        }
    }
    if let Some(e) = error {
        return Err(format!("{e}。请重新截图粘贴，或保存为 PNG 后选择图片导入"));
    }
    Ok(ClipboardImage {
        request_id,
        data_base64: None,
    })
}

#[cfg(windows)]
mod native {
    use super::*;

    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(owner: isize) -> i32;
        fn CloseClipboard() -> i32;
        fn RegisterClipboardFormatW(name: *const u16) -> u32;
        fn IsClipboardFormatAvailable(format: u32) -> i32;
        fn GetClipboardData(format: u32) -> isize;
        fn GetClipboardSequenceNumber() -> u32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalSize(handle: isize) -> usize;
        fn GlobalLock(handle: isize) -> *const u8;
        fn GlobalUnlock(handle: isize) -> i32;
    }

    struct Clipboard;
    impl Drop for Clipboard {
        fn drop(&mut self) {
            unsafe { CloseClipboard() };
        }
    }

    struct Locked(isize);
    impl Drop for Locked {
        fn drop(&mut self) {
            unsafe { GlobalUnlock(self.0) };
        }
    }

    // Copy under the clipboard lock, release before decoding. Never combine
    // formats from different clipboard contents when trying a fallback.
    pub(super) fn read(request_id: String) -> Result<ClipboardImage, String> {
        let png = unsafe { RegisterClipboardFormatW([80, 78, 71, 0].as_ptr()) };
        let mut sequence = None;
        select_image(request_id, |format| {
            let (id, limit) = match format {
                Format::Png => (png, MAX_IMAGE),
                Format::DibV5 => (17, MAX_DIB),
                Format::Dib => (8, MAX_DIB),
            };
            unsafe {
                // The snipping tool may still own the clipboard during a paste.
                let mut opened = false;
                for attempt in 0..4 {
                    if OpenClipboard(0) != 0 { opened = true; break; }
                    if attempt != 3 { std::thread::sleep(std::time::Duration::from_millis(15)); }
                }
                if !opened { return Err("剪贴板正被占用，请重试".into()); }
                let _clipboard = Clipboard;
                let current = GetClipboardSequenceNumber();
                if *sequence.get_or_insert(current) != current {
                    return Err("剪贴板已改变，请重新粘贴".into());
                }
                if id == 0 || IsClipboardFormatAvailable(id) == 0 {
                    return Ok(None);
                }
                let handle = GetClipboardData(id);
                if handle == 0 {
                    return Err("无法取得剪贴板图片".into());
                }
                let size = GlobalSize(handle);
                if size == 0 || size > limit {
                    return Err("剪贴板图片大小无效或超限".into());
                }
                let ptr = GlobalLock(handle);
                if ptr.is_null() {
                    return Err("无法读取剪贴板图片".into());
                }
                let _locked = Locked(handle);
                Ok(Some(std::slice::from_raw_parts(ptr, size).to_vec()))
            }
        })
    }
}

#[tauri::command]
pub(crate) async fn ocr_clipboard_image(
    window: tauri::WebviewWindow,
    request_id: String,
) -> Result<ClipboardImage, String> {
    if window.label() != "main" || request_id.trim().is_empty() || request_id.len() > 128 {
        return Err("无效的粘贴请求".into());
    }
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || native::read(request_id))
            .await
            .map_err(|_| "剪贴板任务中断".to_string())?
    }
    #[cfg(not(windows))]
    Err("当前平台不支持原生剪贴板图片".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dib(header: usize, height: i32, depth: u16) -> Vec<u8> {
        let mut data = vec![0; header];
        data[..4].copy_from_slice(&(header as u32).to_le_bytes());
        data[4..8].copy_from_slice(&1u32.to_le_bytes());
        data[8..12].copy_from_slice(&height.to_le_bytes());
        data[12] = 1;
        data[14..16].copy_from_slice(&depth.to_le_bytes());
        data.extend([0, 0, 255, 128, 255, 0, 0, 0]);
        data
    }

    #[test]
    fn orientation_padding_and_alpha_mask() {
        let png = dib_png(&dib(40, 2, 24)).unwrap();
        let im = image::load_from_memory(&png).unwrap().into_rgba8();
        assert_eq!(im.get_pixel(0, 0).0, [0, 0, 255, 255]);
        let mut v5 = dib(124, -2, 32);
        v5[16] = 3;
        for i in [42, 45, 48, 55] {
            v5[i] = 255;
        }
        let png = dib_png(&v5).unwrap();
        let im = image::load_from_memory(&png).unwrap().into_rgba8();
        assert_eq!(im.get_pixel(0, 0).0, [255, 0, 0, 128]);
    }

    #[test]
    fn bad_image_no_image_and_limits() {
        assert!(select_image("a".into(), |_| Ok(None))
            .unwrap()
            .data_base64
            .is_none());
        assert!(select_image("b".into(), |_| Ok(Some(vec![1, 2]))).is_err());
        assert!(select_image("c".into(), |_| Err("occupied".into())).is_err());
        for h in [0, 20_000, i32::MIN, 4] {
            assert!(dib_png(&dib(40, h, 24)).is_err());
        }
        let mut huge = dib(40, 10_000, 32);
        huge[4..8].copy_from_slice(&10_000u32.to_le_bytes());
        assert!(dib_png(&huge).is_err());
        assert!(dib_png(&dib(40, 2, 16)).is_err());
    }

    #[test]
    fn windows_screenshot_formats_fall_back_to_decodable_opaque_png() {
        let mut v5 = dib(124, -2, 32);
        v5[16] = 3;
        for i in [42, 45, 48, 55] { v5[i] = 255; }
        v5[127] = 0;
        for (n, data) in [v5, dib(40, -2, 24), dib(40, -2, 32)].into_iter().enumerate() {
            let out = select_image(format!("p{n}"), |fmt| match fmt {
                Format::Png => Ok(Some(b"bad png".to_vec())),
                Format::DibV5 if n == 0 => Ok(Some(data.clone())),
                Format::DibV5 => Ok(Some(vec![0; 8])),
                Format::Dib => { assert_ne!(n, 0); Ok(Some(data.clone())) }
            }).unwrap();
            let bytes = base64::engine::general_purpose::STANDARD.decode(out.data_base64.unwrap()).unwrap();
            validate_image(&bytes, "png").unwrap();
            let rgba = image::load_from_memory(&bytes).unwrap().into_rgba8();
            assert_eq!(rgba.dimensions(), (1, 2));
            assert_eq!(rgba.get_pixel(0, 0).0, [255, 0, 0, 255]);
            assert_eq!(rgba.get_pixel(0, 1).0, [0, 0, 255, 255]);
        }
        for bad in [false, true] {
            let result = select_image("failure".into(), |_| {
                if bad { Ok(Some(vec![0; 9])) } else { Err("剪贴板正被占用".into()) }
            });
            assert!(result.err().unwrap().contains("选择图片"));
        }
    }

    #[test]
    fn one_format_per_request_repeated_pastes_keep_distinct_ids() {
        let png = dib_png(&dib(40, 2, 24)).unwrap();
        let mut padded = png.clone();
        padded.extend([4, 3, 2, 1]);
        assert_eq!(png_stream(padded).unwrap(), png);
        assert!(png_stream(png[..png.len() - 4].to_vec()).is_err());
        for id in ["paste-1", "paste-2"] {
            let mut reads = 0;
            let response = select_image(id.into(), |fmt| {
                reads += 1;
                assert!(matches!(fmt, Format::Png));
                Ok(Some(png.clone()))
            })
            .unwrap();
            assert_eq!(reads, 1);
            let json = serde_json::to_value(response).unwrap();
            assert_eq!(json["requestId"], id);
            assert_eq!(
                json["dataBase64"],
                base64::engine::general_purpose::STANDARD.encode(&png)
            );
        }
        let fallback = select_image("paste-3".into(), |fmt| match fmt {
            Format::Png => Ok(Some(vec![0])),
            Format::DibV5 => Ok(Some(dib(124, -2, 32))),
            Format::Dib => panic!("DIBV5 was already accepted"),
        })
        .unwrap();
        assert!(fallback.data_base64.is_some());
    }
}
