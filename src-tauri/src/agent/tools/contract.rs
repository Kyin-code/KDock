//! The advertised built-in contract also gates native and WebView dispatch.
use super::{is_dangerous, is_mutating_for_readonly, ToolDef};
use serde_json::{json, Value};

pub(super) fn limits(def: &mut ToolDef) {
    let name = def.name;
    // A misspelled selector must not fall back to the current slot or all sessions.
    if name.starts_with("port_")
        || name.starts_with("screen_")
        || matches!(
            name,
            "link_open"
                | "firmware_upgrade"
                | "flash"
                | "ocr_read"
                | "edithere_status"
                | "edithere_annotate"
                | "edithere_export"
        )
    {
        def.schema["additionalProperties"] = json!(false);
    }
    let Some(props) = def.schema["properties"].as_object_mut() else {
        return;
    };
    for (key, field) in props {
        let range: Option<(u64, u64)> = match (name, key.as_str()) {
            (_, "slot_id" | "baud") => Some((1, u32::MAX as u64)),
            (_, "remote_port" | "local_port") => Some((0, 65535)),
            ("screen_open" | "scope_connect" | "ssh_run", "port") => Some((1, 65535)),
            ("screen_open", "quality") => Some((20, 95)),
            ("screen_open", "fps") => Some((1, 60)),
            ("screen_open", "width" | "height") => Some((1, u32::MAX as u64)),
            ("screen_pointer", "x" | "y") => Some((0, u16::MAX as u64)),
            ("desktop_action", "command_id") => Some((0, u32::MAX as u64)),
            (n, "session") if n.starts_with("screen_") => Some((1, u32::MAX as u64)),
            ("scope_measure" | "scope_waveform" | "scope_control", "channel") => Some((1, 4)),
            ("link_read", "max_bytes") => Some((1, 1_048_576)),
            ("link_read", "timeout_ms" | "idle_ms") => Some((0, 600_000)),
            ("edithere_annotate", "timeout_s") => Some((5, 600)),
            ("agent_wait", "seconds") => Some((1, 86_400)),
            ("la_capture", "samples") => Some((1, 20_000_000)),
            _ => None,
        };
        if let Some((min, max)) = range {
            field["minimum"] = json!(min);
            field["maximum"] = json!(max);
        }
        if key == "ops" && matches!(name, "tool_batch" | "parallel_read") {
            field["minItems"] = json!(1);
            field["maxItems"] = json!(8);
        }
        if matches!(
            (name, key.as_str()),
            ("workspace_read", "paths") | ("edithere_annotate", "images")
        ) {
            field["minItems"] = json!(1);
            field["maxItems"] = json!(16);
        }
    }
}

fn validate_at(schema: &Value, value: &Value, path: &str) -> Result<(), String> {
    if let Some(choices) = schema["oneOf"].as_array() {
        return if choices
            .iter()
            .filter(|s| validate_at(s, value, path).is_ok())
            .count()
            == 1
        {
            Ok(())
        } else {
            Err(format!("{path} 不符合选项类型"))
        };
    }
    let matches = match schema["type"].as_str() {
        Some("object") => value.is_object(),
        Some("array") => value.is_array(),
        Some("string") => value.is_string(),
        Some("integer") => value.is_i64() || value.is_u64(),
        Some("boolean") => value.is_boolean(),
        Some("number") => value.is_number(),
        _ => false,
    };
    if !matches {
        return Err(format!("{path} 参数类型无效，应为 {}", schema["type"]));
    }
    if schema["enum"]
        .as_array()
        .is_some_and(|choices| !choices.contains(value))
    {
        return Err(format!("{path} 不在允许的选项中"));
    }
    if let Some(s) = value.as_str() {
        if schema["minLength"]
            .as_u64()
            .is_some_and(|min| (s.trim().chars().count() as u64) < min)
            || schema["maxLength"]
                .as_u64()
                .is_some_and(|max| s.chars().count() as u64 > max)
        {
            return Err(format!("{path} 长度不符合要求"));
        }
    }
    if let Some(n) = value.as_f64() {
        if schema["minimum"].as_f64().is_some_and(|min| n < min)
            || schema["maximum"].as_f64().is_some_and(|max| n > max)
        {
            return Err(format!("{path} 超出允许范围"));
        }
    }
    if let Some(obj) = value.as_object() {
        if let Some(required) = schema["required"].as_array() {
            for key in required.iter().filter_map(Value::as_str) {
                if !obj.contains_key(key) {
                    return Err(format!("{path} 缺少 {key}"));
                }
            }
        }
        if let Some(props) = schema["properties"].as_object() {
            if schema["additionalProperties"] == false
                && obj.keys().any(|key| !props.contains_key(key))
            {
                return Err(format!("{path} 有未声明的参数"));
            }
            for (key, child) in props {
                if let Some(arg) = obj.get(key) {
                    validate_at(child, arg, &format!("{path}.{key}"))?;
                }
            }
        }
    }
    if let Some(array) = value.as_array() {
        let len = array.len() as u64;
        if schema["minItems"].as_u64().is_some_and(|min| len < min)
            || schema["maxItems"].as_u64().is_some_and(|max| len > max)
        {
            return Err(format!("{path} 元素数量超限"));
        }
        if let Some(item) = schema.get("items") {
            for (idx, arg) in array.iter().enumerate() {
                validate_at(item, arg, &format!("{path}[{idx}]"))?;
            }
        }
    }
    Ok(())
}

