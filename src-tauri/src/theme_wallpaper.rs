//! A wallpaper id names one normalized, app-owned file. Source paths and EXIF
//! are never persisted. No IPC operation accepts a destination path.
use base64::{engine::general_purpose::STANDARD, Engine as _};
use image::{DynamicImage, ImageFormat};
use serde::Serialize;
use std::{
    fs::{self, File},
    io::{BufReader, Cursor, Read},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, Manager};

const MAX_BYTES: usize = 20 * 1024 * 1024;
const MAX_SIDE: u32 = 8192;
const MAX_PIXELS: u64 = 24_000_000;
const INVALID: &str = "仅支持完整的静态 PNG、JPEG 或 WebP 图片";
const TOO_BIG: &str = "图片不得超过 20 MiB";
const BAD_PATH: &str = "主题图片路径无效或不可用";
const MISSING: &str = "找不到托管的主题图片";
const FOLDER: &str = "theme-wallpapers";

fn dimensions(w: u32, h: u32) -> Result<(u32, u32), String> {
    if w == 0 || h == 0 || w > MAX_SIDE || h > MAX_SIDE || u64::from(w) * u64::from(h) > MAX_PIXELS
    {
        return Err("图片单边不能超过 8192 像素，且总像素不能超过 2400 万".into());
    }
    Ok((w, h))
}

// Read only the inline SHORT in IFD0. Never follow arbitrary TIFF subdirectories.
fn orientation(exif: &[u8]) -> Option<u16> {
    let t = exif.strip_prefix(b"Exif\0\0").unwrap_or(exif);
    let le = match t.get(..4)? {
        b"II\x2a\0" => true,
        b"MM\0\x2a" => false,
        _ => return None,
    };
    let short = |b: &[u8]| {
        let a = [b[0], b[1]];
        if le {
            u16::from_le_bytes(a)
        } else {
            u16::from_be_bytes(a)
        }
    };
    let long = |b: &[u8]| {
        let a = [b[0], b[1], b[2], b[3]];
        if le {
            u32::from_le_bytes(a)
        } else {
            u32::from_be_bytes(a)
        }
    };
    let ifd = t.get(long(t.get(4..8)?) as usize..)?;
    let count = short(ifd.get(..2)?) as usize;
    for e in ifd[2..].chunks_exact(12).take(count) {
        if short(e) == 0x0112 && short(&e[2..]) == 3 && long(&e[4..]) == 1 {
            let v = short(&e[8..]);
            return (1..=8).contains(&v).then_some(v);
        }
    }
    None
}

fn orient(img: DynamicImage, direction: u16) -> DynamicImage {
    match direction {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => img.rotate90().fliph(),
        6 => img.rotate90(),
        7 => img.rotate90().flipv(),
        8 => img.rotate270(),
        _ => img,
    }
}

type Header = ((u32, u32), u16);

fn be(b: &[u8]) -> u32 {
    u32::from_be_bytes([b[0], b[1], b[2], b[3]])
}
fn le(b: &[u8]) -> u32 {
    u32::from_le_bytes([b[0], b[1], b[2], b[3]])
}

// Check container headers before creating a decoder. Some decoders (notably
// WebP) may already allocate a frame while querying their dimensions.
fn png_header(mut b: &[u8]) -> Result<Header, String> {
    b = b.strip_prefix(b"\x89PNG\r\n\x1a\n").ok_or(INVALID)?;
    let mut size = None;
    let mut direction = 1;
    let mut pixels = false;
    while b.len() >= 12 {
        let n = be(b) as usize;
        if n > b.len() - 12 || crc32fast::hash(&b[4..8 + n]) != be(&b[8 + n..]) {
            return Err(INVALID.into());
        }
        let data = &b[8..8 + n];
        match &b[4..8] {
            b"IHDR" if size.is_none() && n == 13 => {
                size = Some(dimensions(be(data), be(&data[4..]))?)
            }
            b"IHDR" | b"acTL" | b"fcTL" | b"fdAT" => return Err(INVALID.into()),
            _ if size.is_none() => return Err(INVALID.into()),
            b"eXIf" => direction = orientation(data).unwrap_or(1),
            b"IDAT" => pixels = true,
            b"IEND" if pixels && n == 0 && b.len() == 12 => {
                return Ok((size.ok_or(INVALID)?, direction))
            }
            b"IEND" => return Err(INVALID.into()),
            _ => {}
        }
        b = &b[n + 12..];
    }
    Err(INVALID.into())
}

