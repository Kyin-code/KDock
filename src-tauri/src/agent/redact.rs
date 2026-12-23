//! Produce public copies for approval, history, UI and model context.
//! Never mutate the arguments passed to the native executor.
use super::store::Event;
use serde_json::Value;
const MASK: &str = "[已隐藏]";

#[derive(Default)]
pub(super) struct Secrets {
    literals: Vec<String>,
}
fn confidential(tool: &str, key: &str) -> bool {
    let key = key.to_ascii_lowercase().replace('-', "_");
    matches!(
        key.as_str(),
        "password"
            | "passphrase"
            | "passwd"
            | "authorization"
            | "cookie"
            | "set_cookie"
            | "apikey"
            | "api_key"
            | "private_key"
            | "secret"
            | "token"
            | "access_token"
            | "refresh_token"
            | "client_secret"
            | "auth_token"
            | "x_api_key"
            | "privatekey"
            | "accesstoken"
            | "refreshtoken"
            | "clientsecret"
            | "authtoken"
            | "pairingcode"
            | "bearer"
            | "pairing_code"
    ) || matches!(
        (tool, key.as_str()),
        ("adb_pair", "code") | ("ssh_run", "key")
    )
}
impl Secrets {
    fn add(&mut self, v: &str) {
        if v.is_empty() || v == MASK {
            return;
        }
        if !self.literals.iter().any(|x| x == v) {
            self.literals.push(v.to_owned());
        }
    }
    fn scan(&mut self, tool: &str, v: &Value, hidden: bool) {
        match v {
            Value::Object(m) => {
                let op = m.get("tool").and_then(Value::as_str).unwrap_or(tool);
                let password_field = op == "browser_fill"
                    && ["selector", "text"].iter().any(|k| {
                        let label = m
                            .get(*k)
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_lowercase();
                        ["password", "passcode", "token", "密码", "验证码"]
                            .iter()
                            .any(|p| label.contains(p))
                    });
                for (k, v) in m {
                    let secret = hidden
                        || confidential(tool, k)
                        || confidential(op, k)
                        || (password_field && k == "value");
                    if k == "url" {
                        if let Some(url) = v.as_str().and_then(|s| url::Url::parse(s).ok()) {
                            if let Some(pass) = url.password() {
                                self.add(pass);
                                self.add(v.as_str().unwrap_or_default());
                            }
                            for (name, value) in url.query_pairs() {
                                if confidential(op, &name) {
                                    self.add(&value);
                                    self.add(v.as_str().unwrap_or_default());
                                }
                            }
                        }
                    }
                    self.scan(if k == "args" { op } else { tool }, v, secret);
                }
            }
            Value::Array(a) => {
                for elem in a {
                    self.scan(tool, elem, hidden);
                }
            }
            Value::String(s) if hidden => {
                self.add(s);
                let quoted = v.to_string();
                self.add(&quoted[1..quoted.len() - 1]);
                if let Some(token) = s.strip_prefix("Bearer ") {
                    self.add(token);
                }
            }
            Value::Number(n) if hidden => self.add(&n.to_string()),
            _ => {}
        }
    }
    pub fn learn(&mut self, tool: &str, v: &Value) {
        self.scan(tool, v, false);
        self.literals.sort_by_key(|s| std::cmp::Reverse(s.len()));
    }
    pub fn text(&self, raw: &str) -> String {
        if self.literals.is_empty() {
            return raw.to_owned();
        }
        // Only search the source. A short secret must not be replaced again
        // inside a marker introduced by a previous replacement.
        if self.literals.len() == 1 {
            return raw.replace(&self.literals[0], MASK);
        }
        self.public_prefix(raw, true).0
    }

    // At a streaming boundary, the suffix may be the start of a longer
    // known literal. Hold just that suffix until the next chunk resolves it.
    fn public_prefix(&self, raw: &str, finished: bool) -> (String, usize) {
        let mut out = String::new();
        let mut start = 0;
        for (i, _) in raw.char_indices() {
            if i < start {
                continue;
            }
            let rest = &raw[i..];
            // Longest first, including when a shorter literal is already complete.
            for value in &self.literals {
                if !finished && rest.len() < value.len() && value.starts_with(rest) {
                    out.push_str(&raw[start..i]);
                    return (out, i);
                }
                if rest.starts_with(value.as_str()) {
                    out.push_str(&raw[start..i]);
                    out.push_str(MASK);
                    start = i + value.len();
                    break;
                }
            }
        }
        out.push_str(&raw[start..]);
        (out, raw.len())
    }

    pub fn drain_public(&self, buffer: &mut String, finished: bool) -> String {
        if self.literals.is_empty() {
            return std::mem::take(buffer);
        }
        let (public, consumed) = self.public_prefix(buffer, finished);
        buffer.drain(..consumed);
        public
    }

