use std::collections::{BTreeMap, HashSet};

use serde_json::Value;

pub const WORKER_ENV_OVERRIDES: &str = "HC_BOT_WORKER_ENV_OVERRIDES";
const MAX_PATH_UTF16_LEN: usize = 4096;
const MAX_ENV_VALUE_UTF16_LEN: usize = 4096;
const MAX_ENV_KEY_LEN: usize = 128;

const DANGEROUS_OVERRIDE_KEYS: &[&str] = &[
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "LD_AUDIT",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "DYLD_FRAMEWORK_PATH",
    "DYLD_FALLBACK_LIBRARY_PATH",
    "DYLD_FALLBACK_FRAMEWORK_PATH",
];

pub fn is_valid_path_arg(path: &str) -> bool {
    !path.is_empty()
        && path.starts_with('/')
        && path.encode_utf16().count() <= MAX_PATH_UTF16_LEN
        && !path.bytes().any(|b| b < 0x20 || b == 0x7f)
}

pub fn is_safe_env_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_ENV_KEY_LEN
        && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
}

pub fn is_safe_env_value(value: &str) -> bool {
    value.encode_utf16().count() <= MAX_ENV_VALUE_UTF16_LEN
        && !value.bytes().any(|b| b < 0x20 || b == 0x7f)
}

fn is_dangerous_override_key(key: &str) -> bool {
    DANGEROUS_OVERRIDE_KEYS
        .iter()
        .any(|blocked| blocked.eq_ignore_ascii_case(key))
}

fn is_inherited_sandbox_key(key: &str) -> bool {
    matches!(
        key,
        "TERM"
            | "TERM_PROGRAM"
            | "TERM_PROGRAM_VERSION"
            | "COLORTERM"
            | "LANG"
            | "TZ"
            | "NO_COLOR"
            | "CLICOLOR"
    ) || key
        .strip_prefix("LC_")
        .is_some_and(|rest| {
            !rest.is_empty()
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_uppercase() || b == b'_')
        })
}

fn is_stripped_host_key(key: &str) -> bool {
    key.starts_with("HERDR_BOT_") || key == WORKER_ENV_OVERRIDES || key == "HC_BOT_ATTEMPT_DIR"
}

pub fn parse_safe_env_overrides(raw: &Value) -> Result<BTreeMap<String, String>, String> {
    let Value::Object(map) = raw else {
        return Err("Invalid Worker environment overrides".to_string());
    };
    let mut parsed = BTreeMap::new();
    for (key, value) in map {
        let Some(text) = value.as_str() else {
            return Err("Invalid Worker environment overrides".to_string());
        };
        if !is_safe_env_key(key) || is_dangerous_override_key(key) || !is_safe_env_value(text) {
            return Err("Invalid Worker environment overrides".to_string());
        }
        parsed.insert(key.clone(), text.to_string());
    }
    Ok(parsed)
}

fn apply_attempt_environment(
    target: &mut BTreeMap<String, String>,
    cwd: &str,
    attempt_dir: &str,
) {
    target.insert("PWD".to_string(), cwd.to_string());
    target.insert("GIT_OPTIONAL_LOCKS".to_string(), "0".to_string());
    target.insert("CLAUDE_CODE_SILENT_TURN_REMINDER".to_string(), "0".to_string());
    target.insert("HC_BOT_ATTEMPT_DIR".to_string(), attempt_dir.to_string());
}