fn jpeg_header(b: &[u8]) -> Result<Header, String> {
    let mut b = b.strip_prefix(b"\xff\xd8").ok_or(INVALID)?;
    let mut size = None;
    let mut direction = 1;
    let mut scanned = false;
    while !b.is_empty() {
        if scanned {
            let pos = b.iter().position(|&v| v == 0xff).ok_or(INVALID)?;
            b = &b[pos..];
        }
        b = b.strip_prefix(&[0xff]).ok_or(INVALID)?;
        while b.first() == Some(&0xff) {
            b = &b[1..];
        }
        let (&marker, rest) = b.split_first().ok_or(INVALID)?;
        b = rest;
        match marker {
            0xd9 if scanned && b.is_empty() => return Ok((size.ok_or(INVALID)?, direction)),
            0x00 | 0xd0..=0xd7 if scanned => continue,
            0xd8 | 0xd9 | 0x00 => return Err(INVALID.into()),
            _ => {}
        }
        if b.len() < 2 {
            return Err(INVALID.into());
        }
        let n = u16::from_be_bytes([b[0], b[1]]) as usize;
        let data = b.get(2..n).ok_or(INVALID)?;
        match marker {
            0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf => {
                if size.is_some() || data.len() < 6 {
                    return Err(INVALID.into());
                }
                let h = u16::from_be_bytes([data[1], data[2]]);
                let w = u16::from_be_bytes([data[3], data[4]]);
                size = Some(dimensions(w.into(), h.into())?);
            }
            0xe1 if data.starts_with(b"Exif\0\0") => direction = orientation(data).unwrap_or(1),
            0xda if size.is_some() => scanned = true,
            0xda | 0xdc => return Err(INVALID.into()),
            _ => {}
        }
        b = &b[n..];
    }
    Err(INVALID.into())
}

fn webp_header(b: &[u8]) -> Result<Header, String> {
    if !b.starts_with(b"RIFF")
        || b.get(8..12) != Some(b"WEBP")
        || le(&b[4..]) as usize != b.len() - 8
    {
        return Err(INVALID.into());
    }
    let mut rest = &b[12..];
    let mut canvas = None;
    let mut frame = None;
    let mut direction = 1;
    while rest.len() >= 8 {
        let n = le(&rest[4..]) as usize;
        if n > rest.len() - 8 {
            return Err(INVALID.into());
        }
        let data = &rest[8..8 + n];
        match &rest[..4] {
            b"VP8X" if rest.len() == b.len() - 12 && n == 10 && data[0] & 2 == 0 => {
                let side = |d: &[u8]| 1 + u32::from_le_bytes([d[0], d[1], d[2], 0]);
                canvas = Some(dimensions(side(&data[4..]), side(&data[7..]))?);
            }
            b"VP8L" if frame.is_none() && n >= 5 && data[0] == 0x2f => {
                let bits = le(&data[1..]);
                frame = Some(dimensions(
                    (bits & 0x3fff) + 1,
                    ((bits >> 14) & 0x3fff) + 1,
                )?);
            }
            b"VP8 " if frame.is_none() && n >= 10 && data[3..6] == [0x9d, 0x01, 0x2a] => {
                let side = |d: &[u8]| u32::from(u16::from_le_bytes([d[0], d[1]]) & 0x3fff);
                frame = Some(dimensions(side(&data[6..]), side(&data[8..]))?);
            }
            b"VP8X" | b"VP8L" | b"VP8 " | b"ANIM" | b"ANMF" => return Err(INVALID.into()),
            b"EXIF" => direction = orientation(data).unwrap_or(1),
            _ if canvas.is_none() && frame.is_none() => return Err(INVALID.into()),
            _ => {}
        }
        rest = rest.get(8 + n + (n & 1)..).ok_or(INVALID)?;
    }
    if !rest.is_empty() || (canvas.is_some() && canvas != frame) {
        return Err(INVALID.into());
    }
    Ok((frame.ok_or(INVALID)?, direction))
}

