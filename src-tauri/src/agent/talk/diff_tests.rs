use super::*;

fn scope(path: &Path) -> Scope {
    Scope {
        project: display(path),
        project_key: super::super::storage::project_key(&path.canonicalize().unwrap()).unwrap(),
        grants: Vec::new(),
    }
}

fn invoke(path: &Path, req: Value) -> Result<Value> {
    run(Deadline::start(), scope(path), &req)
}

fn fixture_git(repo: &Path, args: &[&str]) {
    // Only this disposable repository is modified. Force deterministic identity,
    // no signing, no hooks, and no inherited project index or repository.
    let status = git_command(repo)
        .args([
            "-c",
            "user.name=KDock Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "commit.gpgSign=false",
            "-c",
            "core.autocrlf=false",
        ])
        .args(args)
        .stdout(Stdio::null())
        .status()
        .unwrap();
    assert!(status.success(), "fixture git operation {}", args[0]);
}

#[test]
fn diff_non_repo_and_status_bounds() {
    let temp = tempfile::tempdir().unwrap();
    let empty = invoke(temp.path(), json!({"op":"diffList"})).unwrap();
    assert_eq!(
        empty,
        json!({"git":false,"root":"","roots":[],"files":[],"branch":"","truncated":false})
    );
    let bytes = (0..305)
        .map(|i| format!("?? {i}.txt\0"))
        .collect::<String>()
        .into_bytes();
    let (files, cut) = parse_status(&Output {
        bytes,
        code: Some(0),
        truncated: false,
    });
    assert_eq!(files.len(), 300);
    assert!(cut);
    let broken = Output {
        bytes: b" M file\0R  moved\0origi".to_vec(),
        code: None,
        truncated: true,
    };
    let (files, cut) = parse_status(&broken);
    assert_eq!(files.len(), 1);
    assert!(cut);
    for invalid in [
        "../escape",
        "../foo/bar",
        "D:\\file",
        "/etc/x",
        "dir/NUL.txt",
        ".git/config",
        "x:stream",
    ] {
        assert!(file_path(invalid).is_err());
    }
}

// Windows installations without Developer Mode deny symlink creation. Exercise
// the same directory escape with an NTFS mount-point reparse tag in the fixture.
#[cfg(windows)]
fn fixture_junction(link: &Path, target: &Path) -> std::io::Result<()> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    #[link(name = "kernel32")]
    extern "system" {
        fn DeviceIoControl(
            file: *mut std::ffi::c_void,
            code: u32,
            input: *const u8,
            len: u32,
            out: *mut u8,
            out_len: u32,
            returned: *mut u32,
            overlapped: *mut std::ffi::c_void,
        ) -> i32;
    }
    fs::create_dir(link)?;
    let directory = fs::OpenOptions::new()
        .write(true)
        .custom_flags(0x02000000 | 0x00200000)
        .open(link)?;
    let plain = display(&target.canonicalize()?);
    let substitute: Vec<u16> = format!(r"\??\{plain}").encode_utf16().collect();
    let print: Vec<u16> = plain.encode_utf16().collect();
    let sub_len = u16::try_from(substitute.len() * 2).unwrap();
    let print_len = u16::try_from(print.len() * 2).unwrap();
    let mut input = 0xA0000003u32.to_le_bytes().to_vec();
    for value in [
        12 + sub_len + print_len,
        0,
        0,
        sub_len,
        sub_len + 2,
        print_len,
    ] {
        input.extend(value.to_le_bytes());
    }
    for value in substitute.into_iter().chain([0]).chain(print).chain([0]) {
        input.extend(value.to_le_bytes());
    }
    let mut written = 0;
    // SAFETY: one synchronous FSCTL_SET_REPARSE_POINT on a new directory
    // owned by this fixture. Both the input buffer and the handle remain live.
    let ok = unsafe {
        DeviceIoControl(
            directory.as_raw_handle(),
            0x000900A4,
            input.as_ptr(),
            input.len() as u32,
            std::ptr::null_mut(),
            0,
            &mut written,
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[test]
fn diff_working_side_blocks_symlink_escape_and_binary_data() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    fs::create_dir(&repo).unwrap();
    let root = repo.canonicalize().unwrap();
    fs::write(repo.join("bad"), [0xFF, 0xFE]).unwrap();
    assert!(matches!(working(&root, "bad").unwrap(), Side::Binary));
    let outside = temp.path().join("elsewhere");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("private"), b"outside").unwrap();
    #[cfg(windows)]
    let result = std::os::windows::fs::symlink_dir(&outside, repo.join("link"));
    #[cfg(unix)]
    let result = std::os::unix::fs::symlink(&outside, repo.join("link"));
    #[cfg(windows)]
    let result = result.or_else(|err| {
        if err.raw_os_error() == Some(1314) {
            fixture_junction(&repo.join("link"), &outside)
        } else {
            Err(err)
        }
    });
    result.unwrap();
    assert_eq!(fs::read(repo.join("link/private")).unwrap(), b"outside");
    assert!(working(&root, "link/private").is_err());
    assert!(working(&root, "link/missing").is_err());
}

