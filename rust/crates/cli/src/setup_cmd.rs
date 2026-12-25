use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use herdr_bot_protocol::default_config_dir;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::flags::{home_dir, parse_flags, resolve_path, write_json};

#[derive(Debug, Clone, PartialEq, Eq)]
struct ExistingFile {
    content: String,
    mode: u32,
}

fn read_existing(path: &Path) -> Result<Option<ExistingFile>, String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("Failed to stat {}: {err}", path.display())),
    };
    if !meta.file_type().is_file() {
        return Err(format!("Expected a regular file: {}", path.display()));
    }
    let content = fs::read_to_string(path)
        .map_err(|e| format!("Failed to read {}: {e}", path.display()))?;
    Ok(Some(ExistingFile {
        content,
        mode: meta.mode() & 0o777,
    }))
}

fn without_legacy_program(existing: &ExistingFile, hc_bot_bin: &str) -> Result<String, String> {
    let parsed: Value = serde_json::from_str(&existing.content)
        .map_err(|e| format!("Invalid programs.json: {e}"))?;
    let root = parsed
        .as_object()
        .ok_or_else(|| "programs.json must be a JSON object".to_string())?;
    let programs_val = root.get("programs");
    let programs = match programs_val {
        None => Map::new(),
        Some(v) => v
            .as_object()
            .ok_or_else(|| "programs.json programs must be a JSON object".to_string())?
            .clone(),
    };
    let Some(legacy) = programs.get("herdr-bot") else {
        return Ok(existing.content.clone());
    };
    let legacy_obj = legacy
        .as_object()
        .ok_or_else(|| "programs.json programs.herdr-bot must be a JSON object".to_string())?;
    let name = legacy_obj.get("name").and_then(Value::as_str);
    let match_arr = legacy_obj.get("match").and_then(Value::as_array);
    let run_arr = legacy_obj.get("run").and_then(Value::as_array);

    let is_legacy = name == Some("Herdr Bot")
        && match_arr
            .map(|a| a.len() == 1 && a[0].as_str() == Some("hc-bot"))
            .unwrap_or(false)
        && run_arr
            .and_then(|a| {
                if a.len() == 2 && a[1].as_str() == Some("tui") {
                    a[0].as_str()
                } else {
                    None
                }
            })
            .is_some_and(|bin_path| {
                bin_path == hc_bot_bin
                    || matches!(
                        Path::new(bin_path).file_name().and_then(|n| n.to_str()),
                        Some("hc-bot" | "hc-bot.ts")
                    )
            });

    if !is_legacy {
        return Ok(existing.content.clone());
    }

    let mut other_programs = programs;
    other_programs.remove("herdr-bot");
    let mut next_root = root.clone();
    next_root.insert("programs".to_string(), Value::Object(other_programs));
    let mut out = serde_json::to_string_pretty(&Value::Object(next_root))
        .map_err(|e| format!("Failed to serialize programs.json: {e}"))?;
    out.push('\n');
    Ok(out)
}

fn assert_unchanged(path: &Path, previous: &ExistingFile) -> Result<(), String> {
    let current = read_existing(path)?;
    if current.as_ref() != Some(previous) {
        return Err(format!("Configuration changed during setup: {}", path.display()));
    }
    Ok(())
}