fn decode(bytes: &[u8]) -> Result<(DynamicImage, ImageFormat), String> {
    if bytes.len() > MAX_BYTES {
        return Err(TOO_BIG.into());
    }
    let format = image::guess_format(bytes).map_err(|_| INVALID)?;
    let ((width, height), direction) = match format {
        ImageFormat::Png => png_header(bytes)?,
        ImageFormat::Jpeg => jpeg_header(bytes)?,
        ImageFormat::WebP => webp_header(bytes)?,
        _ => return Err(INVALID.into()),
    };
    let mut decoder = image::io::Reader::with_format(Cursor::new(bytes), format);
    let mut limits = image::io::Limits::default();
    limits.max_image_width = Some(width);
    limits.max_image_height = Some(height);
    limits.max_alloc = Some(256 * 1024 * 1024);
    decoder.limits(limits);
    let img = decoder.decode().map_err(|_| INVALID)?;
    if (img.width(), img.height()) != (width, height) {
        return Err(INVALID.into());
    }
    Ok((orient(img, direction), format))
}

fn normalize(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let (img, format) = decode(bytes)?;
    let mut out = Vec::new();
    // Emit pixels only. Use lossless PNG for transparency, JPEG for photos.
    if format == ImageFormat::Jpeg || (format == ImageFormat::WebP && !img.color().has_alpha()) {
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 92)
            .encode_image(&img)
            .map_err(|_| INVALID)?;
    } else {
        img.write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
            .map_err(|_| INVALID)?;
    }
    if out.len() > MAX_BYTES {
        return Err("转换后图片超过 20 MiB，请缩小图片后重试".into());
    }
    Ok(out)
}

fn check_id(id: &str) -> Result<(), String> {
    if id.len() == 32
        && id
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    {
        Ok(())
    } else {
        Err("主题图片 ID 无效".into())
    }
}

fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Reject junctions and other reparse points as well as symbolic links.
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.is_symlink()
    }
}

fn regular(path: &Path) -> Result<Option<fs::Metadata>, String> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_file() && !is_link(&m) => Ok(Some(m)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        _ => Err(BAD_PATH.into()),
    }
}

// Do not expose a second hard link to an unrelated file as an owned copy.
fn open_managed(path: &Path) -> Result<File, String> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path).map_err(|_| BAD_PATH)?;
    let meta = file.metadata().map_err(|_| BAD_PATH)?;
    if !meta.is_file() || is_link(&meta) {
        return Err(BAD_PATH.into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        // SAFETY: file owns the handle during the call, and info is a writable POD.
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
            || info.nNumberOfLinks != 1
        {
            return Err(BAD_PATH.into());
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 {
            return Err(BAD_PATH.into());
        }
    }
    Ok(file)
}

fn read_image(path: &Path, managed: bool) -> Result<Vec<u8>, String> {
    let m = regular(path)?.ok_or(MISSING)?;
    if m.len() > MAX_BYTES as u64 {
        return Err(TOO_BIG.into());
    }
    let mut bytes = Vec::with_capacity(m.len() as usize);
    let file = if managed {
        open_managed(path)?
    } else {
        File::open(path).map_err(|_| BAD_PATH)?
    };
    file.take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| BAD_PATH)?;
    if bytes.len() > MAX_BYTES {
        return Err(TOO_BIG.into());
    }
    Ok(bytes)
}

fn source(path: Option<&str>, encoded: Option<&str>) -> Result<Vec<u8>, String> {
    match (path, encoded) {
        (Some(p), None) => {
            let path = Path::new(p);
            if !path.is_absolute() {
                return Err(BAD_PATH.into());
            }
            #[cfg(windows)]
            {
                use std::path::{Component, Prefix};
                let Some(Component::Prefix(prefix)) = path.components().next() else {
                    return Err(BAD_PATH.into());
                };
                let local = matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_));
                let stream = path.components().any(|part| {
                    matches!(part, Component::Normal(n) if n.to_string_lossy().contains(':'))
                });
                if !local || stream {
                    return Err(BAD_PATH.into());
                }
            }
            read_image(path, false)
        }
        (None, Some(s)) => {
            if s.len() > MAX_BYTES.div_ceil(3) * 4 {
                return Err(TOO_BIG.into());
            }
            let bytes = STANDARD.decode(s).map_err(|_| "图片 Base64 编码无效")?;
            if bytes.len() > MAX_BYTES {
                return Err(TOO_BIG.into());
            }
            Ok(bytes)
        }
        _ => Err("请选择本地图片或提供图片 Base64，且只能提供其一".into()),
    }
}