pub fn child_environment(
    env: &[(String, String)],
    cwd: &str,
    attempt_dir: &str,
    exe_dir: Option<&str>,
) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let mut raw_path = "";
    for (key, value) in env {
        if key == "PATH" {
            raw_path = value.as_str();
        }
        if is_inherited_sandbox_key(key) {
            out.insert(key.clone(), value.clone());
        }
    }

    let mut seen = HashSet::new();
    let mut path_entries = Vec::new();
    for part in raw_path.split(':') {
        if is_valid_path_arg(part) && seen.insert(part.to_string()) {
            path_entries.push(part.to_string());
        }
    }
    if let Some(dir) = exe_dir
        && is_valid_path_arg(dir)
        && seen.insert(dir.to_string())
    {
        path_entries.push(dir.to_string());
    }
    for sys_dir in ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] {
        if seen.insert(sys_dir.to_string()) {
            path_entries.push(sys_dir.to_string());
        }
    }
    out.insert("PATH".to_string(), path_entries.join(":"));
    out.insert("HOME".to_string(), attempt_dir.to_string());
    out.insert("TMPDIR".to_string(), attempt_dir.to_string());
    apply_attempt_environment(&mut out, cwd, attempt_dir);
    out
}

pub fn host_environment(
    env: &[(String, String)],
    cwd: &str,
    attempt_dir: &str,
    use_overrides: bool,
) -> Result<BTreeMap<String, String>, String> {
    let mut merged: BTreeMap<String, String> = env.iter().cloned().collect();
    if use_overrides {
        let raw = merged
            .get(WORKER_ENV_OVERRIDES)
            .map(String::as_str)
            .unwrap_or("null");
        let parsed_json: Value = serde_json::from_str(raw)
            .map_err(|_| "Invalid Worker environment overrides".to_string())?;
        let overrides = parse_safe_env_overrides(&parsed_json)?;
        for (key, value) in overrides {
            merged.insert(key, value);
        }
    }
    merged.retain(|key, _| !is_stripped_host_key(key));
    apply_attempt_environment(&mut merged, cwd, attempt_dir);
    Ok(merged)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn validates_paths_keys_and_values() {
        assert!(is_valid_path_arg("/tmp/worktree"));
        assert!(!is_valid_path_arg(""));
        assert!(!is_valid_path_arg("relative/path"));
        assert!(!is_valid_path_arg("/tmp/bad\npath"));
        assert!(!is_valid_path_arg("/tmp/bad\0path"));
        assert!(!is_valid_path_arg(&format!("/{}", "a".repeat(4096))));

        assert!(is_safe_env_key("HTTPS_PROXY"));
        assert!(is_safe_env_key("_PRIVATE_1"));
        assert!(!is_safe_env_key(""));
        assert!(!is_safe_env_key("1BAD"));
        assert!(!is_safe_env_key("BAD-KEY"));
        assert!(!is_safe_env_key(&"A".repeat(129)));

        assert!(is_safe_env_value(""));
        assert!(is_safe_env_value("http://localhost:7897"));
        assert!(!is_safe_env_value("line1\nline2"));
        assert!(!is_safe_env_value("null\0byte"));
        assert!(!is_safe_env_value(&"x".repeat(4097)));
    }

    #[test]
    fn parse_safe_env_overrides_rejects_invalid_and_dangerous_keys() {
        assert!(parse_safe_env_overrides(&json!(null)).is_err());
        assert!(parse_safe_env_overrides(&json!([])).is_err());
        assert!(parse_safe_env_overrides(&json!({ "BAD-KEY": "1" })).is_err());
        assert!(parse_safe_env_overrides(&json!({ "OK": 123 })).is_err());
        assert!(parse_safe_env_overrides(&json!({ "OK": "a\nb" })).is_err());
        assert!(parse_safe_env_overrides(&json!({ "OK": "a\0b" })).is_err());
        assert!(parse_safe_env_overrides(&json!({ "LD_PRELOAD": "/tmp/evil.so" })).is_err());
        assert!(
            parse_safe_env_overrides(&json!({ "DYLD_INSERT_LIBRARIES": "/tmp/evil.dylib" }))
                .is_err()
        );
        assert!(parse_safe_env_overrides(&json!({})).unwrap().is_empty());

        let parsed =
            parse_safe_env_overrides(&json!({ "NO_PROXY": "localhost", "CUSTOM": "1" })).unwrap();
        assert_eq!(parsed.get("NO_PROXY").map(String::as_str), Some("localhost"));
        assert_eq!(parsed.get("CUSTOM").map(String::as_str), Some("1"));
    }

    #[test]
    fn host_environment_merges_overrides_and_strips_sensitive_keys() {
        let overrides = json!({
            "NO_PROXY": "configured",
            "LITELLM_LOCAL_MODEL_COST_MAP": "1",
            "HERDR_BOT_OTHER_SECRET": "secret",
            "HC_BOT_ATTEMPT_DIR": "spoofed",
        })
        .to_string();
        let env = vec![
            ("HOME".into(), "/Users/test".into()),
            ("ZDOTDIR".into(), "/Users/test/.zsh".into()),
            ("PATH".into(), "/usr/bin:/bin".into()),
            ("NO_PROXY".into(), "host".into()),
            ("HTTPS_PROXY".into(), "http://localhost:7897".into()),
            ("HERDR_BOT_TOKEN".into(), "daemon-token".into()),
            ("HC_BOT_ATTEMPT_DIR".into(), "stale".into()),
            (WORKER_ENV_OVERRIDES.into(), overrides),
        ];
        let result = host_environment(&env, "/wt", "/att", true).unwrap();
        assert_eq!(result.get("NO_PROXY").map(String::as_str), Some("configured"));
        assert_eq!(
            result.get("LITELLM_LOCAL_MODEL_COST_MAP").map(String::as_str),
            Some("1")
        );
        assert_eq!(result.get("ZDOTDIR").map(String::as_str), Some("/Users/test/.zsh"));
        assert_eq!(result.get("PWD").map(String::as_str), Some("/wt"));
        assert_eq!(result.get("HC_BOT_ATTEMPT_DIR").map(String::as_str), Some("/att"));
        assert_eq!(result.get("GIT_OPTIONAL_LOCKS").map(String::as_str), Some("0"));
        assert_eq!(
            result
                .get("CLAUDE_CODE_SILENT_TURN_REMINDER")
                .map(String::as_str),
            Some("0")
        );
        assert!(!result.contains_key("HERDR_BOT_TOKEN"));
        assert!(!result.contains_key("HERDR_BOT_OTHER_SECRET"));
        assert!(!result.contains_key(WORKER_ENV_OVERRIDES));

        assert!(host_environment(&[], "/wt", "/att", true).is_err());
    }

    #[test]
    fn child_environment_filters_and_dedups_path() {
        let env = vec![
            ("TERM".into(), "xterm-256color".into()),
            ("LC_ALL".into(), "en_US.UTF-8".into()),
            ("LC_bad".into(), "skip".into()),
            ("HTTPS_PROXY".into(), "http://localhost:7897".into()),
            ("HERDR_BOT_TOKEN".into(), "secret".into()),
            ("PATH".into(), "/opt/bin:relative:/usr/bin:/opt/bin".into()),
        ];
        let result = child_environment(&env, "/wt", "/att", Some("/custom/bin"));
        assert_eq!(result.get("TERM").map(String::as_str), Some("xterm-256color"));
        assert_eq!(result.get("LC_ALL").map(String::as_str), Some("en_US.UTF-8"));
        assert!(!result.contains_key("LC_bad"));
        assert!(!result.contains_key("HTTPS_PROXY"));
        assert!(!result.contains_key("HERDR_BOT_TOKEN"));
        assert_eq!(result.get("HOME").map(String::as_str), Some("/att"));
        assert_eq!(result.get("TMPDIR").map(String::as_str), Some("/att"));
        assert_eq!(result.get("PWD").map(String::as_str), Some("/wt"));
        assert_eq!(result.get("HC_BOT_ATTEMPT_DIR").map(String::as_str), Some("/att"));
        assert_eq!(
            result.get("PATH").map(String::as_str),
            Some("/opt/bin:/usr/bin:/custom/bin:/bin:/usr/sbin:/sbin")
        );
    }
}
