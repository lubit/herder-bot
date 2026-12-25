use std::collections::{BTreeMap, HashMap};
use std::env;
use std::path::{Path, PathBuf};

use serde::Serialize;

#[derive(Debug, Default, Clone)]
pub struct ParsedArgs {
    pub positional: Vec<String>,
    pub flags: HashMap<String, Vec<String>>,
}

impl ParsedArgs {
    pub fn first(&self, key: &str) -> Option<&str> {
        self.flags.get(key).and_then(|v| v.first()).map(String::as_str)
    }

    pub fn all(&self, key: &str) -> Vec<String> {
        self.flags.get(key).cloned().unwrap_or_default()
    }

    pub fn has(&self, key: &str) -> bool {
        self.flags.contains_key(key)
    }
}

pub fn parse_flags(args: &[String]) -> ParsedArgs {
    let mut parsed = ParsedArgs::default();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if !arg.starts_with("--") || arg == "--" {
            parsed.positional.push(arg.clone());
            i += 1;
            continue;
        }
        let rest = &arg[2..];
        if let Some(eq) = rest.find('=') {
            let key = rest[..eq].to_string();
            let val = rest[eq + 1..].to_string();
            parsed.flags.entry(key).or_default().push(val);
        } else {
            let key = rest.to_string();
            if let Some(next) = args.get(i + 1) {
                if !next.starts_with("--") {
                    parsed.flags.entry(key).or_default().push(next.clone());
                    i += 2;
                    continue;
                }
            }
            parsed.flags.entry(key).or_default().push("true".to_string());
        }
        i += 1;
    }
    parsed
}

pub fn write_json<T: Serialize>(value: &T) {
    match serde_json::to_string_pretty(value) {
        Ok(text) => println!("{text}"),
        Err(err) => eprintln!("Failed to serialize output: {err}"),
    }
}

pub fn env_map() -> BTreeMap<String, String> {
    env::vars().collect()
}

pub fn resolve_path(raw: &str) -> PathBuf {
    let path = Path::new(raw);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    }
}

pub fn binary_candidates(override_env_var: &str, name: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut push_unique = |candidate: PathBuf| {
        if !candidate.as_os_str().is_empty() && !out.contains(&candidate) {
            out.push(candidate);
        }
    };
    if let Ok(explicit) = env::var(override_env_var) {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            push_unique(resolve_path(trimmed));
        }
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(dir) = exe.parent() {
            push_unique(dir.join(name));
        }
        if let Ok(real) = std::fs::canonicalize(&exe) {
            if let Some(dir) = real.parent() {
                push_unique(dir.join(name));
            }
        }
    }
    let path_env = env::var("PATH").unwrap_or_default();
    if let Some(found) = herdr_bot_core::find_executable_in_path(name, &path_env) {
        push_unique(PathBuf::from(found));
    }
    out
}

pub fn home_dir() -> PathBuf {
    env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}

pub fn is_process_alive(pid: u32) -> bool {
    let Ok(raw) = i32::try_from(pid) else {
        return false;
    };
    if raw <= 0 {
        return false;
    }
    // SAFETY: `kill(pid, 0)` only checks process liveness without delivering a signal.
    let rc = unsafe { libc::kill(raw, 0) };
    if rc == 0 {
        return true;
    }
    matches!(std::io::Error::last_os_error().raw_os_error(), Some(libc::EPERM))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_flags_supports_equals_space_boolean_and_repeated() {
        let args: Vec<String> = vec![
            "hello", "world", "--chat=c1", "--choice", "A", "--choice=B", "--quiet",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let parsed = parse_flags(&args);
        assert_eq!(parsed.positional, vec!["hello", "world"]);
        assert_eq!(parsed.first("chat"), Some("c1"));
        assert_eq!(parsed.all("choice"), vec!["A", "B"]);
        assert!(parsed.has("quiet"));
    }
}