#[derive(Debug, Serialize)]
pub(crate) struct Info {
    id: String,
    mime: &'static str,
    width: u32,
    height: u32,
    size: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Wallpaper {
    #[serde(flatten)]
    info: Info,
    data_base64: String,
}

fn info(
    id: &str,
    reader: impl std::io::BufRead + std::io::Seek,
    size: usize,
) -> Result<Info, String> {
    let reader = image::io::Reader::new(reader)
        .with_guessed_format()
        .map_err(|_| INVALID)?;
    // Managed files are always PNG or JPEG. Never send arbitrary file data.
    let mime = match reader.format() {
        Some(ImageFormat::Png) => "image/png",
        Some(ImageFormat::Jpeg) => "image/jpeg",
        _ => return Err(INVALID.into()),
    };
    let (w, h) = reader.into_dimensions().map_err(|_| INVALID)?;
    let (width, height) = dimensions(w, h)?;
    Ok(Info {
        id: id.into(),
        mime,
        width,
        height,
        size,
    })
}

fn wallpaper(id: &str, bytes: &[u8]) -> Result<Wallpaper, String> {
    let info = info(id, Cursor::new(bytes), bytes.len())?;
    Ok(Wallpaper {
        info,
        data_base64: STANDARD.encode(bytes),
    })
}

struct Store(PathBuf);

impl Store {
    fn dir(&self, create: bool) -> Result<Option<PathBuf>, String> {
        let dir = self.0.join(FOLDER);
        for path in [&self.0, &dir] {
            if create {
                fs::create_dir_all(path).map_err(|_| BAD_PATH)?
            }
            match fs::symlink_metadata(path) {
                Ok(m) if m.is_dir() && !is_link(&m) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                _ => return Err(BAD_PATH.into()),
            }
        }
        let root = self.0.canonicalize().map_err(|_| BAD_PATH)?;
        let dir = dir.canonicalize().map_err(|_| BAD_PATH)?;
        if dir.parent() != Some(root.as_path()) {
            return Err(BAD_PATH.into());
        }
        Ok(Some(dir))
    }

    fn import(
        &self,
        path: Option<&str>,
        encoded: Option<&str>,
        replace: Option<&str>,
    ) -> Result<Wallpaper, String> {
        let id = match replace {
            Some(id) => {
                check_id(id)?;
                id.to_owned()
            }
            None => {
                let mut random = [0; 16];
                getrandom::fill(&mut random).map_err(|_| "生成主题图片 ID 失败")?;
                format!("{:032x}", u128::from_be_bytes(random))
            }
        };
        let bytes = normalize(&source(path, encoded)?)?;
        let result = wallpaper(&id, &bytes)?;
        let dir = self.dir(true)?.ok_or(BAD_PATH)?;
        let target = dir.join(format!("{id}.img"));
        if regular(&target)?.is_some() != replace.is_some() {
            return Err("托管图片状态已改变，请刷新后重试".into());
        }
        if replace.is_some() {
            open_managed(&target)?;
        }
        // All fallible processing is complete before publishing the new file.
        let tmp = crate::atomic_file::stage(&target, &bytes).map_err(|_| "暂存主题图片失败")?;
        if replace.is_some() {
            crate::atomic_file::commit(tmp, &target).map_err(|_| "替换主题图片失败")?;
        } else {
            tmp.persist_noclobber(&target)
                .map_err(|_| "保存主题图片失败")?;
        }
        Ok(result)
    }

    fn load(&self, id: &str) -> Result<Wallpaper, String> {
        check_id(id)?;
        let file = self.dir(false)?.ok_or(MISSING)?.join(format!("{id}.img"));
        let bytes = read_image(&file, true)?;
        // A corrupt copy should trigger the same fallback as a missing image.
        decode(&bytes)?;
        wallpaper(id, &bytes)
    }

