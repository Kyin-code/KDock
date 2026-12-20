//! Store immutable snapshots, never client-supplied local paths. The transcript
//! and attachment commit together. A recipient must qualify both then and now.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};

const MAX: usize = 8 * 1024 * 1024;
const CHUNK: usize = 24 * 1024;
impl Data {
    pub(in super::super) fn share_resource(&mut self, req: &Value) -> Result<()> {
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
        let bytes = STANDARD.decode(encoded).map_err(|_| "resource")?;
        if bytes.is_empty() || bytes.len() > MAX {
            return Err("resource".into());
        }
        let used: u64 = store
            .db
            .lock()
            .map_err(storage_error)?
            .query_row(
                "SELECT coalesce(sum(length(content)),0) FROM resources WHERE room=?1",
                [&store.id],
                |row| row.get(0),
            )
            .map_err(storage_error)?;
        if used + bytes.len() as u64 > 256 * 1024 * 1024 {
            return Err("resourceQuota".into());
        }
        let text = field(req, "text");
        let text = if text.is_empty() { "📎" } else { text };
        let first = (self.messages.len() == 500).then(|| self.messages[0].clone());
        let rev = self.revision;
        if let Some(group) = req.get("groupId") {
            let id = group.as_u64().ok_or("group")?;
            self.check_group_members(id, req)?;
            self.send_in_group(1, id, text)?;
        } else {
            self.post(1, text)?;
        }
        let meta = json!({"name":name,"size":bytes.len(),"messageId":self.last});
        self.messages.back_mut().unwrap()["resource"] = meta;
        let post = self.messages.back().unwrap();
        let readers: Vec<_> = self
            .members
            .iter()
            .filter(|m| self.visible_to(m.id, post))
            .map(|m| m.id)
            .collect();
        if let Err(err) = self.commit_snapshot(false, Some((&bytes, &json!(readers).to_string()))) {
            self.messages.pop_back();
            if let Some(item) = first {
                self.messages.push_front(item);
            }
            self.revision = rev;
            self.last -= 1;
            return Err(err);
        }
        Ok(())
    }

    pub(in super::super) fn read_resource(&self, id: u64, req: &Value) -> Result<Value> {
        let store = self.store.as_ref().ok_or("resourceMissing")?;
        let seq = req["messageId"]
            .as_u64()
            .filter(|n| *n <= self.last)
            .ok_or("resourceMissing")?;
        let off = match req.get("offset") {
            None => 0,
            Some(v) => v.as_u64().filter(|n| *n < MAX as u64).ok_or("resource")?,
        };
        let db = store.db.lock().map_err(storage_error)?;
        let (post, readers, size):(String,String,u64)=db.query_row(
            "SELECT p.body,r.readers,length(r.content) FROM posts p JOIN resources r ON p.seq=r.seq AND p.room=r.room WHERE p.room=?1 AND p.seq=?2",
            params![store.id,seq],|r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(storage_error)?.ok_or("resourceMissing")?;
        let post: Value = serde_json::from_str(&post).map_err(storage_error)?;
        let readers: Vec<u64> = serde_json::from_str(&readers).map_err(storage_error)?;
        if !readers.contains(&id)
            || !self.visible_to(id, &post)
            || !self.members.iter().any(|m| m.id == id)
            || (id != 1 && post.get("groupId").is_some() && req["groups"] != true)
        {
            return Err("resourceMissing".into());
        }
        if off >= size {
            return Err("resource".into());
        }
        let chunk = if id == 1 { 512 * 1024 } else { CHUNK };
        let bytes: Vec<u8> = db
            .query_row(
                "SELECT substr(content,?3,?4) FROM resources WHERE room=?1 AND seq=?2",
                params![store.id, seq, off + 1, chunk],
                |r| r.get(0),
            )
            .map_err(storage_error)?;
        let next = off + bytes.len() as u64;
        Ok(
            json!({"messageId":seq,"name":post["resource"]["name"],"size":size,"offset":off,"nextOffset":(next<size).then_some(next),"data":STANDARD.encode(bytes)}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
