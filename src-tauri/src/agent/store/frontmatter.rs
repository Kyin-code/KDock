//! 只解析 KDock 使用的 YAML 头字段。未知嵌套结构、标签和锚点不展开。
//! 缺少结束行时全文仍是正文；索引和显式读取使用同一个头长度限制。
use std::collections::BTreeMap;

pub(super) const MAX_HEADER: usize = 16 * 1024;

#[derive(Default, Debug)]
pub(super) struct Header {
    pub fields: BTreeMap<String, String>,
    pub tags: Vec<String>,
    pub triggers: Vec<String>,
}

fn scalar(raw: &str) -> String {
    let s = raw.trim();
    if s.starts_with('"') && s.ends_with('"') && s.len() >= 2 {
        return serde_json::from_str::<String>(s).unwrap_or_else(|_| s[1..s.len() - 1].into());
    }
    if s.starts_with('\'') && s.ends_with('\'') && s.len() >= 2 {
        return s[1..s.len() - 1].replace("''", "'");
    }
    s.to_owned()
}

// 注释和分隔符只在引号外生效。句子中的撇号不打开引号。
fn tokens(s: &str, list: bool) -> Vec<&str> {
    let mut parts = Vec::new();
    let (mut start, mut quote, mut escaped) = (0, None, false);
    let mut prev = ' ';
    let mut chars = s.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        if escaped {
            escaped = false;
        } else if let Some(q) = quote {
            if q == '"' && c == '\\' {
                escaped = true;
            } else if c == q {
                if q == '\'' && chars.peek().is_some_and(|(_, next)| *next == q) {
                    chars.next();
                } else {
                    quote = None;
                }
            }
        } else if matches!(c, '"' | '\'')
            && (prev.is_whitespace() || matches!(prev, '[' | ',' | '，') || i == start)
        {
            quote = Some(c);
        } else if c == '#' && prev.is_whitespace() {
            parts.push(&s[start..i]);
            return parts;
        } else if list && matches!(c, ',' | '，') {
            parts.push(&s[start..i]);
            start = i + c.len_utf8();
        }
        prev = c;
    }
    parts.push(&s[start..]);
    parts
}

fn add_item(out: &mut Vec<String>, raw: &str) {
    let value = scalar(raw);
    let v = value.trim();
    if !v.is_empty() && out.len() < 32 && !out.iter().any(|s| s == v) {
        out.push(v.chars().take(160).collect());
    }
}

fn sequence(first: &str, lines: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    if first.is_empty() {
        for s in lines {
            if let Some(item) = s.trim().strip_prefix("- ") {
                add_item(&mut out, tokens(item, false)[0]);
            }
        }
    } else {
        let mut values = first.to_owned();
        if first.starts_with('[') && !first.ends_with(']') {
            for line in lines {
                values.push(' ');
                values.push_str(tokens(line.trim(), false)[0].trim());
            }
        }
        let values = values.trim();
        let values = values
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .unwrap_or(values);
        for item in tokens(values, true) {
            add_item(&mut out, item);
        }
    }
    out
}

fn block(lines: &[&str], style: &str) -> String {
    let indent = lines
        .iter()
        .find(|l| !l.trim().is_empty())
        .map(|l| l.len() - l.trim_start().len())
        .unwrap_or(0);
    let mut value = String::new();
    let mut was_text = false;
    for line in lines {
        let s = line.get(indent..).unwrap_or(line).trim_end();
        if s.is_empty() {
            value.push('\n');
            was_text = false;
            continue;
        }
        if was_text {
            value.push(if style.starts_with('>') { ' ' } else { '\n' });
        }
        value.push_str(s);
        was_text = true;
    }
    if style.ends_with('-') {
        value.truncate(value.trim_end().len());
    } else if !value.is_empty() {
        if !style.ends_with('+') {
            value.truncate(value.trim_end().len());
        }
        value.push('\n');
    }
    value
}