    fn delete(&self, id: &str) -> Result<(), String> {
        check_id(id)?;
        let Some(dir) = self.dir(false)? else {
            return Ok(());
        };
        let file = dir.join(format!("{id}.img"));
        if regular(&file)?.is_some() {
            open_managed(&file)?;
            match fs::remove_file(&file) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err("删除主题图片失败".into()),
            }
        }
        Ok(())
    }

    fn list(&self) -> Result<Vec<Info>, String> {
        let Some(dir) = self.dir(false)? else {
            return Ok(Vec::new());
        };
        let mut result = Vec::new();
        for entry in fs::read_dir(&dir).map_err(|_| BAD_PATH)? {
            let entry = entry.map_err(|_| BAD_PATH)?;
            let name = entry.file_name();
            let Some(id) = name.to_str().and_then(|s| s.strip_suffix(".img")) else {
                continue;
            };
            if check_id(id).is_err() {
                continue;
            }
            let path = entry.path();
            let Ok(Some(meta)) = regular(&path) else {
                continue;
            };
            if meta.len() > MAX_BYTES as u64 {
                continue;
            }
            // Listing a gallery only needs headers, never decode all its pixels.
            if let Ok(file) = open_managed(&path) {
                if let Ok(item) = info(id, BufReader::new(file), meta.len() as usize) {
                    result.push(item)
                }
            }
        }
        result.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(result)
    }
}

// Keep image work off the UI thread. Serialize decoders to bound peak memory
// and make concurrent loads, replacements and deletes observe one snapshot.
async fn with_store<T: Send + 'static>(
    app: AppHandle,
    run: impl FnOnce(&Store) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    static LOCK: Mutex<()> = Mutex::new(());
    let root = app.path().app_data_dir().map_err(|_| BAD_PATH)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        run(&Store(root))
    })
    .await
    .map_err(|_| "处理主题图片失败")?
}

