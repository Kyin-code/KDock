//! Store immutable snapshots, never client-supplied local paths. The transcript
//! and attachment commit together. A recipient must qualify both then and now.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};

const MAX: usize = 8 * 1024 * 1024;
const CHUNK: usize = 24 * 1024;

pub(in super::super) struct Share {
    db: Database,
    room_id: String,
    post: Value,
    readers: Vec<u64>,
}

impl Data {
    pub(in super::super) fn plan_share(&self, req: &Value) -> Result<Share> {
        let store = self.store.as_ref().ok_or("storage")?;
        let name = field(req, "name");
        let encoded = field(req, "data");
        if name.is_empty()
            || name.chars().count() > 200
            || name == "."
            || name == ".."
            || name.contains(['/', '\\', ':'])
            || name.chars().any(char::is_control)
            || encoded.len() > MAX.div_ceil(3) * 4
        {
            return Err("resource".into());
        }
        let text = field(req, "text");
        let text = if text.is_empty() { "📎" } else { text };
        let post = if let Some(group) = req.get("groupId") {
            let id = group.as_u64().ok_or("group")?;
            self.check_group_members(id, req)?;
            self.group_post(1, id, text)?
        } else {
            self.build_post(1, text)?
        };
        let readers: Vec<_> = self
            .members
            .iter()
            .filter(|m| self.visible_to(m.id, &post))
            .map(|m| m.id)
            .collect();
        Ok(Share { db: store.db.clone(), room_id: store.id.clone(), post, readers })
    }

    #[cfg(test)]
    pub(in super::super) fn share_resource(&mut self, req: &Value) -> Result<()> {
        let plan = self.plan_share(req)?;
        let bytes = Share::decode(req)?;
        let db = plan.db.clone();
        let mut db = db.lock().map_err(storage_error)?;
        let tx = db.transaction().map_err(storage_error)?;
        let size = plan.insert(&bytes, &tx)?;
        plan.finish(self, req, size, tx)
    }
}

impl Share {
    fn decode(req: &Value) -> Result<Vec<u8>> {
        let encoded = field(req, "data");
        let bytes = STANDARD.decode(encoded).map_err(|_| "resource")?;
        if bytes.is_empty() || bytes.len() > MAX {
            return Err("resource".into());
        }
        Ok(bytes)
    }

    fn insert(&self, bytes: &[u8], tx: &rusqlite::Transaction<'_>) -> Result<usize> {
        // Two previews can share a sequence. Check committed progress before
        // quota/INSERT without masking unrelated SQLite failures as conflicts.
        let seq = self.post["id"].as_u64().ok_or("storage")?;
        let (last, used): (u64, u64) = tx.query_row(
            "SELECT last, (SELECT coalesce(sum(length(content)),0) FROM resources WHERE room=?1)
             FROM rooms WHERE id=?1",
            [&self.room_id], |row| Ok((row.get(0)?, row.get(1)?)),
        ).map_err(storage_error)?;
        if seq <= last { return Err("changed".into()); }
        if used + bytes.len() as u64 > 256 * 1024 * 1024 {
            return Err("resourceQuota".into());
        }
        tx.execute(
            "INSERT INTO resources(room,seq,readers,content) VALUES(?1,?2,?3,?4)",
            params![self.room_id, seq, json!(self.readers).to_string(), bytes],
        ).map_err(storage_error)?;
        Ok(bytes.len())
    }
    fn finish(self, data: &mut Data, req: &Value, size: usize, tx: rusqlite::Transaction<'_>) -> Result<()> {
        // Concurrent sends, renames and group/visibility changes invalidate the preview.
        let mut fresh = data.plan_share(req)?;
        fresh.post["time"] = self.post["time"].clone();
        if fresh.post != self.post || fresh.readers != self.readers || fresh.room_id != self.room_id {
            return Err("changed".into());
        }
        let mut post = self.post;
        let mime = field(req, "mime");
        let mime = if mime.is_empty() || mime.len() > 128 || mime.chars().any(char::is_control) {
            "application/octet-stream"
        } else { mime };
        let seq = data.last + 1;
        post["resource"] = json!({"messageId":seq,"id":seq,"size":size,
            "name":field(req, "name"),"mime":mime});
        data.append_post(post);
        data.commit_snapshot(false, Some(tx))
    }