    fn mask(&self, tool: &str, v: &mut Value) {
        match v {
            Value::Object(m) => {
                let nested = m
                    .get("tool")
                    .and_then(Value::as_str)
                    .unwrap_or(tool)
                    .to_owned();
                for (key, val) in m {
                    if confidential(tool, key) || confidential(&nested, key) {
                        *val = Value::String(MASK.into());
                    } else {
                        self.mask(if key == "args" { &nested } else { tool }, val);
                    }
                }
            }
            Value::String(s) => *s = self.text(s),
            Value::Array(a) => {
                for child in a {
                    self.mask(tool, child);
                }
            }
            _ => {}
        }
    }
    pub fn args(&self, tool: &str, raw: &Value) -> Value {
        let mut copy = raw.clone();
        self.mask(tool, &mut copy);
        copy
    }
}

pub(super) fn safe_args(tool: &str, raw: &Value) -> Value {
    let mut secrets = Secrets::default();
    secrets.learn(tool, raw);
    secrets.args(tool, raw)
}

// Read-time protection for pre-upgrade event lines. The original JSONL is not rewritten.
pub(super) fn history(events: &mut [Event]) {
    let mut known = Secrets::default();
    for event in events.iter() {
        if let Event::ToolCall { name, args, .. } = event {
            known.learn(name, args);
        }
    }
    for e in events {
        match e {
            Event::ToolCall { name, args, .. } => known.mask(name, args),
            Event::ToolResult { text, .. }
            | Event::Summary { text, .. }
            | Event::Note { text, .. } => *text = known.text(text),
            Event::Assistant {
                text, reasoning, ..
            } => {
                *text = known.text(text);
                *reasoning = known.text(reasoning);
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn streamed_literals_match_whole_text_at_every_utf8_cut() {
        let mut known = Secrets::default();
        known.learn("ssh_run", &json!({"password":"密值", "key":"密值-🙂-42"}));
        let raw = "普通 密值-🙂-42 和 密值 末尾密";
        let expected = "普通 [已隐藏] 和 [已隐藏] 末尾密";
        assert_eq!(known.text(raw), expected);
        for (i, _) in raw.char_indices() {
            let mut buffer = raw[..i].to_owned();
            let mut sent = known.drain_public(&mut buffer, false);
            assert!(expected.starts_with(&sent));
            buffer.push_str(&raw[i..]);
            sent.push_str(&known.drain_public(&mut buffer, false));
            sent.push_str(&known.drain_public(&mut buffer, true));
            assert_eq!(sent, expected);
            assert!(buffer.is_empty());
        }
    }

    #[test]
    fn public_copies_hide_secrets_on_denial_error_success_and_spill() {
        let marker = "SYNTHETIC_PASSWORD_718";
        for (tool, args) in [
            ("ssh_run", json!({"password":marker,"cmd":"read status"})),
            ("adb_pair", json!({"code":marker})),
            (
                "screen_open",
                json!({"url":format!("rtsp://user:{marker}@example.invalid/")}),
            ),
            (
                "mcp__example__read",
                json!({"headers":{"Authorization":format!("Bearer {marker}")}}),
            ),
        ] {
            let mut known = Secrets::default();
            known.learn(tool, &args);
            assert!(!known.args(tool, &args).to_string().contains(marker));
            assert!(args.to_string().contains(marker));
            for result in ["denied", "error", "success"] {
                let text = known.text(&format!("{result} {marker} {}", "日志".repeat(8000)));
                let mut saved = false;
                let output = super::super::tool_output::render(tool, &text, 8000, |raw| {
                    saved = true;
                    assert!(!raw.contains(marker));
                    Some("page.txt".into())
                });
                assert!(saved && !output.contains(marker));
            }
        }
    }
    #[test]
    fn invalid_json_and_password_fields_do_not_echo_raw_values() {
        let invalid = super::super::llm::ToolCall {
            id: "x".into(),
            name: "ssh_run".into(),
            raw_args: "{\"password\":\"SYNTHETIC_PASSWORD\",".into(),
        };
        assert!(!invalid
            .parse_args()
            .unwrap_err()
            .contains("SYNTHETIC_PASSWORD"));
        let args = json!({"selector":"input[type=password]","value":"SYNTHETIC_PASSWORD"});
        assert!(!safe_args("browser_fill", &args)
            .to_string()
            .contains("SYNTHETIC_PASSWORD"));
    }

    #[test]
    fn old_history_and_nested_calls_cannot_replay_credentials() {
        let mut events = vec![
            Event::ToolCall {
                id: "old".into(),
                name: "tool_batch".into(),
                args: json!({"ops":[{"tool":"adb_pair","args":{"code":"SYNTHETIC_CODE"}}]}),
                ts: 0,
            },
            Event::ToolResult {
                id: "old".into(),
                name: "adb_pair".into(),
                ok: false,
                text: "denied SYNTHETIC_CODE".into(),
                ts: 0,
            },
        ];
        history(&mut events);
        assert!(!serde_json::to_string(&events)
            .unwrap()
            .contains("SYNTHETIC_CODE"));
    }
}