#[test]
fn diff_disposable_repository_status_rename_delete_limits_and_allowlist() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("local repo");
    fs::create_dir(&repo).unwrap();
    let list = json!({"op":"diffList"});
    let file = |path: &str| invoke(&repo, json!({"op":"diffFile","path":path})).unwrap();
    fixture_git(&repo, &["init", "--quiet"]);
    fs::write(repo.join("edit.txt"), b"before").unwrap();
    assert_eq!(file("edit.txt")["leftMissing"], true);
    fs::write(repo.join("old name.rs"), b"renamed file").unwrap();
    fs::write(repo.join("deleted.rs"), b"removed file").unwrap();
    fs::write(repo.join("large-left"), vec![b'A'; LIMIT + 1]).unwrap();
    fs::write(repo.join("head-nul"), b"a\0b").unwrap();
    fs::write(repo.join("exact-size"), vec![b'z'; LIMIT]).unwrap();
    fixture_git(&repo, &["add", "."]);
    fixture_git(&repo, &["commit", "--quiet", "-m", "fixture"]);
    fs::write(repo.join("head-nul"), b"text").unwrap();
    let head_nul = file("head-nul");
    assert_eq!(head_nul["binary"], true);
    assert_eq!(head_nul["rightText"], "");
    let exact = file("exact-size");
    assert_eq!(exact["tooLarge"], false);
    assert_eq!(exact["leftText"].as_str().unwrap().len(), LIMIT);
    assert_eq!(exact["rightText"].as_str().unwrap().len(), LIMIT);
    fs::write(repo.join("edit.txt"), b"after").unwrap();
    fs::remove_file(repo.join("deleted.rs")).unwrap();
    fixture_git(&repo, &["mv", "old name.rs", "new name.rs"]);
    fs::write(repo.join("added.rs"), b"staged").unwrap();
    fixture_git(&repo, &["add", "added.rs"]);
    fs::write(repo.join("added.rs"), b"also unstaged").unwrap();
    fs::write(repo.join("未跟踪.txt"), "中文").unwrap();
    fs::write(repo.join("large-right"), vec![b'A'; LIMIT + 1]).unwrap();
    fs::write(repo.join("large-left"), b"small").unwrap();
    fs::write(repo.join("binary"), b"a\0b").unwrap();
    let index = repo.join(".git/index");
    let before = fs::read(&index).unwrap();
    let result = invoke(&repo, list).unwrap();
    assert_eq!(result["git"], true);
    assert_eq!(result["truncated"], false);
    assert_eq!(result["roots"].as_array().unwrap().len(), 1);
    let rows = result["files"].as_array().unwrap();
    let row = |name: &str| rows.iter().find(|r| r["path"] == name).unwrap();
    assert_eq!(row("new name.rs")["oldPath"], "old name.rs");
    assert_eq!(row("edit.txt")["status"], "modified");
    assert_eq!(row("deleted.rs")["status"], "deleted");
    assert_eq!(row("added.rs")["staged"], true);
    assert_eq!(row("added.rs")["unstaged"], true);
    assert_eq!(row("未跟踪.txt")["status"], "untracked");
    let change = file("edit.txt");
    assert_eq!(change["leftText"], "before");
    assert_eq!(change["rightText"], "after");
    assert_eq!(file("deleted.rs")["rightMissing"], true);
    assert_eq!(file("未跟踪.txt")["leftMissing"], true);
    let rename = invoke(
        &repo,
        json!({"op":"diffFile","path":"new name.rs","oldPath":"old name.rs"}),
    )
    .unwrap();
    assert_eq!(rename["leftText"], rename["rightText"]);
    assert_eq!(rename["leftMissing"], false);
    for name in ["large-left", "large-right", "binary"] {
        let value = file(name);
        assert_eq!(
            value[if name == "binary" {
                "binary"
            } else {
                "tooLarge"
            }],
            true
        );
        assert_eq!(value["leftText"], "");
        assert_eq!(value["rightText"], "");
    }
    assert_eq!(
        invoke(&repo, json!({"op":"diffList","root":temp.path()})).unwrap_err(),
        "diffRoot"
    );
    assert!(invoke(
        &repo,
        json!({"op":"diffFile","path":"edit.txt","oldPath":"../outside"})
    )
    .is_err());
    assert!(invoke(&repo, json!({"op":"diffFile","path":"../outside"})).is_err());
    // Exercise the actual room serialization, including Windows verbatim paths.
    // No project is bound, so only an active host grant can authorize this root.
    let mut room = Data::new("Diff", "Host").unwrap();
    let join = room.join_agent(0, &json!({"name":"Reviewer"})).unwrap();
    let member = join["me"].as_u64().unwrap();
    let requested = repo.join(".");
    let query = |room: &Data, root: &Path| {
        run(
            Deadline::start(),
            Scope::snapshot(room),
            &json!({"op":"diffList","root":root}),
        )
    };
    assert_eq!(query(&room, &repo).unwrap_err(), "diffRoot");
    room.manage_authorization(&json!({
        "op":"grant","memberId":member,"version":0,"mode":"read",
        "worktreeRoot":requested,"paths":["edit.txt"],"ttlSeconds":600
    }))
    .unwrap();
    let canonical = repo.canonicalize().unwrap();
    let table = room.authorization_table();
    assert_eq!(table[0]["authorization"]["worktreeRoot"], json!(canonical));
    let ui_path = display(&canonical);
    for root in [
        canonical.as_path(),
        requested.as_path(),
        Path::new(&ui_path),
    ] {
        let allowed = query(&room, root).unwrap();
        assert_eq!(allowed["git"], true);
        assert_eq!(allowed["root"], ui_path);
    }
    assert_eq!(query(&room, temp.path()).unwrap_err(), "diffRoot");
    let nested = repo.join("child");
    fs::create_dir(&nested).unwrap();
    assert_eq!(query(&room, &nested).unwrap_err(), "diffRoot");
    room.manage_authorization(&json!({"op":"revoke","memberId":member,"version":1}))
        .unwrap();
    assert_eq!(query(&room, &repo).unwrap_err(), "diffRoot");
    assert_eq!(fs::read(&index).unwrap(), before);
    // An existing tree entry whose blob is unreadable must fail closed.
    let id = git(
        Deadline::start(),
        &repo,
        &["rev-parse", "HEAD:edit.txt"],
        256,
    )
    .unwrap();
    let hash = id.text().unwrap();
    let blob = repo.join(".git/objects").join(&hash[..2]).join(&hash[2..]);
    fs::rename(&blob, repo.join(".git/hidden-fixture-blob")).unwrap();
    assert_eq!(
        invoke(&repo, json!({"op":"diffFile","path":"edit.txt"})).unwrap_err(),
        "diffGit"
    );
}

