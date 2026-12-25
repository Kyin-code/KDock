//! Device Explorer uses a fixed set of commands. adb shell joins the arguments
//! again on Android, so quote each remote operand for the device shell.
use super::{adb_run, sdev};
use serde_json::{json, Value};
use std::path::{Component, Path};

fn remote(path: &str, root: bool) -> Result<&str, String> {
    if path == "/" && root {
        return Ok(path);
    }
    let path = path.strip_suffix('/').unwrap_or(path);
    if !path.starts_with('/')
        || path.len() > 4096
        || path.contains('\\')
        || path.chars().any(char::is_control)
        || path[1..]
            .split('/')
            .any(|part| matches!(part, "" | "." | ".."))
    {
        return Err("请指定有效的设备绝对路径，不能含上级目录或控制字符".into());
    }
    Ok(path)
}

fn local(path: &str) -> Result<(), String> {
    let p = Path::new(path);
    if !p.is_absolute()
        || p.file_name().is_none()
        || path.chars().any(char::is_control)
        || p.components()
            .any(|part| matches!(part, Component::ParentDir))
        || path.split(['/', '\\']).any(|s| s == "." || s == "..")
    {
        return Err("请指定完整的本机文件路径".into());
    }
    Ok(())
}

pub(super) fn package_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && name.split('.').all(|part| {
            part.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
                && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        })
}