pub(super) fn validate(def: &ToolDef, args: &Value) -> Result<(), String> {
    if args["remote_port"] == 0
        && (def.name == "firmware_upgrade"
            || (matches!(def.name, "link_open" | "port_open") && args["mode"] != "udp"))
    {
        return Err("远端端口必须大于 0".into());
    }
    if matches!(def.name, "adb_pair" | "adb_connect") && args.get("port").is_some() {
        // Older callers supply a numeric port even though the UI exports a string.
        let port = args["port"]
            .as_u64()
            .or_else(|| args["port"].as_str()?.trim().parse().ok());
        if !matches!(port, Some(1..=65535)) {
            return Err("ADB 端口无效".into());
        }
        if let Some(n) = args["port"].as_u64() {
            let mut normalized = args.clone();
            normalized["port"] = json!(n.to_string());
            return validate_at(&def.schema, &normalized, def.name);
        }
    }
    validate_at(&def.schema, args, def.name)?;
    if def.name == "edithere_annotate"
        && (args.get("images").is_some() == args.get("image_path").is_some())
    {
        return Err("请提供 image_path 或 images 中的一项".into());
    }
    Ok(())
}

#[derive(Debug, PartialEq)]
pub(super) enum Access {
    Deny,
    Ask,
    Allow,
}