#[test]
fn diff_slow_query_releases_both_locks_for_concurrent_room_read() {
    use super::super::{storage::Hub, Talk};
    use std::sync::{mpsc::sync_channel, Arc, Mutex};
    let temp = tempfile::tempdir().unwrap();
    let mut hub = Hub::at(&temp.path().join("rooms.sqlite")).unwrap();
    let room = hub
        .manage(&json!({"op":"create","topic":"test","name":"Host","project":temp.path()}))
        .unwrap()
        .unwrap();
    let id = room["roomId"].as_str().unwrap().to_string();
    let talk = Arc::new(Talk(Mutex::new(Some(hub))));
    let (entered, wait) = sync_channel(1);
    let (resume, paused) = sync_channel(1);
    let other = talk.clone();
    let req = json!({"roomId":id,"op":"diffList"});
    let slow = std::thread::spawn(move || {
        tauri::async_runtime::block_on(query(&other, req, move |deadline, scope, req| {
            entered.send(()).unwrap();
            paused.recv_timeout(Duration::from_secs(5)).unwrap();
            run(deadline, scope, req)
        }))
    });
    wait.recv_timeout(Duration::from_secs(5)).unwrap();
    {
        let hub = talk.0.try_lock().expect("hub lock leaked across query");
        let room = hub.as_ref().unwrap().room(&id).unwrap();
        let data = room.data.try_lock().expect("room lock leaked across query");
        assert_eq!(data.view(true, 0)["topic"], "test");
    }
    resume.send(()).unwrap();
    assert_eq!(slow.join().unwrap().unwrap()["git"], false);
}

