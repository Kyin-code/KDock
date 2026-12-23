//! Each saved version owns a directory. Only its payload is restored; a skill
//! can use the filename meta.json without colliding with KDock metadata.
use super::{
    copy_dir, ensure_workspace_skill_dir, now_ms, skill_archive_dir, skills, skills_dir,
    skills_off_dir, AppHandle,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchiveInfo {
    pub slug: String,
    #[serde(default, rename = "archiveId")]
    pub archive_id: String,
    pub workspace: String,
    pub from: String,
    pub ts: i64,
    pub path: String,
    pub size: u64,
    #[serde(default)]
    pub disabled: bool,
}
struct Saved {
    info: ArchiveInfo,
    folder: PathBuf,
    payload: PathBuf,
}

fn backup(
    root: &Path,
    src: &Path,
    workspace: &str,
    from: &str,
    disabled: bool,
) -> Result<String, String> {
    let slug = src
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("技能目录名无效")?;
    let md = skills::child(src, "SKILL.md")?;
    if !md.is_file() {
        return Err("技能缺少正文".into());
    }
    skills::no_link(root)?;
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let tmp = tempfile::Builder::new()
        .prefix(".archive-")
        .tempdir_in(root)
        .map_err(|e| e.to_string())?;
    let ts = now_ms();
    let unique = tmp
        .path()
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("归档编号无效")?;
    let id = format!("v2-{ts}-{}", unique.trim_start_matches(".archive-"));
    let dst = skills::child(root, &id)?;
    if dst.exists() {
        return Err("归档编号重复".into());
    }
    let data = tmp.path().join("files");
    copy_dir(src, &data)?;
    let info = ArchiveInfo {
        slug: slug.into(),
        archive_id: id,
        workspace: workspace.into(),
        from: from.into(),
        ts,
        path: dst.to_string_lossy().into_owned(),
        size: fs::metadata(data.join("SKILL.md"))
            .map_err(|e| e.to_string())?
            .len(),
        disabled,
    };
    let json = serde_json::to_vec_pretty(&info).map_err(|e| e.to_string())?;
    fs::write(tmp.path().join("archive.json"), json).map_err(|e| e.to_string())?;
    fs::rename(tmp.path(), &dst).map_err(|e| e.to_string())?;
    Ok(info.path)
}

pub fn archive_skill(
    app: &AppHandle,
    src: &Path,
    workspace: &str,
    from: &str,
) -> Result<String, String> {
    let disabled = if from == "workspace" {
        skills::child(src, ".kdock-disabled")?.is_file()
    } else {
        src.starts_with(skills_off_dir(app)?)
    };
    backup(&skill_archive_dir(app)?, src, workspace, from, disabled)
}

fn load(folder: PathBuf) -> Option<Saved> {
    let label = folder.file_name()?.to_str()?.to_string();
    if label.starts_with('.') || skills::no_link(&folder).is_err() || !folder.is_dir() {
        return None;
    }
    let legacy = skills::child(&folder, "SKILL.md").ok()?.is_file();
    let (payload, meta) = if legacy {
        (folder.clone(), "meta.json")
    } else {
        (skills::child(&folder, "files").ok()?, "archive.json")
    };
    let md = skills::child(&payload, "SKILL.md").ok()?;
    if !md.is_file() {
        return None;
    }
    let text = skills::read_text(&skills::child(&folder, meta).ok()?).ok();
    let parsed = text
        .as_deref()
        .and_then(|s| serde_json::from_str::<ArchiveInfo>(s).ok());
    let mut info = if legacy {
        let mut old = parsed.unwrap_or_else(|| ArchiveInfo {
            slug: label.clone(),
            workspace: String::new(),
            from: String::new(),
            ts: 0,
            archive_id: String::new(),
            path: String::new(),
            size: 0,
            disabled: false,
        });
        old.slug = label.clone();
        old
    } else {
        let saved = parsed?;
        if saved.archive_id != label
            || saved.slug.starts_with('.')
            || skills::child(&folder, &saved.slug).is_err()
        {
            return None;
        }
        saved
    };
    info.archive_id = if legacy {
        format!("legacy:{label}")
    } else {
        label
    };
    info.path = folder.to_string_lossy().into_owned();
    info.size = md.metadata().ok()?.len();
    Some(Saved {
        info,
        folder,
        payload,
    })
}

fn list(root: &Path) -> Vec<Saved> {
    if skills::no_link(root).is_err() {
        return vec![];
    }
    let Ok(entries) = fs::read_dir(root) else {
        return vec![];
    };
    let mut out: Vec<_> = entries.flatten().filter_map(|e| load(e.path())).collect();
    out.sort_by_key(|e| std::cmp::Reverse(e.info.ts));
    out
}
fn find(root: &Path, name: &str) -> Result<Saved, String> {
    let mut versions = list(root);
    if let Some(index) = versions
        .iter()
        .position(|s| s.info.archive_id == name && s.info.archive_id != s.info.slug)
    {
        return Ok(versions.swap_remove(index));
    }
    let mut matches = versions.into_iter().filter(|s| s.info.slug == name);
    let hit = matches.next().ok_or("归档不存在")?;
    if matches.next().is_some() {
        return Err("存在多个同名归档，请使用 archiveId".into());
    }
    Ok(hit)
}
pub fn archive_list(app: &AppHandle) -> Vec<ArchiveInfo> {
    skill_archive_dir(app)
        .map(|root| list(&root).into_iter().map(|s| s.info).collect())
        .unwrap_or_default()
}

pub fn archive_restore(
    app: &AppHandle,
    name: &str,
    scope: &str,
    workspace: &str,
) -> Result<String, String> {
    let version = find(&skill_archive_dir(app)?, name)?;
    let slug = &version.info.slug;
    let base = match scope {
        "workspace" if !workspace.trim().is_empty() => {
            let ws = Path::new(workspace);
            if skills::project_dir(ws, slug)?.is_some() {
                return Err("工作区已有同名技能".into());
            }
            ensure_workspace_skill_dir(ws)?
        }
        "global" => {
            let on = skills_dir(app)?;
            let off = skills_off_dir(app)?;
            if skills::lookup(&[on.clone(), off.clone()], slug)?.is_some() {
                return Err("全局已有同名技能".into());
            }
            if version.info.disabled {
                off
            } else {
                on
            }
        }
        _ => return Err("需要有效的还原范围与工作区".into()),
    };
    let dst = skills::child(&base, slug)?;
    copy_dir(&version.payload, &dst)?;
    if scope == "workspace" && version.info.disabled {
        skills::skill_set_enabled(app, slug, false, scope, Some(Path::new(workspace)))?;
    }
    Ok(dst.to_string_lossy().into_owned())
}
pub fn archive_delete(app: &AppHandle, name: &str) -> Result<(), String> {
    let saved = find(&skill_archive_dir(app)?, name)?;
    fs::remove_dir_all(saved.folder).map_err(|e| format!("删归档失败: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn same_name_across_projects_and_versions_preserves_user_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("archive");
        let mut ids = Vec::new();
        for (project, content) in [("A", "A-v1"), ("B", "B-v1"), ("A", "A-v2")] {
            let source = dir.path().join(project).join("Name_Test");
            skills::save(&source, content).unwrap();
            fs::write(source.join("meta.json"), format!("owner-{content}")).unwrap();
            let path = backup(&root, &source, project, "workspace", false).unwrap();
            ids.push((load(PathBuf::from(path)).unwrap().info.archive_id, content));
        }
        assert_eq!(list(&root).len(), 3);
        assert!(find(&root, "Name_Test").is_err());
        for (id, content) in ids {
            let version = find(&root, &id).unwrap();
            let recovered = dir.path().join("restore").join(content);
            copy_dir(&version.payload, &recovered).unwrap();
            assert_eq!(
                skills::read_text(&recovered.join("SKILL.md")).unwrap(),
                content
            );
            assert_eq!(
                skills::read_text(&recovered.join("meta.json")).unwrap(),
                format!("owner-{content}")
            );
            assert!(!recovered.join("archive.json").exists());
        }
    }
    #[test]
    fn old_skill_archive_still_resolves_by_name() {
        let t = tempfile::tempdir().unwrap();
        let p = t.path().join("old");
        skills::save(&p, "legacy").unwrap();
        let saved = find(t.path(), "old").unwrap();
        assert_eq!(saved.payload, p);
        assert_eq!(find(t.path(), &saved.info.archive_id).unwrap().payload, p);
        assert!(find(t.path(), "../old").is_err());
    }
}