pub(super) fn parse(input: &str) -> (Header, &str) {
    let t = input.strip_prefix('\u{feff}').unwrap_or(input);
    let plain = || (Header::default(), t);
    let Some((line, rest)) = t.split_once('\n') else {
        return plain();
    };
    if line.trim_end() != "---" {
        return plain();
    }
    let mut end = 0;
    let mut found = None;
    for line in rest.split_inclusive('\n') {
        if end + line.len() > MAX_HEADER {
            break;
        }
        if matches!(line.trim_end(), "---" | "...") {
            found = Some(end + line.len());
            break;
        }
        end += line.len();
    }
    let Some(body) = found else { return plain() };
    let lines: Vec<_> = rest[..end].lines().collect();
    let mut result = Header::default();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        i += 1;
        if line.starts_with(char::is_whitespace) || line.starts_with('#') {
            continue;
        }
        let Some((key, v)) = line.split_once(':') else {
            continue;
        };
        let key = scalar(key).to_ascii_lowercase();
        if key.is_empty() {
            continue;
        }
        let v = tokens(v.trim(), false)[0].trim();
        let start = i;
        while i < lines.len()
            && (lines[i].is_empty()
                || lines[i].starts_with(char::is_whitespace)
                || lines[i].starts_with("- "))
        {
            i += 1;
        }
        let following = &lines[start..i];
        let value = match key.as_str() {
            "tags" | "triggers" => {
                let items = sequence(v, following);
                let joined = items.join(", ");
                if key == "tags" {
                    result.tags = items;
                } else {
                    result.triggers = items;
                }
                joined
            }
            _ if matches!(v, ">" | ">-" | ">+" | "|" | "|-" | "|+") => block(following, v),
            _ if !v.is_empty() && !v.starts_with(['\'', '"']) && !following.is_empty() => {
                let mut s = v.to_owned();
                for line in following {
                    let l = tokens(line.trim(), false)[0].trim();
                    if !l.is_empty() {
                        s.push(' ');
                        s.push_str(l);
                    }
                }
                s
            }
            _ => scalar(v),
        };
        result.fields.insert(key, value);
    }
    (result, rest[body..].trim_start_matches(['\r', '\n']))
}

pub(crate) fn parse_frontmatter(s: &str) -> (BTreeMap<String, String>, String) {
    let (metadata, body) = parse(s);
    (metadata.fields, body.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bom_comments_quoted_values_and_sequences() {
        let (m,body)=parse("\u{feff}---\r\nname: 'Kit: It''s #1' # note\r\nscope: workspace\r\ndescription: \"read: a # b\"\r\ntags: [\"a,b\", B, B, 'C # D']\r\ntriggers:\r\n  - 'read, me'\r\n  - 扫描 # note\r\n...\r\n正文");
        assert_eq!(m.fields["name"], "Kit: It's #1");
        assert_eq!(m.fields["description"], "read: a # b");
        assert_eq!(m.fields["scope"], "workspace");
        assert_eq!(m.tags, ["a,b", "B", "C # D"]);
        assert_eq!(m.triggers, ["read, me", "扫描"]);
        assert_eq!(body, "正文");
    }
    #[test]
    fn multiline_descriptions_and_unknown_nested_data() {
        let (m,b)=parse("---\nname: tool\nother:\n  name: not-the-name\ndescription: >-\n  read: this\n  the #1 rule\n\n  safely\nnotes: |-\n  A\n  B\ntags: [a,\n  'b, c']\ntriggers: 开始，停止\n---\nbody\n---");
        assert_eq!(m.fields["name"], "tool");
        assert_eq!(m.fields["description"], "read: this the #1 rule\nsafely");
        assert_eq!(m.fields["notes"], "A\nB");
        assert_eq!(m.tags, ["a", "b, c"]);
        assert_eq!(m.triggers, ["开始", "停止"]);
        assert_eq!(b, "body\n---");
    }
    #[test]
    fn no_false_delimiters_or_expansion() {
        for s in [
            "---abc\nname: hidden\n---\na",
            "---\nname: bad\n---more",
            "plain\n---\nx: y\n---",
        ] {
            let (m, b) = parse(s);
            assert!(m.fields.is_empty());
            assert_eq!(b, s);
        }
        let large = format!("---\nname: {}\n---\na", "中".repeat(MAX_HEADER));
        assert!(parse(&large).0.fields.is_empty());
        assert_eq!(parse("---\nname: 'x\ntags: a, b\n---").0.tags, ["a", "b"]);
    }
}