    pub(in super::super) fn publish(self, room: &Room, req: &Value) -> Result<Value> {
        let bytes = Self::decode(req)?;
        let db = self.db.clone();
        let mut db = db.lock().map_err(storage_error)?;
        let tx = db.transaction().map_err(storage_error)?;
        let size = self.insert(&bytes, &tx)?;
        // Never wait in reverse lock order: dropping tx cancels the upload.
        let mut data = room.data.try_lock().map_err(|_| "changed")?;
        if room.closed.load(Ordering::Acquire) { return Err("missing".into()); }
        self.finish(&mut data, req, size, tx)?;
        drop(db);
        Ok(data.view(true, req["after"].as_u64().unwrap_or(0)))
    }
}

pub(in super::super) struct ResourceQuery {
    db: Database,
    room_id: String,
    id: u64,
    seq: u64,
    off: u64,
    groups: bool,
}

impl Data {
    pub(in super::super) fn resource_query(&self, id: u64, req: &Value) -> Result<ResourceQuery> {
        let store = self.store.as_ref().ok_or("resourceMissing")?;
        let seq = req["messageId"]
            .as_u64()
            .filter(|n| *n <= self.last)
            .ok_or("resourceMissing")?;
        let off = match req.get("offset") {
            None => 0,
            Some(v) => v.as_u64().filter(|n| *n < MAX as u64).ok_or("resource")?,
        };
        Ok(ResourceQuery { db: store.db.clone(), room_id: store.id.clone(),
            id, seq, off, groups: req["groups"] == true })
    }

    #[cfg(test)]
    pub(in super::super) fn read_resource(&self, id: u64, req: &Value) -> Result<Value> {
        let query = self.resource_query(id, req)?;
        let (post, chunk) = query.fetch()?;
        query.validate(self, &post)?;
        Ok(chunk)
    }
}