pub(super) enum Action<'a> {
    List(&'a str),
    Mkdir(&'a str),
    Delete(&'a str, bool),
    Push(&'a str, &'a str),
    Pull(&'a str, &'a str),
    Install(&'a str, bool),
    Uninstall(&'a str),
}

pub(super) fn arguments(serial: &str, action: Action<'_>) -> Result<Vec<String>, String> {
    let mut args = sdev(serial)?;
    let quote = |path: &str| format!("'{}'", path.replace('\'', "'\\''"));
    match action {
        Action::List(path) => {
            let path = quote(remote(path, true)?);
            // The metadata line and NUL-terminated path are separate. A name
            // with whitespace cannot shift columns or forge another entry.
            args.extend(
                [
                    "shell",
                    "-T",
                    "find",
                    "-H",
                    &path,
                    "-mindepth",
                    "1",
                    "-maxdepth",
                    "1",
                    "-exec",
                    "stat",
                    "-c",
                    "'%f %s %Y'",
                    "'{}'",
                    "';'",
                    "-print0",
                ]
                .map(str::to_owned),
            );
        }
        Action::Mkdir(path) | Action::Delete(path, _) => {
            let program = match action {
                Action::Mkdir(_) => "mkdir",
                Action::Delete(_, true) => "rmdir",
                _ => "rm",
            };
            args.extend([
                "shell".into(),
                "-T".into(),
                program.into(),
                quote(remote(path, false)?),
            ]);
        }
        Action::Push(file, path) => {
            local(file)?;
            remote(path, true)?;
            args.extend(["push".into(), file.into(), path.into()]);
        }
        Action::Pull(path, file) => {
            local(file)?;
            remote(path, false)?;
            args.extend(["pull".into(), path.into(), file.into()]);
        }
        Action::Install(file, replace) => {
            local(file)?;
            if !file.to_ascii_lowercase().ends_with(".apk") {
                return Err("请选择 APK 文件".into());
            }
            args.push("install".into());
            if replace {
                args.push("-r".into());
            }
            args.push(file.into());
        }
        Action::Uninstall(package) => {
            if !package_name(package) {
                return Err("应用包名无效".into());
            }
            args.extend(["uninstall".into(), package.into()]);
        }
    }
    Ok(args)
}

fn entries(parent: &str, text: &str) -> Result<Vec<Value>, String> {
    let mut rows = Vec::new();
    if !text.is_empty() && !text.ends_with('\0') {
        return Err("设备目录输出截断".into());
    }
    for record in text.split_terminator('\0') {
        let (stat, path) = record.split_once('\n').ok_or("设备文件属性缺失")?;
        let mut fields = stat.split_whitespace();
        let mode =
            u32::from_str_radix(fields.next().unwrap_or(""), 16).map_err(|_| "设备文件模式无效")?;
        let size = fields
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .ok_or("设备文件大小无效")?;
        let modified = fields
            .next()
            .and_then(|s| s.parse::<i64>().ok())
            .ok_or("设备时间无效")?;
        let (dir, name) = path.rsplit_once('/').ok_or("设备文件路径无效")?;
        if dir != parent.trim_end_matches('/')
            || name.is_empty()
            || path.contains('\u{fffd}')
            || remote(path, false).is_err()
            || fields.next().is_some()
        {
            return Err("设备返回了不属于当前目录的路径或无效文件名".into());
        }
        let kind = match mode & 0xf000 {
            0x4000 => "dir",
            0x8000 => "file",
            0xa000 => "symlink",
            _ => "other",
        };
        rows.push(json!({"name":name,"path":path,"type":kind,"size":size,"mtime":modified}));
        if rows.len() > 50_000 {
            return Err("目录项过多，请选择更小的子目录".into());
        }
    }
    rows.sort_by(|a, b| {
        (a["type"] != "dir", a["name"].as_str()).cmp(&(b["type"] != "dir", b["name"].as_str()))
    });
    Ok(rows)
}

async fn run(serial: &str, action: Action<'_>) -> Result<String, String> {
    let args = arguments(serial, action)?;
    tauri::async_runtime::spawn_blocking(move || {
        let argv: Vec<_> = args.iter().map(String::as_str).collect();
        let (code, out, err) = adb_run(&argv, 30_000)?;
        let err = err
            .lines()
            .filter(|line| !line.starts_with("* daemon "))
            .collect::<Vec<_>>()
            .join("\n");
        if code != 0 || !err.trim().is_empty() {
            return Err(format!(
                "ADB 文件操作失败 ({code}) {}",
                err.chars().take(300).collect::<String>()
            ));
        }
        Ok(out)
    })
    .await
    .map_err(|_| "ADB 文件任务中断".to_string())?
}

#[tauri::command]
pub(crate) async fn adb_file_list(serial: String, path: String) -> Result<Vec<Value>, String> {
    let out = run(&serial, Action::List(&path)).await?;
    entries(&path, &out)
}

#[tauri::command]
pub(crate) async fn adb_file_mkdir(serial: String, path: String) -> Result<(), String> {
    run(&serial, Action::Mkdir(&path)).await.map(drop)
}

#[tauri::command]
pub(crate) async fn adb_file_delete(
    serial: String,
    path: String,
    is_dir: bool,
) -> Result<(), String> {
    run(&serial, Action::Delete(&path, is_dir)).await.map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_preserves_names_and_rejects_forged_children() {
        let rows = entries("/sdcard/", "81a4 42 10\n/sdcard/两 个.txt\0").unwrap();
        assert_eq!(rows[0]["size"], 42);
        assert_eq!(rows[0]["name"], "两 个.txt");
        let rows = entries("/", "41ed 0 11\n/data\0a1ff 3 12\n/link\0").unwrap();
        assert_eq!(rows[0]["type"], "dir");
        assert_eq!(rows[1]["type"], "symlink");
        for bad in [
            "81a4 0 0\n/else/x\0",
            "81a4 0 0\n/sd/x",
            "81a4 0 0\n/sd/..\0",
            "81a4 0 0\n/sd/a/b\0",
        ] {
            assert!(entries("/sd", bad).is_err());
        }
    }

    #[test]
    fn remote_file_commands_validate_paths_and_keep_shell_syntax_literal() {
        fn actions(path: &str) -> [Action<'_>; 4] {
            [
                Action::List(path),
                Action::Mkdir(path),
                Action::Delete(path, false),
                Action::Delete(path, true),
            ]
        }
        for path in [
            "", "-flag", "relative", r"C:\temp", "/a/../b", "//root", "/a/./b", "/x\nz", "/x\0z",
            "/a\\b",
        ] {
            for action in actions(path) {
                assert!(arguments("usb:1", action).is_err(), "{path:?}");
            }
        }
        assert!(arguments("usb:1", Action::List("/")).is_ok());
        for action in actions("/").into_iter().skip(1) {
            assert!(arguments("usb:1", action).is_err());
        }
        // Only the quoted operand may change, including for a literal single quote.
        let name = "/sdcard/a'; $(echo x) & *";
        for (plain, special) in actions("/sdcard/a").into_iter().zip(actions(name)) {
            let mut expected = arguments("usb:1", plain).unwrap();
            let operand = expected.iter_mut().find(|s| *s == "'/sdcard/a'").unwrap();
            *operand = r"'/sdcard/a'\''; $(echo x) & *'".into();
            assert_eq!(arguments("usb:1", special).unwrap(), expected);
        }
    }

    #[test]
    fn file_actions_scope_serial_and_quote_remote_operands() {
        let args = arguments("usb:1", Action::Mkdir("/sdcard/it's $ok")).unwrap();
        assert_eq!(
            args,
            [
                "-s",
                "usb:1",
                "shell",
                "-T",
                "mkdir",
                "'/sdcard/it'\\''s $ok'"
            ]
        );
        assert!(arguments("", Action::List("/")).is_err());
        assert!(arguments("d", Action::Uninstall("-k")).is_err());
        assert!(arguments("d", Action::Uninstall("app.id;other")).is_err());
        assert_eq!(
            arguments("d", Action::Uninstall("app.id")).unwrap(),
            ["-s", "d", "uninstall", "app.id"]
        );
        let file = if cfg!(windows) {
            r"C:\tmp\a b.apk"
        } else {
            "/tmp/a b.apk"
        };
        assert_eq!(
            arguments("d", Action::Install(file, true)).unwrap(),
            ["-s", "d", "install", "-r", file]
        );
        assert!(arguments("d", Action::Pull("/../x", file)).is_err());
        assert!(arguments("d", Action::Push("-bad", "/sdcard")).is_err());
    }
}