pub(super) fn access(name: &str, permission: &str, approved: impl FnOnce() -> bool) -> Access {
    let sensitive = is_dangerous(name) || name.starts_with("mcp__");
    if permission == "read" && (sensitive || is_mutating_for_readonly(name)) {
        return Access::Deny;
    }
    if sensitive && permission != "auto" && !approved() {
        Access::Ask
    } else {
        Access::Allow
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::tools::{catalog, parallel_safe};
    fn audit(s: &Value) {
        if let Some(branches) = s["oneOf"].as_array() {
            for branch in branches {
                audit(branch);
            }
            return;
        }
        assert!(
            matches!(
                s["type"].as_str(),
                Some("object" | "string" | "integer" | "boolean" | "number" | "array")
            ),
            "{s}"
        );
        if s["type"] == "array" {
            audit(&s["items"]);
        }
        if let Some(required) = s["required"].as_array() {
            for name in required {
                assert!(s["properties"].get(name.as_str().unwrap()).is_some(), "{s}");
            }
        }
        if let Some(props) = s["properties"].as_object() {
            for entry in props.values() {
                audit(entry);
            }
        }
    }
    #[test]
    fn every_tool_has_a_unique_portable_name_and_consistent_schema() {
        let mut names = std::collections::HashSet::new();
        let all = catalog();
        for d in &all {
            assert!(names.insert(d.name), "duplicate {}", d.name);
            assert!(
                !d.name.is_empty()
                    && d.name.len() <= 64
                    && d.name
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
            );
            assert!(!d.description.trim().is_empty());
            assert_eq!(d.schema["type"], "object", "{}", d.name);
            assert!(d.schema["properties"].is_object(), "{}", d.name);
            audit(&d.schema);
            if parallel_safe(d.name) {
                assert_eq!(access(d.name, "read", || true), Access::Allow);
            }
        }
        let find = |name| &all.iter().find(|d| d.name == name).unwrap().schema;
        assert_eq!(find("tool_batch"), find("parallel_read"));
    }
    #[test]
    fn readonly_precedes_stored_approval_for_every_mutation() {
        for name in [
            "flash",
            "workspace_write",
            "scope",
            "scope_control",
            "scope_connect",
            "screen_shot",
            "screen_ocr",
            "adb_pair",
            "adb_connect",
            "adb_pull",
            "flow_stop",
            "screen_close",
            "mcp__other__change",
            "skill_delete",
        ] {
            assert_eq!(
                access(name, "read", || panic!("must not consult prior grants")),
                Access::Deny,
                "{name}"
            );
        }
        assert_eq!(access("flash", "ask", || false), Access::Ask);
        assert_eq!(access("port_write", "ask", || true), Access::Allow);
        assert_eq!(access("port_write", "unknown", || false), Access::Ask);
        assert_eq!(access("port_state", "read", || false), Access::Allow);
    }
    #[test]
    fn visual_tools_reject_unknown_fields_and_enforce_bounds_before_approval() {
        let all = catalog();
        let check = |name, args| validate(all.iter().find(|d| d.name == name).unwrap(), &args);
        let draw = "edithere_annotate";
        for name in ["ocr_read", "edithere_status", "edithere_export", draw] {
            assert_eq!(
                all.iter().find(|d| d.name == name).unwrap().schema["additionalProperties"],
                false
            );
            assert_eq!(parallel_safe(name), name != draw);
            assert_eq!(
                access(name, "read", || true),
                if name == draw {
                    Access::Deny
                } else {
                    Access::Allow
                }
            );
        }
        assert_eq!(access(draw, "ask", || false), Access::Ask);
        assert!(check("ocr_read", json!({"path":"test.png","lang":"zh"})).is_ok());
        assert!(check("ocr_read", json!({"path":"test.png","lang":"de"})).is_err());
        assert!(check("edithere_status", json!({"start":true})).is_err());
        assert!(check("edithere_export", json!({"path":" "})).is_err());
        for args in [
            json!({}),
            json!({"images":[]}),
            json!({"images":[" "]}),
            json!({"image_path":"x","images":["y"]}),
            json!({"images":vec!["x";17]}),
            json!({"image_path":"x","timeout_s":4}),
            json!({"image_path":"x","timeout_s":601}),
            json!({"image_path":"x","title":"字".repeat(201)}),
            json!({"image_path":"x","save_as":"other.json"}),
        ] {
            assert!(check(draw, args).is_err());
        }
        assert!(check(draw, json!({"image_path":"x","timeout_s":5})).is_ok());
        assert!(check(draw, json!({"images":vec!["x";16],"timeout_s":600})).is_ok());
    }
    #[test]
    fn malformed_calls_cannot_wrap_ports_or_fall_back_to_another_slot() {
        let check = |name, args| {
            validate(
                &catalog().into_iter().find(|d| d.name == name).unwrap(),
                &args,
            )
        };
        assert!(check("port_write", json!({"slot_id":4294967297_u64,"data":"x"})).is_err());
        assert!(check("port_close", json!({"slot_id":0})).is_err());
        assert!(check("port_write", json!({"slotId":2,"data":"x"})).is_err());
        assert!(check("screen_close", json!({"session_id":1})).is_err());
        assert!(check("screen_pointer", json!({"session":1,"x":65536,"y":10})).is_err());
        assert!(check("link_open", json!({"mode":"tcp","remote_port":0})).is_err());
        assert!(check("link_open", json!({"mode":"udp","remote_port":0})).is_ok());
        assert!(check("link_open", json!({"mode":"tcp","remote_port":65537})).is_err());
        assert!(check("link_open", json!({"mode":"none"})).is_err());
        assert!(check(
            "adb_pair",
            json!({"host":"local","port":"70000","code":"test"})
        )
        .is_err());
        assert!(check("adb_connect", json!({"host":"local","port":5555})).is_ok());
        assert!(check("tool_batch", json!({"ops":[{"args":{}}]})).is_err());
        assert!(check("port_write", json!({"slot_id":1,"data":"ok"})).is_ok());
    }
}