#[test]
fn diff_deadline_reaps_stalled_git_and_prevents_further_commands() {
    let temp = tempfile::tempdir().unwrap();
    // Keep the pipe open with no input so the child cannot finish on its own.
    let mut child = git_command(temp.path())
        .args(["hash-object", "--stdin"])
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let _input = child.stdin.take().unwrap();
    let deadline = Deadline(Instant::now() + Duration::from_millis(100));
    assert_eq!(
        collect(&mut child, deadline, 1024).unwrap_err(),
        "diffTimeout"
    );
    assert!(child.try_wait().unwrap().is_some());
    assert_eq!(
        git(deadline, temp.path(), &["--version"], 4096).unwrap_err(),
        "diffTimeout"
    );
    assert_eq!(
        run(deadline, scope(temp.path()), &json!({"op":"diffList"})).unwrap_err(),
        "diffTimeout"
    );
}

#[test]
fn diff_project_junction_retargeted_after_room_creation_is_rejected() {
    let temp = tempfile::tempdir().unwrap();
    let link = temp.path().join("project");
    let create = |name: &str| {
        let dir = temp.path().join(name);
        fs::create_dir(&dir).unwrap();
        #[cfg(windows)]
        fixture_junction(&link, &dir).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&dir, &link).unwrap();
    };
    create("first");
    let original = scope(&link);
    #[cfg(windows)]
    fs::remove_dir(&link).unwrap();
    #[cfg(unix)]
    fs::remove_file(&link).unwrap();
    create("second");
    assert_eq!(
        run(Deadline::start(), original, &json!({"op":"diffList"})).unwrap_err(),
        "diffRoot"
    );
}

#[test]
fn diff_bad_repository_is_not_a_missing_file_or_non_git_project() {
    let temp = tempfile::tempdir().unwrap();
    fs::write(temp.path().join(".git"), "not a repository").unwrap();
    for op in ["diffList", "diffFile"] {
        assert_eq!(
            invoke(temp.path(), json!({"op":op,"path":"file"})).unwrap_err(),
            "diffGit"
        );
    }
    let (rows, truncated) = parse_status(&Output {
        bytes: b"?? jump/\0?? real\0".to_vec(),
        truncated: false,
        code: Some(0),
    });
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["path"], "real");
    assert!(!truncated);
}
