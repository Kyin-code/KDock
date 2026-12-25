//! MRU targets are separate from connection requests. In particular a stream
//! URL may carry a token in its path, query, or userinfo, so never accept one.
use serde::{Deserialize, Serialize};
use std::{io::Read, net::IpAddr, path::Path, sync::Mutex};
use tauri::{AppHandle, Manager};

const LIMIT: usize = 30;
const MAX_BYTES: u64 = 64 * 1024;
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Deserialize, Serialize, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Target {
    host: String,
    port: u16,
    mode: String,
    #[serde(default)]
    alias: String,
}

#[derive(Clone, Deserialize, Serialize, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Entry {
    target: Target,
    last_used: i64,
}

impl Target {
    fn normalize(mut self) -> Result<Self, String> {
        self.mode = self.mode.trim().to_ascii_lowercase();
        if !matches!(
            self.mode.as_str(),
            "vnc" | "rtsp" | "rtmp" | "h264" | "ffmpeg"
        ) || self.port == 0
        {
            return Err("屏幕共享模式或端口无效".into());
        }
        let host = self.host.trim();
        let bare = host
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .unwrap_or(host);
        self.host = if let Ok(ip) = bare.parse::<IpAddr>() {
            ip.to_string()
        } else {
            if host.len() > 253
                || !host.split('.').all(|part| {
                    !part.is_empty()
                        && part.len() <= 63
                        && !part.starts_with('-')
                        && !part.ends_with('-')
                        && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                })
            {
                return Err("仅允许主机名或 IP 地址，不能保存完整流地址".into());
            }
            host.to_ascii_lowercase()
        };
        if self.alias.chars().count() > 64
            || !self
                .alias
                .chars()
                .all(|c| c.is_alphanumeric() || " _-.()（）".contains(c))
        {
            return Err("别名只允许简短名称，请勿填写凭据或流地址".into());
        }
        self.alias = self.alias.trim().to_owned();
        Ok(self)
    }

    fn same_endpoint(&self, other: &Self) -> bool {
        self.host == other.host && self.port == other.port && self.mode == other.mode
    }
}

enum Change {
    List,
    Save(Target, i64),
    Remove(Target),
}

fn history(path: &Path, change: Change) -> Result<Vec<Entry>, String> {
    let _guard = LOCK.lock().map_err(|_| "屏幕共享历史暂不可用")?;
    let mut entries = Vec::new();
    match path.symlink_metadata() {
        Ok(meta) if meta.is_file() && meta.len() <= MAX_BYTES => {
            let mut bytes = Vec::new();
            std::fs::File::open(path)
                .and_then(|file| file.take(MAX_BYTES + 1).read_to_end(&mut bytes))
                .map_err(|_| "无法读取屏幕共享历史")?;
            if bytes.len() as u64 > MAX_BYTES {
                return Err("历史文件过大".into());
            }
            entries =
                serde_json::from_slice::<Vec<Entry>>(&bytes).map_err(|_| "历史文件格式无效")?;
            for entry in &mut entries {
                entry.target = entry.target.clone().normalize()?;
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        _ => return Err("无法安全读取屏幕共享历史".into()),
    }
    let save = !matches!(change, Change::List);
    match change {
        Change::List => {}
        Change::Save(target, last_used) => {
            let target = target.normalize()?;
            entries.retain(|e| !e.target.same_endpoint(&target));
            entries.insert(0, Entry { target, last_used });
        }
        Change::Remove(target) => {
            let target = target.normalize()?;
            entries.retain(|e| !e.target.same_endpoint(&target));
        }
    }
    entries.sort_by_key(|e| std::cmp::Reverse(e.last_used));
    let mut seen = std::collections::HashSet::new();
    entries.retain(|e| {
        let t = &e.target;
        seen.insert((t.host.clone(), t.port, t.mode.clone()))
    });
    entries.truncate(LIMIT);
    if save {
        crate::atomic_file::write_json(path, &entries)?;
    }
    Ok(entries)
}

fn update(app: &AppHandle, change: Change) -> Result<Vec<Entry>, String> {
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    history(&dir.join("screen-targets.json"), change)
}

#[tauri::command]
pub(crate) fn rs_history_list(app: AppHandle) -> Result<Vec<Entry>, String> {
    update(&app, Change::List)
}

#[tauri::command]
pub(crate) fn rs_history_save(app: AppHandle, target: Target) -> Result<Vec<Entry>, String> {
    update(&app, Change::Save(target, super::now_ms()))
}

#[tauri::command]
pub(crate) fn rs_history_remove(app: AppHandle, target: Target) -> Result<Vec<Entry>, String> {
    update(&app, Change::Remove(target))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn existing_history_deduplicates_non_adjacent_normalized_endpoints() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("history.json");
        let rows = [
            Entry {
                target: target("host"),
                last_used: 1,
            },
            Entry {
                target: target("other"),
                last_used: 2,
            },
            Entry {
                target: target("HOST"),
                last_used: 3,
            },
        ];
        crate::atomic_file::write_json(&file, &rows).unwrap();
        let loaded = history(&file, Change::List).unwrap();
        assert_eq!(
            loaded.iter().map(|r| r.last_used).collect::<Vec<_>>(),
            [3, 2]
        );
    }

    fn target(host: &str) -> Target {
        Target {
            host: host.into(),
            port: 5900,
            mode: "vnc".into(),
            alias: "测试机".into(),
        }
    }

    #[test]
    fn history_rejects_urls_and_credentials_in_host_or_alias() {
        for bad in [
            "vnc://host",
            "user:pass@host",
            "host?token=x",
            "host/path",
            "host:5900",
            "",
        ] {
            assert!(target(bad).normalize().is_err());
        }
        let mut item = target("host");
        item.alias = "password=not-stored".into();
        assert!(item.normalize().is_err());
    }

    #[test]
    fn history_persists_only_endpoint_metadata_and_rejects_secrets_and_recordings() {
        use serde_json::{json, Value};
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("recent.json");
        history(&path, Change::Save(target("HOST"), 12)).unwrap();
        let stored: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(
            stored,
            json!([{
                "target":{"host":"host","port":5900,"mode":"vnc","alias":"测试机"},
                "lastUsed":12
            }])
        );
        for key in [
            "password",
            "privateKey",
            "token",
            "secret",
            "url",
            "frame",
            "recording",
            "recordPath",
        ] {
            let mut dto = stored[0]["target"].clone();
            dto[key] = json!("not-stored");
            assert!(serde_json::from_value::<Target>(dto).is_err(), "{key}");
            let mut row = stored[0].clone();
            row[key] = json!("not-stored");
            assert!(serde_json::from_value::<Entry>(row).is_err(), "{key}");
        }
    }

    #[test]
    fn recent_targets_roundtrip_sort_and_delete_only_the_selected_mode() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("recent.json");
        assert!(history(&file, Change::List).unwrap().is_empty());
        history(&file, Change::Save(target("Host"), 10)).unwrap();
        history(&file, Change::Save(target("[::1]"), 30)).unwrap();
        history(&file, Change::Save(target("HOST"), 40)).unwrap();
        let mut stream = target("host");
        stream.mode = "rtsp".into();
        history(&file, Change::Save(stream, 20)).unwrap();
        let rows = history(&file, Change::List).unwrap();
        assert_eq!(
            rows.iter().map(|r| r.last_used).collect::<Vec<_>>(),
            [40, 30, 20]
        );
        assert_eq!(rows[1].target.host, "::1");
        let rows = history(&file, Change::Remove(target("host"))).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1].target.mode, "rtsp");
        assert_eq!(history(&file, Change::List).unwrap().len(), 2);
    }
}