impl ResourceQuery {
    fn fetch(&self) -> Result<(Value, Value)> {
        let (id, seq, off) = (self.id, self.seq, self.off);
        let db = self.db.lock().map_err(storage_error)?;
        let (post, readers, size):(String,String,u64)=db.query_row(
            "SELECT p.body,r.readers,length(r.content) FROM posts p JOIN resources r ON p.seq=r.seq AND p.room=r.room WHERE p.room=?1 AND p.seq=?2",
            params![self.room_id,seq],|r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(storage_error)?.ok_or("resourceMissing")?;
        let post: Value = serde_json::from_str(&post).map_err(storage_error)?;
        let readers: Vec<u64> = serde_json::from_str(&readers).map_err(storage_error)?;
        if !readers.contains(&id) || (id != 1 && post.get("groupId").is_some() && !self.groups) {
            return Err("resourceMissing".into());
        }
        if off >= size {
            return Err("resource".into());
        }
        let chunk = if id == 1 { 512 * 1024 } else { CHUNK };
        let bytes: Vec<u8> = db
            .query_row(
                "SELECT substr(content,?3,?4) FROM resources WHERE room=?1 AND seq=?2",
                params![self.room_id, seq, off + 1, chunk],
                |r| r.get(0),
            )
            .map_err(storage_error)?;
        drop(db);
        let next = off + bytes.len() as u64;
        let chunk = json!({"messageId":seq,"name":post["resource"]["name"],"size":size,
            "offset":off,"nextOffset":(next<size).then_some(next),"data":STANDARD.encode(bytes)});
        Ok((post, chunk))
    }

    fn validate(&self, data: &Data, post: &Value) -> Result<()> {
        if !data.members.iter().any(|m| m.id == self.id) || !data.visible_to(self.id, post) {
            return Err("resourceMissing".into());
        }
        Ok(())
    }

    pub(in super::super) fn read(self, room: &Room, current: impl FnOnce(&Data) -> bool) -> Result<Value> {
        let (post, chunk) = self.fetch()?;
        let data = room.data.lock().map_err(storage_error)?;
        if room.closed.load(Ordering::Acquire) || !current(&data) {
            return Err("resourceMissing".into());
        }
        self.validate(&data, &post)?;
        Ok(chunk)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn simultaneous_upload_previews_require_replanning_without_overwriting() {
        let dir = tempfile::tempdir().unwrap();
        let mut hub = Hub::at(&dir.path().join("test.db")).unwrap();
        let created = hub.manage(&json!({"op":"create","topic":"Files","name":"Host"})).unwrap().unwrap();
        let room = hub.room(field(&created, "roomId")).unwrap();
        let a = json!({"name":"a.txt", "text":"first", "data":"YWJj"});
        let b = json!({"name":"b.txt", "text":"second", "data":"ZGVm"});
        let (first, second) = {
            let d = room.data.lock().unwrap();
            (d.plan_share(&a).unwrap(), d.plan_share(&b).unwrap())
        };
        first.publish(room, &a).unwrap();
        assert_eq!(second.publish(room, &b).unwrap_err(), "changed");
        let fresh = {
            let d = room.data.lock().unwrap();
            assert_eq!(d.last, 1);
            assert_eq!(d.messages.len(), 1);
            assert_eq!(d.messages[0]["text"], "first");
            assert_eq!(d.read_resource(1, &json!({"messageId":1})).unwrap()["data"], a["data"]);
            d.plan_share(&b).unwrap()
        };
        fresh.publish(room, &b).unwrap();
        let d = room.data.lock().unwrap();
        assert_eq!(d.last, 2);
        for (idx, req) in [a, b].iter().enumerate() {
            let chunk = d.read_resource(1, &json!({"messageId":idx + 1})).unwrap();
            assert_eq!(chunk["data"], req["data"]);
            assert_eq!(chunk["name"], req["name"]);
            assert_eq!(d.messages[idx]["text"], req["text"]);
        }
    }

    #[test]
    fn attachment_commit_aborts_if_room_changed_or_post_insert_fails() {
        let dir = tempfile::tempdir().unwrap();
        let mut hub = Hub::at(&dir.path().join("test.db")).unwrap();
        let created = hub.manage(&json!({"op":"create","topic":"Files","name":"Host"})).unwrap().unwrap();
        let room = hub.room(field(&created, "roomId")).unwrap();
        let req = json!({"name":"sample.txt", "data":"YWJj"});
        let preview = room.data.lock().unwrap().plan_share(&req).unwrap();
        {
            let mut d = room.data.lock().unwrap();
            d.post(1, "concurrent").unwrap();
            d.save().unwrap();
        }
        assert_eq!(preview.publish(room, &req).unwrap_err(), "changed");
        let preview = room.data.lock().unwrap().plan_share(&req).unwrap();
        hub.db.lock().unwrap().execute_batch(
            "CREATE TRIGGER fail_post BEFORE INSERT ON posts BEGIN SELECT RAISE(ABORT,'test'); END;"
        ).unwrap();
        assert_eq!(preview.publish(room, &req).unwrap_err(), "storage");
        let d = room.data.lock().unwrap();
        assert_eq!(d.last, 1);
        assert_eq!(d.messages[0]["text"], "concurrent");
        let count: i64 = hub.db.lock().unwrap()
            .query_row("SELECT count(*) FROM resources", [], |row| row.get(0)).unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn resources_are_scoped_persisted_and_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.db");
        let mut hub = Hub::at(&path).unwrap();
        let req = json!({"op":"create","topic":"Files","name":"Host"});
        let room = hub.manage(&req).unwrap().unwrap()["roomId"].clone();
        let r = hub.room(room.as_str().unwrap()).unwrap();
        let mut d = r.data.lock().unwrap();
        let a = d.add("One", "agent", None, "", "").unwrap();
        let b = d.add("Two", "agent", None, "", "").unwrap();
        let bytes = vec![42; CHUNK + 7];
        let mut share =
            json!({"name":"资料.txt","text":"@One review","data":STANDARD.encode(&bytes)});
        d.share_resource(&share).unwrap();
        let mut req = json!({"messageId":d.last});
        assert!(d.read_resource(b, &req).is_err());
        d.set_access(b, "open").unwrap();
        assert!(d.read_resource(b, &req).is_err());
        let first = d.read_resource(a, &req).unwrap();
        assert_eq!(first["nextOffset"], CHUNK);
        req["offset"] = json!(CHUNK);
        let end = d.read_resource(a, &req).unwrap();
        assert!(end["nextOffset"].is_null());
        assert_eq!(
            STANDARD.decode(end["data"].as_str().unwrap()).unwrap(),
            vec![42; 7]
        );
        share["name"] = json!("../bad");
        assert!(d.share_resource(&share).is_err());
        assert_eq!(d.messages.len(), 1);
        drop(d);
        drop(hub);
        let mut hub = Hub::at(&path).unwrap();
        hub.manage(&json!({"op":"open","roomId":room})).unwrap();
        let data = hub
            .room(room.as_str().unwrap())
            .unwrap()
            .data
            .lock()
            .unwrap();
        assert_eq!(data.read_resource(1, &req).unwrap()["name"], "资料.txt");
        drop(data);
        hub.archive(room.as_str().unwrap()).unwrap();
        hub.delete(room.as_str().unwrap()).unwrap();
        let count: u64 = hub
            .db
            .lock()
            .unwrap()
            .query_row("SELECT count(*) FROM resources", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }
}
