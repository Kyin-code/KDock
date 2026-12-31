use super::*;

// Resolve once at send time. Offsets are UTF-16 indices for both web views.
// A later rename or reuse of a display name must never redirect a mention.
#[derive(Default)]
pub(super) struct Mentions {
    pub ids: Vec<u64>,
    pub spans: Vec<(usize, usize, u64)>,
}

impl Data {
    pub(super) fn mentions(&self, text: &str) -> Mentions {
        let mut result = Mentions::default();
        if !text.contains(['@', '＠']) {
            return result;
        }
        let mut names: Vec<_> = self
            .members
            .iter()
            .map(|m| (m.id, m.name.as_str()))
            .chain([(0, "所有人"), (0, "all")])
            .collect();
        names.sort_by_key(|(_, name)| std::cmp::Reverse(name.len()));
        let mut pos = 0;
        for (i, c) in text.char_indices() {
            let start = pos;
            pos += c.len_utf16();
            if !matches!(c, '@' | '＠')
                || text[..i]
                    .ends_with(|ch: char| ch.is_ascii_alphanumeric() || "_.+-@＠".contains(ch))
            {
                continue;
            }
            let tail = &text[i + c.len_utf8()..];
            let Some(&(id, name)) = names.iter().find(|(_, name)| {
                tail.get(..name.len())
                    .is_some_and(|s| s.eq_ignore_ascii_case(name))
                    && !tail[name.len()..]
                        .starts_with(|ch: char| ch.is_alphanumeric() || ch == '_' || ch == '-')
            }) else {
                continue;
            };
            result
                .spans
                .push((start, pos + name.encode_utf16().count(), id));
            if id == 0 {
                result.ids = self.members.iter().map(|m| m.id).collect();
            } else if !result.ids.contains(&id) {
                result.ids.push(id);
            }
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn complete_mentions_need_no_newline_and_ambiguous_suffixes_do_not_broadcast() {
        let mut room = Data::new("Demo", "主持人").unwrap();
        room.add("测试", "agent", None, "", "").unwrap();
        room.add("测试龙娘", "agent", None, "", "").unwrap();
        assert_eq!(room.mentions("@测试龙娘").ids, [3]);
        assert_eq!(room.mentions("＠测试龙娘 请看 @测试龙娘").ids, [3]);
        assert_eq!(room.mentions("🐉@测试龙娘：进度").spans, [(2, 7, 3)]);
        for text in [
            "@测试龙娘们", "@测试-1", "@测试_X", "me@测试", "@@测试", "@alliance",
            "＠所有人群", "@所有人2", "@all123", "mail@example.com",
        ] {
            let parsed = room.mentions(text);
            assert!(parsed.ids.is_empty() && parsed.spans.is_empty(), "{text}");
        }
    }

    #[test]
    fn public_mentions_are_stable_unicode_and_unambiguous() {
        let mut d = Data::new("Demo", "主持人").unwrap();
        d.add("水", "agent", None, "", "").unwrap();
        d.add("水星", "agent", None, "", "").unwrap();
        d.add("QA Lead", "model", None, "local", "").unwrap();
        assert_eq!(d.mentions("😃请@水星，＠水 @qa lead! @水").ids, [3, 2, 4]);
        assert_eq!(d.mentions("😃请@水星，").spans, [(3, 6, 3)]);
        assert!(d.mentions("test@水 @水星人 @水-X").ids.is_empty());
        assert_eq!(d.mentions("@ALL").ids, [1, 2, 3, 4]);
        assert_eq!(d.mentions("@所有人 请看").ids, [1, 2, 3, 4]);
        for name in ["all", "所有人", "a@b", "＠"] {
            assert!(d.rename(2, name).is_err());
        }
        d.post(1, "@水 进度？").unwrap();
        d.rename(2, "前端").unwrap();
        d.rename(3, "水").unwrap();
        assert_eq!(d.messages[0]["mentions"], json!([2]));
        assert_eq!(d.messages[0]["text"], "@水 进度？");
    }
}
