use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::Value;
use uuid::Uuid;

fn hc_bot_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_hc-bot"))
}

fn temp_env(label: &str) -> (PathBuf, PathBuf, PathBuf) {
    let base = env::temp_dir().join(format!("herdr-cli-e2e-{label}-{}", Uuid::new_v4()));
    let state_dir = base.join("state");
    let config_dir = base.join("config");
    fs::create_dir_all(&state_dir).unwrap();
    fs::create_dir_all(&config_dir).unwrap();
    (base, state_dir, config_dir)
}

fn run_hc_bot(state_dir: &Path, config_dir: &Path, args: &[&str]) -> std::process::Output {
    Command::new(hc_bot_bin())
        .args(args)
        .env("HERDR_BOT_STATE_DIR", state_dir)
        .env("HERDR_BOT_CONFIG_DIR", config_dir)
        .output()
        .expect("spawn hc-bot")
}

#[test]
fn reply_stages_v1_event_reads_answer_and_stages_legacy_reply() {
    let (base, state_dir, config_dir) = temp_env("reply");
    let attempt_dir = base.join("attempt");

    let out = Command::new(hc_bot_bin())
        .args([
            "reply",
            "--kind",
            "question",
            "--event-id",
            "ev_cli_test_01",
            "--seq",
            "1",
            "--text",
            "Ship pure Rust?",
            "--choice",
            "Yes",
            "--choice",
            "No",
        ])
        .env("HERDR_BOT_STATE_DIR", &state_dir)
        .env("HERDR_BOT_CONFIG_DIR", &config_dir)
        .env("HC_BOT_ATTEMPT_DIR", &attempt_dir)
        .output()
        .unwrap();
    assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
    let json: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(json["ok"], true);
    assert_eq!(json["event"]["event_id"], "ev_cli_test_01");
    assert_eq!(json["event"]["kind"], "question");

    let read_out = Command::new(hc_bot_bin())
        .args(["reply", "read-answer", "ev_cli_test_01"])
        .env("HC_BOT_ATTEMPT_DIR", &attempt_dir)
        .output()
        .unwrap();
    assert!(read_out.status.success());
    let read_json: Value = serde_json::from_slice(&read_out.stdout).unwrap();
    assert_eq!(read_json["ok"], true);
    assert_eq!(read_json["found"], false);

    let legacy_out = Command::new(hc_bot_bin())
        .args(["reply", "--text", "Done via legacy", "--quiet"])
        .env("HC_BOT_ATTEMPT_DIR", &attempt_dir)
        .output()
        .unwrap();
    assert!(legacy_out.status.success());
    let legacy_json: Value = serde_json::from_slice(&legacy_out.stdout).unwrap();
    assert_eq!(legacy_json["ok"], true);
    assert!(attempt_dir.join("reply.json").is_file());

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn board_upsert_worker_status_run_status_stats_and_skill_list() {
    let (base, state_dir, config_dir) = temp_env("board");

    let upsert = run_hc_bot(
        &state_dir,
        &config_dir,
        &[
            "board",
            "upsert",
            "--kind",
            "task",
            "--status",
            "working",
            "--title",
            "Rust CLI parity",
            "--summary",
            "End-to-end test",
            "--chat",
            "default",
        ],
    );
    assert!(
        upsert.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&upsert.stderr)
    );
    let upsert_json: Value = serde_json::from_slice(&upsert.stdout).unwrap();
    assert_eq!(upsert_json["ok"], true);
    assert_eq!(upsert_json["status"], "working");

    let workers = run_hc_bot(&state_dir, &config_dir, &["worker", "status"]);
    assert!(workers.status.success());
    let workers_json: Value = serde_json::from_slice(&workers.stdout).unwrap();
    assert!(workers_json["workers"].is_array());

    let runs = run_hc_bot(&state_dir, &config_dir, &["run", "status"]);
    assert!(runs.status.success());
    let runs_json: Value = serde_json::from_slice(&runs.stdout).unwrap();
    assert_eq!(runs_json["ok"], true);
    assert!(runs_json["runs"].is_array());

    let stats = run_hc_bot(&state_dir, &config_dir, &["stats"]);
    assert!(
        stats.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&stats.stderr)
    );

    let skills = run_hc_bot(&state_dir, &config_dir, &["skill", "list"]);
    assert!(
        skills.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&skills.stderr)
    );
    let skills_json: Value = serde_json::from_slice(&skills.stdout).unwrap();
    assert!(skills_json["skills"].is_array());

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn mcp_stdio_server_handles_initialize_list_record_lesson_and_search() {
    let (base, state_dir, config_dir) = temp_env("mcp");
    let mut child = Command::new(hc_bot_bin())
        .arg("mcp")
        .env("HERDR_BOT_STATE_DIR", &state_dir)
        .env("HERDR_BOT_CONFIG_DIR", &config_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    {
        let stdin = child.stdin.as_mut().unwrap();
        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":1,"method":"initialize","params":{{}}}}"#
        )
        .unwrap();
        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":2,"method":"tools/list"}}"#
        )
        .unwrap();
        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{{"name":"record_lesson","arguments":{{"title":"Avoid Bun in sandbox","goal":"Keep Seatbelt minimal","summary_md":"Use pure Rust hc-bot-wrap binary.","pitfalls_md":"Exposing Bun widens attack surface.","repo_slug":"herdr-bot","verified_level":"verified"}}}}}}"#
        )
        .unwrap();
        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{{"name":"memory_search","arguments":{{"query":"Seatbelt","repo_slug":"herdr-bot"}}}}}}"#
        )
        .unwrap();
    }

    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8(output.stdout).unwrap();
    let lines: Vec<Value> = stdout
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 4, "stdout: {stdout}");
    assert_eq!(lines[0]["result"]["serverInfo"]["name"], "herdr-bot-mcp");
    assert_eq!(lines[1]["result"]["tools"].as_array().unwrap().len(), 10);
    assert_eq!(lines[2]["result"]["isError"], false);
    let ep_id = lines[2]["result"]["structuredContent"]["episode_id"]
        .as_str()
        .unwrap();
    assert!(ep_id.starts_with("lesson-"));
    assert_eq!(lines[3]["result"]["isError"], false);
    let found = lines[3]["result"]["structuredContent"]["episodes"]
        .as_array()
        .unwrap();
    assert!(
        found.iter().any(|e| e["episode_id"] == ep_id),
        "expected recorded lesson in search hits: {found:?}"
    );

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn setup_cleans_legacy_herdr_integration() {
    let (base, state_dir, config_dir) = temp_env("setup");
    let app_home = base.join("herdr-app");
    fs::create_dir_all(&app_home).unwrap();
    fs::write(
        app_home.join("programs.json"),
        r#"{"programs":{"herdr-bot":{"name":"Herdr Bot","match":["hc-bot"],"run":["/tmp/hc-bot","tui"]}}}"#,
    )
    .unwrap();

    let out = run_hc_bot(
        &state_dir,
        &config_dir,
        &[
            "setup",
            "--app-home",
            app_home.to_str().unwrap(),
            "--bin",
            "/tmp/hc-bot",
            "--config-dir",
            config_dir.to_str().unwrap(),
        ],
    );
    assert!(
        out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let updated: Value =
        serde_json::from_str(&fs::read_to_string(app_home.join("programs.json")).unwrap()).unwrap();
    assert!(updated["programs"].get("herdr-bot").is_none());

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn daemon_start_status_chat_and_stop_work_pure_rust() {
    let base = PathBuf::from("/tmp").join(format!("hb-cli-{}", &Uuid::new_v4().simple().to_string()[..10]));
    let state_dir = base.join("state");
    let config_dir = base.join("config");
    fs::create_dir_all(&state_dir).unwrap();
    fs::create_dir_all(&config_dir).unwrap();

    // Locate sibling herdr-botd next to hc-bot in target/debug/
    let botd_bin = hc_bot_bin().parent().unwrap().join("herdr-botd");
    if !botd_bin.is_file() {
        let _ = fs::remove_dir_all(&base);
        return;
    }

    let start = Command::new(hc_bot_bin())
        .args(["daemon", "start"])
        .env("HERDR_BOT_STATE_DIR", &state_dir)
        .env("HERDR_BOT_CONFIG_DIR", &config_dir)
        .env("HERDR_BOT_DAEMON_BIN", &botd_bin)
        .env("HERDR_BOT_MODEL", "deterministic")
        .output()
        .unwrap();
    assert!(
        start.status.success(),
        "start stderr: {}",
        String::from_utf8_lossy(&start.stderr)
    );
    let start_json: Value = serde_json::from_slice(&start.stdout).unwrap();
    assert_eq!(start_json["ok"], true);
    assert!(start_json["pid"].as_u64().unwrap_or(0) > 0);
    assert!(state_dir.join("botd.sock").exists());

    let status = Command::new(hc_bot_bin())
        .args(["daemon", "status"])
        .env("HERDR_BOT_STATE_DIR", &state_dir)
        .env("HERDR_BOT_CONFIG_DIR", &config_dir)
        .output()
        .unwrap();
    assert!(status.status.success());
    let status_json: Value = serde_json::from_slice(&status.stdout).unwrap();
    assert_eq!(status_json["running"], true);

    let chat = Command::new(hc_bot_bin())
        .args(["chat", "hello pure rust", "--chat", "e2e-cli"])
        .env("HERDR_BOT_STATE_DIR", &state_dir)
        .env("HERDR_BOT_CONFIG_DIR", &config_dir)
        .output()
        .unwrap();
    assert!(
        chat.status.success(),
        "chat stderr: {}",
        String::from_utf8_lossy(&chat.stderr)
    );
    assert!(!String::from_utf8_lossy(&chat.stdout).trim().is_empty());

    let stop = Command::new(hc_bot_bin())
        .args(["daemon", "stop"])
        .env("HERDR_BOT_STATE_DIR", &state_dir)
        .env("HERDR_BOT_CONFIG_DIR", &config_dir)
        .output()
        .unwrap();
    assert!(stop.status.success());
    let stop_json: Value = serde_json::from_slice(&stop.stdout).unwrap();
    assert_eq!(stop_json["ok"], true);
    assert_eq!(stop_json["stopped"], true);

    let _ = fs::remove_dir_all(&base);
}