fn write_atomic(path: &Path, content: &str, previous: &ExistingFile) -> Result<(), String> {
    if content == previous.content {
        return Ok(());
    }
    let dir = path
        .parent()
        .ok_or_else(|| format!("Invalid target path: {}", path.display()))?;
    let tmp = dir.join(format!(".herdr-bot-{}.tmp", Uuid::new_v4()));
    let write_res = (|| -> Result<(), String> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|e| format!("Failed to create temp file {}: {e}", tmp.display()))?;
        file.write_all(content.as_bytes())
            .map_err(|e| format!("Failed to write temp file: {e}"))?;
        file.set_permissions(fs::Permissions::from_mode(previous.mode))
            .map_err(|e| format!("Failed to set permissions: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("Failed to fsync temp file: {e}"))?;
        drop(file);
        assert_unchanged(path, previous)?;
        fs::rename(&tmp, path)
            .map_err(|e| format!("Failed to replace {}: {e}", path.display()))?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    write_res
}

fn is_legacy_template(content: &str) -> bool {
    let mut lines: Vec<&str> = content.split('\n').map(|l| l.trim_end_matches('\r')).collect();
    let Some(cmd_line) = lines.get(3).copied() else {
        return false;
    };
    if !(cmd_line.starts_with("command: '") && cmd_line.ends_with("' tui") && cmd_line.len() > "command: '' tui".len()) {
        return false;
    }
    let inner = &cmd_line["command: '".len()..cmd_line.len() - "' tui".len()];
    if inner.contains('\r') || inner.contains('\n') || inner.contains('\'') {
        return false;
    }
    lines[3] = "command";
    let expected = [
        "---",
        "name: herdr-bot",
        "description: Open the Herdr Bot terminal workspace",
        "command",
        "---",
        "",
        "Use /board to view work, /workers to list terminals, and /help to see the available commands.",
        "",
    ]
    .join("\n");
    lines.join("\n") == expected
}

pub fn sync_herdr_integration(
    herdr_app_home: &Path,
    herdr_core_config_dir: &Path,
    hc_bot_bin: &str,
) -> Result<(), String> {
    if hc_bot_bin.trim().is_empty()
        || hc_bot_bin.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err("hcBotBin must be a non-empty single-line executable path".into());
    }
    let programs_path = herdr_app_home.join("programs.json");
    let programs = read_existing(&programs_path)?;
    let cleaned = match &programs {
        Some(existing) => Some(without_legacy_program(existing, hc_bot_bin)?),
        None => None,
    };
    let template_path = herdr_core_config_dir.join("templates").join("herdr-bot.md");
    let template = read_existing(&template_path)?;

    if let (Some(prev), Some(next)) = (&programs, &cleaned) {
        write_atomic(&programs_path, next, prev)?;
    }
    if let Some(prev) = &template {
        if is_legacy_template(&prev.content) {
            assert_unchanged(&template_path, prev)?;
            fs::remove_file(&template_path)
                .map_err(|e| format!("Failed to remove {}: {e}", template_path.display()))?;
        }
    }
    Ok(())
}

pub fn run_setup_command(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flags(args);
    let config_dir = parsed
        .first("config-dir")
        .map(resolve_path)
        .unwrap_or_else(default_config_dir);
    let home = home_dir();
    let app_home = parsed
        .first("app-home")
        .map(resolve_path)
        .or_else(|| {
            env::var("HERDR_APP_HOME")
                .ok()
                .filter(|v| !v.trim().is_empty())
                .map(|v| resolve_path(v.trim()))
        })
        .unwrap_or_else(|| home.join(".config").join("herdr-app"));
    let hc_bot_bin: PathBuf = parsed
        .first("bin")
        .map(resolve_path)
        .unwrap_or_else(|| home.join(".local").join("bin").join("hc-bot"));
    let hc_bot_bin_str = hc_bot_bin
        .to_str()
        .ok_or_else(|| "hc-bot binary path must be valid UTF-8".to_string())?;
    sync_herdr_integration(&app_home, &config_dir, hc_bot_bin_str)?;
    write_json(&json!({
        "ok": true,
        "herdr_app_home": app_home,
        "core_config_dir": config_dir,
    }));
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sync_removes_legacy_program_and_template_without_touching_custom_entries() {
        let base = env::temp_dir().join(format!("herdr-cli-setup-{}", Uuid::new_v4()));
        let app_home = base.join("herdr-app");
        let core_dir = base.join("herdr-core");
        fs::create_dir_all(&app_home).unwrap();
        fs::create_dir_all(core_dir.join("templates")).unwrap();

        fs::write(
            app_home.join("programs.json"),
            r#"{"programs":{"herdr-bot":{"name":"Herdr Bot","match":["hc-bot"],"run":["/usr/local/bin/hc-bot","tui"]},"custom":{"name":"Custom","match":["c"],"run":["c"]}}}"#,
        )
        .unwrap();
        fs::write(
            core_dir.join("templates").join("herdr-bot.md"),
            "---\nname: herdr-bot\ndescription: Open the Herdr Bot terminal workspace\ncommand: '/usr/local/bin/hc-bot' tui\n---\n\nUse /board to view work, /workers to list terminals, and /help to see the available commands.\n",
        )
        .unwrap();

        sync_herdr_integration(&app_home, &core_dir, "/usr/local/bin/hc-bot").unwrap();

        let updated: Value =
            serde_json::from_str(&fs::read_to_string(app_home.join("programs.json")).unwrap())
                .unwrap();
        assert!(updated["programs"].get("herdr-bot").is_none());
        assert!(updated["programs"].get("custom").is_some());
        assert!(!core_dir.join("templates").join("herdr-bot.md").exists());

        let _ = fs::remove_dir_all(&base);
    }
}