#[tauri::command]
pub(crate) async fn theme_wallpaper_import(
    app: AppHandle,
    path: Option<String>,
    data_base64: Option<String>,
    id: Option<String>,
) -> Result<Wallpaper, String> {
    with_store(app, move |store| {
        store.import(path.as_deref(), data_base64.as_deref(), id.as_deref())
    })
    .await
}
#[tauri::command]
pub(crate) async fn theme_wallpaper_load(app: AppHandle, id: String) -> Result<Wallpaper, String> {
    with_store(app, move |store| store.load(&id)).await
}
#[tauri::command]
pub(crate) async fn theme_wallpaper_delete(app: AppHandle, id: String) -> Result<(), String> {
    with_store(app, move |store| store.delete(&id)).await
}
#[tauri::command]
pub(crate) async fn theme_wallpaper_list(app: AppHandle) -> Result<Vec<Info>, String> {
    with_store(app, Store::list).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    fn sample(format: ImageFormat) -> Vec<u8> {
        let img = DynamicImage::ImageRgb8(image::RgbImage::from_fn(3, 2, |x, y| {
            image::Rgb([x as u8 * 80, y as u8 * 200, 50])
        }));
        let mut bytes = Vec::new();
        if format == ImageFormat::WebP {
            image::codecs::webp::WebPEncoder::new_lossless(&mut bytes)
                .encode(img.as_bytes(), 3, 2, image::ColorType::Rgb8)
                .unwrap();
        } else {
            img.write_to(&mut Cursor::new(&mut bytes), format).unwrap();
        }
        bytes
    }

    fn png_chunk(name: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut chunk = (data.len() as u32).to_be_bytes().to_vec();
        chunk.extend_from_slice(name);
        chunk.extend_from_slice(data);
        chunk.extend(crc32fast::hash(&chunk[4..]).to_be_bytes());
        chunk
    }

    #[test]
    fn magic_rejects_disguised_corrupt_and_animated_files() {
        for bad in [
            b"<svg></svg>".as_slice(),
            b"GIF89a",
            b"RIFF",
            b"\xff\xd8\xff\xd9",
            b"",
        ] {
            assert!(normalize(bad).is_err());
        }
        for fmt in [ImageFormat::Jpeg, ImageFormat::Png, ImageFormat::WebP] {
            let mut bytes = sample(fmt);
            let normalized = normalize(&bytes).unwrap();
            assert!(image::load_from_memory(&normalized).is_ok());
            bytes.pop();
            assert!(normalize(&bytes).is_err());
        }
        let mut png = sample(ImageFormat::Png);
        png.splice(33..33, png_chunk(b"acTL", &[0, 0, 0, 2, 0, 0, 0, 0]));
        assert!(normalize(&png).is_err());
        let mut webp = sample(ImageFormat::WebP);
        webp.splice(12..12, *b"VP8X\x0a\0\0\0\x02\0\0\0\x02\0\0\x01\0\0");
        let len = webp.len() as u32 - 8;
        webp[4..8].copy_from_slice(&len.to_le_bytes());
        assert!(normalize(&webp).is_err());
        webp[20] = 0;
        webp[24] = 3; // Canvas vs. actual frame mismatch
        assert!(webp_header(&webp).is_err());
    }

    #[test]
    fn dimensions_checked_before_pixel_decode() {
        assert_eq!(dimensions(6000, 4000).unwrap(), (6000, 4000));
        assert!(dimensions(8192, 1).is_ok());
        for (w, h) in [
            (0, 20),
            (1, 8193),
            (8193, 1),
            (6000, 4001),
            (u32::MAX, u32::MAX),
        ] {
            assert!(dimensions(w, h).is_err());
        }
        let mut png = sample(ImageFormat::Png);
        let mut header = png[16..29].to_vec();
        header[..4].copy_from_slice(&8193_u32.to_be_bytes());
        png.splice(8..33, png_chunk(b"IHDR", &header));
        assert!(png_header(&png).unwrap_err().contains("8192"));
        let mut jpeg = sample(ImageFormat::Jpeg);
        let sof = jpeg.windows(2).position(|b| b == [255, 192]).unwrap();
        jpeg[sof + 5..sof + 9].copy_from_slice(&[0x13, 0x88, 0x13, 0x88]);
        assert!(jpeg_header(&jpeg).unwrap_err().contains("2400"));
        let mut webp = sample(ImageFormat::WebP);
        webp[21..25].copy_from_slice(&8192_u32.to_le_bytes());
        assert!(webp_header(&webp).unwrap_err().contains("8192"));
    }

    #[test]
    fn exif_is_applied_then_removed() {
        let exif = b"Exif\0\0II\x2a\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0";
        let mut jpg = sample(ImageFormat::Jpeg);
        let mut app1 = vec![255, 225];
        app1.extend(((exif.len() + 2) as u16).to_be_bytes());
        app1.extend(exif);
        jpg.splice(2..2, app1);
        let out = normalize(&jpg).unwrap();
        assert_eq!(jpeg_header(&out).unwrap(), ((2, 3), 1));
        assert!(!out.windows(4).any(|b| b == b"Exif"));
        let mut png = sample(ImageFormat::Png);
        png.splice(33..33, png_chunk(b"eXIf", &exif[6..]));
        let out = normalize(&png).unwrap();
        assert_eq!(png_header(&out).unwrap(), ((2, 3), 1));
        assert!(!out.windows(4).any(|b| b == b"eXIf"));
        let pixels = image::load_from_memory(&out).unwrap().to_rgb8();
        assert_eq!(pixels.get_pixel(0, 0).0, [0, 200, 50]);
        assert_eq!(
            orientation(b"MM\0\x2a\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x08\0\0"),
            Some(8)
        );
        assert_eq!(orientation(b"II\x2a\0\xff\xff\xff\xff"), None);
    }

    #[test]
    fn both_inputs_are_bounded_even_with_base64_padding() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("example.jpg");
        let mut f = File::create(&p).unwrap();
        f.write_all(b"<svg/>").unwrap();
        assert!(Store(d.path().into())
            .import(p.to_str(), None, None)
            .is_err());
        f.set_len(MAX_BYTES as u64).unwrap();
        assert_eq!(source(p.to_str(), None).unwrap().len(), MAX_BYTES);
        f.set_len(MAX_BYTES as u64 + 1).unwrap();
        assert_eq!(source(p.to_str(), None).unwrap_err(), TOO_BIG);
        assert!(source(None, None).is_err());
        assert!(source(p.to_str(), Some("QQ==")).is_err());
        assert!(source(Some("relative.png"), None).is_err());
        assert!(source(None, Some("data:image/png;base64,QQ==")).is_err());
        let exact = STANDARD.encode(vec![0; MAX_BYTES]);
        assert_eq!(source(None, Some(&exact)).unwrap().len(), MAX_BYTES);
        let over = STANDARD.encode(vec![0; MAX_BYTES + 1]);
        assert_eq!(over.len(), exact.len());
        assert_eq!(source(None, Some(&over)).unwrap_err(), TOO_BIG);
        assert_eq!(source(None, Some(&(over + "AAAA"))).unwrap_err(), TOO_BIG);
    }

    #[test]
    fn round_trip_replacement_and_delete_are_isolated() {
        let d = tempfile::tempdir().unwrap();
        let store = Store(d.path().join("app"));
        let path = d.path().join("来自拖放.dat");
        fs::write(&path, sample(ImageFormat::Png)).unwrap();
        assert!(store.list().unwrap().is_empty());
        let first = store.import(path.to_str(), None, None).unwrap();
        let id = &first.info.id;
        check_id(id).unwrap();
        let moved = d.path().join("moved");
        fs::rename(&path, &moved).unwrap();
        let expected = json!({"id":id,"mime":"image/png","width":3,"height":2,
            "size":STANDARD.decode(&first.data_base64).unwrap().len(),"dataBase64":first.data_base64});
        assert_eq!(json!(store.load(id).unwrap()), expected);
        let listed = json!(store.list().unwrap());
        let mut summary = expected.clone();
        summary.as_object_mut().unwrap().remove("dataBase64");
        assert_eq!(listed, json!([summary]));
        assert!(store.import(None, Some("bad!"), Some(id)).is_err());
        assert!(store
            .import(None, Some(&STANDARD.encode(b"broken")), Some(id))
            .is_err());
        assert_eq!(json!(store.load(id).unwrap()), expected);
        let other = store.import(moved.to_str(), None, None).unwrap();
        let encoded = STANDARD.encode(sample(ImageFormat::Jpeg));
        let changed = store.import(None, Some(&encoded), Some(id)).unwrap();
        assert_eq!(changed.info.id, *id);
        assert_eq!(changed.info.mime, "image/jpeg");
        assert_eq!(json!(store.load(id).unwrap()), json!(changed));
        assert_eq!(store.list().unwrap().len(), 2);
        store.delete(id).unwrap();
        store.delete(id).unwrap();
        assert!(store.load(id).is_err());
        assert!(store.import(None, Some(&encoded), Some(id)).is_err());
        assert_eq!(json!(store.load(&other.info.id).unwrap()), json!(other));
        assert_eq!(fs::read(moved).unwrap(), sample(ImageFormat::Png));
    }

    const ID: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn reject_paths_and_ignore_foreign_or_damaged_files() {
        let d = tempfile::tempdir().unwrap();
        let store = Store(d.path().into());
        let dir = store.dir(true).unwrap().unwrap();
        let foreign = dir.join("personal.png");
        fs::write(&foreign, sample(ImageFormat::Png)).unwrap();
        fs::write(dir.join(format!("{ID}.img")), b"bad").unwrap();
        assert!(store.load(ID).is_err());
        assert!(store.list().unwrap().is_empty());
        for id in [
            "",
            "..",
            "../personal",
            "..\\personal",
            "C:\\test",
            &"A".repeat(32),
            &"0".repeat(31),
            &"0".repeat(33),
            &format!("{ID}:s"),
            &format!("{ID}.img"),
        ] {
            assert!(store.delete(id).is_err());
            assert!(store.load(id).is_err());
            assert!(store.import(foreign.to_str(), None, Some(id)).is_err());
        }
        store.delete(ID).unwrap();
        assert!(foreign.exists());
    }

    #[cfg(windows)]
    #[test]
    fn sharing_violation_during_commit_preserves_old_copy() {
        use std::os::windows::fs::OpenOptionsExt;
        let d = tempfile::tempdir().unwrap();
        let store = Store(d.path().into());
        let encoded = STANDARD.encode(sample(ImageFormat::Png));
        let first = store.import(None, Some(&encoded), None).unwrap();
        let id = &first.info.id;
        let dir = store.dir(false).unwrap().unwrap();
        let guard = fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(dir.join(format!("{id}.img")))
            .unwrap();
        let other = STANDARD.encode(sample(ImageFormat::Jpeg));
        assert_eq!(
            store.import(None, Some(&other), Some(id)).unwrap_err(),
            "替换主题图片失败"
        );
        drop(guard);
        assert_eq!(json!(store.load(id).unwrap()), json!(first));
        assert_eq!(fs::read_dir(dir).unwrap().count(), 1);
    }

    #[test]
    fn metadata_in_extended_webp_is_applied_and_removed() {
        let mut webp = sample(ImageFormat::WebP);
        let exif = b"II\x2a\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0";
        webp.splice(12..12, *b"VP8X\x0a\0\0\0\x08\0\0\0\x02\0\0\x01\0\0");
        webp.extend(b"EXIF");
        webp.extend((exif.len() as u32).to_le_bytes());
        webp.extend(exif);
        let len = webp.len() as u32 - 8;
        webp[4..8].copy_from_slice(&len.to_le_bytes());
        let out = normalize(&webp).unwrap();
        assert!(!out.windows(4).any(|b| b == b"EXIF"));
        let decoded = image::load_from_memory(&out).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (2, 3));
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn external_hard_link_is_not_an_owned_copy() {
        let d = tempfile::tempdir().unwrap();
        let store = Store(d.path().join("app"));
        let old = d.path().join("outside.png");
        let original = sample(ImageFormat::Png);
        fs::write(&old, &original).unwrap();
        let link = store.dir(true).unwrap().unwrap().join(format!("{ID}.img"));
        fs::hard_link(&old, &link).unwrap();
        assert!(store.load(ID).is_err());
        assert!(store.delete(ID).is_err());
        assert!(store.import(old.to_str(), None, Some(ID)).is_err());
        assert!(store.list().unwrap().is_empty());
        assert!(link.exists());
        assert_eq!(fs::read(old).unwrap(), original);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn links_cannot_redirect_managed_operations() {
        #[cfg(unix)]
        use std::os::unix::fs::{symlink as symlink_dir, symlink as symlink_file};
        #[cfg(windows)]
        use std::os::windows::fs::{symlink_dir, symlink_file};
        let d = tempfile::tempdir().unwrap();
        let outside = d.path().join("outside");
        fs::create_dir(&outside).unwrap();
        let store = Store(d.path().join("app"));
        fs::create_dir(&store.0).unwrap();
        let name = format!("{ID}.img");
        let old = outside.join(&name);
        let original = sample(ImageFormat::Png);
        fs::write(&old, &original).unwrap();
        let folder = store.0.join(FOLDER);
        // A non-file with a valid-looking id is never a managed image.
        fs::create_dir(&folder).unwrap();
        fs::create_dir(folder.join(&name)).unwrap();
        assert!(store.delete(ID).is_err());
        assert!(store.load(ID).is_err());
        assert!(store.import(old.to_str(), None, Some(ID)).is_err());
        assert!(store.list().unwrap().is_empty());
        fs::remove_dir(folder.join(&name)).unwrap();
        fs::remove_dir(&folder).unwrap();
        let linked = symlink_dir(&outside, &folder);
        #[cfg(windows)]
        if matches!(&linked, Err(e) if e.raw_os_error() == Some(1314)) {
            eprintln!("Windows requires Developer Mode or symlink privilege");
            return;
        }
        linked.unwrap();
        assert!(store.load(ID).is_err());
        assert!(store.delete(ID).is_err());
        assert!(store.list().is_err());
        assert!(store.import(old.to_str(), None, None).is_err());
        #[cfg(windows)]
        fs::remove_dir(&folder).unwrap();
        #[cfg(unix)]
        fs::remove_file(&folder).unwrap();
        fs::create_dir(&folder).unwrap();
        symlink_file(&old, folder.join(name)).unwrap();
        assert!(store.delete(ID).is_err());
        assert!(store.load(ID).is_err());
        assert!(store.import(old.to_str(), None, Some(ID)).is_err());
        assert!(store.list().unwrap().is_empty());
        assert_eq!(fs::read(old).unwrap(), original);
    }
}
