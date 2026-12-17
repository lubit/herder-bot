use std::collections::HashSet;

use rusqlite::{Connection, OptionalExtension};

use crate::config::is_valid_bot_id;
use crate::{CoreError, CoreResult};

const THREAD_EFFORT_CHECK: &str = "CHECK(effort IN ('', 'low', 'medium', 'high', 'xhigh', 'max'))";
const THREAD_PROVIDER_CHECK: &str = "CHECK(provider IN ('auto', 'gateway', 'claude', 'claude-carbon', 'codex', 'agy', 'gemini'))";
const THREAD_EFFORT_COLUMN: &str = "effort TEXT NOT NULL DEFAULT '' CHECK(effort IN ('', 'low', 'medium', 'high', 'xhigh', 'max'))";

const THREAD_SESSION_COLUMNS: &str = "(
  chat_id TEXT PRIMARY KEY REFERENCES chats(chat_id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL DEFAULT 'main',
  provider TEXT NOT NULL CHECK(provider IN ('auto', 'gateway', 'claude', 'claude-carbon', 'codex', 'agy', 'gemini')),
  model TEXT NOT NULL DEFAULT '',
  effort TEXT NOT NULL DEFAULT '' CHECK(effort IN ('', 'low', 'medium', 'high', 'xhigh', 'max')),
  native_session_id TEXT NOT NULL,
  terminal_id TEXT,
  terminal_name TEXT,
  instance_id TEXT,
  host_id TEXT,
  core_session_id TEXT,
  status TEXT NOT NULL DEFAULT 'stopped' CHECK(status IN ('starting', 'running', 'stopped', 'failed')),
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)";

const CHAT_COLUMNS: &str = "(
  chat_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL DEFAULT 'main',
  channel TEXT NOT NULL,
  external_thread_id TEXT,
  scope_space_id TEXT,
  scope_repo TEXT,
  title TEXT,
  frozen_memory_epoch INTEGER NOT NULL DEFAULT 1,
  context_epoch INTEGER NOT NULL DEFAULT 1,
  cleared_after_turn_rowid INTEGER NOT NULL DEFAULT 0,
  archived_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(bot_id, channel, external_thread_id)
)";

const CORE_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS chats (
  chat_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL DEFAULT 'main',
  channel TEXT NOT NULL,
  external_thread_id TEXT,
  scope_space_id TEXT,
  scope_repo TEXT,
  title TEXT,
  frozen_memory_epoch INTEGER NOT NULL DEFAULT 1,
  context_epoch INTEGER NOT NULL DEFAULT 1,
  cleared_after_turn_rowid INTEGER NOT NULL DEFAULT 0,
  archived_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(bot_id, channel, external_thread_id)
);
CREATE TABLE IF NOT EXISTS bot_thread_sessions (
  chat_id TEXT PRIMARY KEY REFERENCES chats(chat_id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL DEFAULT 'main',
  provider TEXT NOT NULL CHECK(provider IN ('auto', 'gateway', 'claude', 'claude-carbon', 'codex', 'agy', 'gemini')),
  model TEXT NOT NULL DEFAULT '',
  effort TEXT NOT NULL DEFAULT '' CHECK(effort IN ('', 'low', 'medium', 'high', 'xhigh', 'max')),
  native_session_id TEXT NOT NULL,
  terminal_id TEXT,
  terminal_name TEXT,
  instance_id TEXT,
  host_id TEXT,
  core_session_id TEXT,
  status TEXT NOT NULL DEFAULT 'stopped' CHECK(status IN ('starting', 'running', 'stopped', 'failed')),
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_turns (
  turn_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(chat_id) ON DELETE CASCADE,
  client_msg_id TEXT NOT NULL,
  user_text TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','running','needs_you','succeeded','failed','interrupted')),
  turn_kind TEXT NOT NULL DEFAULT 'user' CHECK(turn_kind IN ('user', 'run_summary', 'bot_delegate')),
  reply_md TEXT,
  started_at INTEGER,
  completed_at INTEGER,
  UNIQUE(chat_id, client_msg_id)
);
CREATE TABLE IF NOT EXISTS chat_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL REFERENCES chats(chat_id) ON DELETE CASCADE,
  turn_id TEXT,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_events_cursor ON chat_events(chat_id, seq);
CREATE TABLE IF NOT EXISTS chat_corrections (
  correction_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, turn_id TEXT, message_id TEXT,
  quoted_text TEXT NOT NULL, note TEXT, repo_slug TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ingest_sources (
  source_id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL,
  harness TEXT NOT NULL,
  space_id TEXT,
  repo_slug TEXT,
  terminal_id TEXT,
  instance_id TEXT,
  native_session_id TEXT,
  file_path TEXT,
  inode_gen TEXT,
  byte_offset INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS episodes (
  episode_id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL,
  space_id TEXT,
  repo_slug TEXT,
  harness TEXT NOT NULL,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  verified_level TEXT NOT NULL CHECK(verified_level IN ('verified','pitfall','unverified')),
  summary_md TEXT NOT NULL,
  pitfalls_md TEXT,
  user_corrections_json TEXT,
  git_commits_json TEXT,
  md_path TEXT NOT NULL,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(
  episode_id UNINDEXED,
  repo_slug,
  title,
  summary_md,
  pitfalls_md,
  user_corrections_text,
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TABLE IF NOT EXISTS bot_items (
  item_id TEXT PRIMARY KEY,
  chat_id TEXT REFERENCES chats(chat_id),
  kind TEXT NOT NULL CHECK(kind IN ('task','approval','skill_proposal','promotion_gate')),
  status TEXT NOT NULL CHECK(status IN ('working','waiting','needs_you','done','canceled')),
  title TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  mail_state TEXT NOT NULL DEFAULT 'sent' CHECK(mail_state IN ('owed','sent')),
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_work (
  work_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  terminal_id TEXT,
  instance_id TEXT,
  human_kept INTEGER NOT NULL DEFAULT 0,
  current INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  closed_at INTEGER,
  UNIQUE(source, external_id, generation)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_work_active
  ON bot_work(source, external_id) WHERE closed_at IS NULL AND current = 1;
CREATE TABLE IF NOT EXISTS bot_worker_attempts (
  work_id TEXT PRIMARY KEY REFERENCES bot_work(work_id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL REFERENCES chats(chat_id) ON DELETE CASCADE,
  repo_path TEXT NOT NULL, worktree_path TEXT NOT NULL,
  attempt_path TEXT NOT NULL UNIQUE, attempt_identity TEXT,
  fingerprint_json TEXT CHECK(json_valid(fingerprint_json)),
  last_activity_at INTEGER NOT NULL,
  reap_phase TEXT CHECK(reap_phase IN ('killed', 'removed')),
  close_status TEXT, stale_reason TEXT, reply_identity TEXT
);
CREATE TABLE IF NOT EXISTS skills_registry (
  skill_slug TEXT NOT NULL,
  version INTEGER NOT NULL,
  artifact_kind TEXT NOT NULL CHECK(artifact_kind IN ('script','sop','skill','routing_rule')),
  repo_scope TEXT NOT NULL DEFAULT '*',
  status TEXT NOT NULL CHECK(status IN ('candidate','shadow','active','rolled_back','archived')),
  oracle_cmd TEXT NOT NULL,
  manifest_path TEXT NOT NULL,
  source_episodes_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (skill_slug, version)
);
CREATE TABLE IF NOT EXISTS autonomy_grants (
  skill_slug TEXT NOT NULL,
  repo_scope TEXT NOT NULL,
  level INTEGER NOT NULL DEFAULT 1 CHECK(level BETWEEN 1 AND 4),
  active_version INTEGER NOT NULL,
  total_runs INTEGER NOT NULL DEFAULT 0,
  consecutive_clean_passes INTEGER NOT NULL DEFAULT 0,
  oracle_pass_count INTEGER NOT NULL DEFAULT 0,
  user_override_count INTEGER NOT NULL DEFAULT 0,
  rollback_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (skill_slug, repo_scope)
);
CREATE TABLE IF NOT EXISTS chat_turn_fingerprints (
  turn_id TEXT PRIMARY KEY REFERENCES chat_turns(turn_id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ingest_checkpoints (
  source_id TEXT PRIMARY KEY REFERENCES ingest_sources(source_id) ON DELETE CASCADE,
  file_identity TEXT NOT NULL,
  sample_hash TEXT NOT NULL,
  metadata_hash TEXT NOT NULL,
  user_interrupted INTEGER NOT NULL,
  last_message_hash TEXT,
  last_message_origin TEXT,
  cwd TEXT,
  git_baseline TEXT,
  git_evidence_json TEXT CHECK(json_valid(git_evidence_json)),
  test_exit_code INTEGER,
  materialize_pending INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ingest_records (
  source_id TEXT NOT NULL REFERENCES ingest_sources(source_id) ON DELETE CASCADE,
  inode_gen TEXT NOT NULL,
  byte_offset INTEGER NOT NULL,
  episode_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('user_message','assistant_message','user_correction')),
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (source_id, inode_gen, byte_offset)
);
CREATE INDEX IF NOT EXISTS idx_ingest_records_episode ON ingest_records(episode_id, byte_offset);
CREATE TABLE IF NOT EXISTS forgotten_episodes (episode_id TEXT PRIMARY KEY);
CREATE TRIGGER IF NOT EXISTS delete_episode_fts AFTER DELETE ON episodes BEGIN
  DELETE FROM episodes_fts WHERE episode_id = OLD.episode_id;
END;
";

const RUN_AND_EVOLUTION_SCHEMA: &str = "
CREATE TRIGGER IF NOT EXISTS chats_bot_id_immutable BEFORE UPDATE OF bot_id ON chats
WHEN NEW.bot_id IS NOT OLD.bot_id BEGIN
  SELECT RAISE(ABORT, 'chats.bot_id is immutable');
END;
CREATE TABLE IF NOT EXISTS bot_runs (
  run_id TEXT PRIMARY KEY NOT NULL,
  initiator_bot_id TEXT NOT NULL,
  origin_chat_id TEXT NOT NULL REFERENCES chats(chat_id),
  origin_turn_id TEXT NOT NULL REFERENCES chat_turns(turn_id),
  origin_channel TEXT NOT NULL,
  objective TEXT NOT NULL,
  delegation_depth INTEGER NOT NULL CHECK(delegation_depth IN (0, 1)),
  status TEXT NOT NULL CHECK(status IN ('running', 'synthesizing', 'completed', 'partial', 'failed', 'canceled')),
  summary_turn_id TEXT UNIQUE REFERENCES chat_turns(turn_id),
  summary_attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE TABLE IF NOT EXISTS bot_run_dispatches (
  dispatch_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES bot_runs(run_id),
  seq INTEGER NOT NULL,
  target_kind TEXT NOT NULL CHECK(target_kind IN ('worker', 'bot')),
  target_bot_id TEXT,
  target_agent TEXT,
  repo_path TEXT,
  title TEXT NOT NULL,
  task_spec TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued', 'starting', 'running', 'waiting_for_input', 'done', 'failed', 'canceled', 'timed_out', 'taken_over')),
  attempt_no INTEGER NOT NULL DEFAULT 1,
  current_attempt_id TEXT UNIQUE,
  work_id TEXT REFERENCES bot_work(work_id),
  child_chat_id TEXT REFERENCES chats(chat_id),
  child_turn_id TEXT REFERENCES chat_turns(turn_id),
  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
  deadline_at INTEGER,
  settled_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(run_id, seq)
);
CREATE TABLE IF NOT EXISTS bot_run_events (
  attempt_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  dispatch_id TEXT NOT NULL REFERENCES bot_run_dispatches(dispatch_id),
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('done', 'question', 'escalation', 'answer', 'keep', 'audit_late')),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY(attempt_id, event_id)
);
CREATE TABLE IF NOT EXISTS bot_run_questions (
  question_id TEXT PRIMARY KEY NOT NULL,
  dispatch_id TEXT NOT NULL REFERENCES bot_run_dispatches(dispatch_id),
  attempt_id TEXT NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK(kind IN ('question', 'escalation')),
  prompt TEXT NOT NULL,
  choices_json TEXT CHECK(choices_json IS NULL OR json_valid(choices_json)),
  allow_text INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK(status IN ('open', 'answered', 'dismissed', 'expired')),
  answer_text TEXT,
  answered_by TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  delivered_at INTEGER,
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  answered_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_run_questions_one_open ON bot_run_questions(dispatch_id) WHERE status = 'open';
CREATE TABLE IF NOT EXISTS evolution_holdout_samples (
  sample_id TEXT PRIMARY KEY,
  skill_slug TEXT NOT NULL,
  repo_scope TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('positive','negative')),
  prompt_text TEXT NOT NULL,
  expected_trigger INTEGER NOT NULL CHECK(expected_trigger IN (0, 1)),
  fixture_files_json TEXT NOT NULL CHECK(json_valid(fixture_files_json)),
  source TEXT NOT NULL DEFAULT 'holdout' CHECK(source IN ('holdout','correction_delta')),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_holdout_skill ON evolution_holdout_samples(skill_slug, kind);
CREATE TABLE IF NOT EXISTS evolution_shadow_runs (
  shadow_id TEXT PRIMARY KEY,
  skill_slug TEXT NOT NULL,
  version INTEGER NOT NULL,
  repo_scope TEXT NOT NULL,
  hit_rate REAL NOT NULL,
  candidate_files_json TEXT NOT NULL CHECK(json_valid(candidate_files_json)),
  actual_files_json TEXT NOT NULL CHECK(json_valid(actual_files_json)),
  commit_sha TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS evolution_runs (
  run_id TEXT PRIMARY KEY,
  skill_slug TEXT NOT NULL,
  repo_scope TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'general',
  level INTEGER NOT NULL,
  autonomous INTEGER NOT NULL DEFAULT 0,
  oracle_passed INTEGER NOT NULL,
  first_pass INTEGER NOT NULL DEFAULT 1,
  human_interventions INTEGER NOT NULL DEFAULT 0,
  rewrite_ratio REAL NOT NULL DEFAULT 0,
  blocker_tag TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_evolution_runs_scope ON evolution_runs(repo_scope, created_at);
CREATE TABLE IF NOT EXISTS memory_items (
  item_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL DEFAULT 'main',
  scope TEXT NOT NULL CHECK(scope IN ('bot_private', 'repo_shared', 'user_global')),
  canonical_repo_id TEXT,
  repo_slug TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('preference', 'arch_invariant', 'pitfall', 'decision', 'workflow')),
  title TEXT NOT NULL,
  content_md TEXT NOT NULL,
  verified_level TEXT NOT NULL CHECK(verified_level IN ('verified', 'pitfall', 'unverified')),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'superseded', 'stale', 'archived', 'forgotten')),
  supersedes_id TEXT REFERENCES memory_items(item_id),
  evidence_episodes_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(evidence_episodes_json)),
  linked_files_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(linked_files_json)),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1)),
  recall_count INTEGER NOT NULL DEFAULT 0,
  helpful_score REAL NOT NULL DEFAULT 0,
  last_recalled_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_items_scope ON memory_items(scope, bot_id, canonical_repo_id, status);
CREATE INDEX IF NOT EXISTS idx_memory_items_repo ON memory_items(repo_slug, status, kind);
CREATE TABLE IF NOT EXISTS reflection_cursors (
  cursor_key TEXT PRIMARY KEY,
  last_rowid INTEGER NOT NULL DEFAULT 0,
  last_run_at INTEGER NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(meta_json))
);
CREATE TABLE IF NOT EXISTS evolution_rejections (
  fingerprint TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL DEFAULT 'main',
  kind TEXT NOT NULL,
  reason TEXT,
  cooldown_until INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
";

fn db_err(err: rusqlite::Error) -> CoreError {
    CoreError::Internal(format!("SQLite migration error: {err}"))
}

fn table_columns(conn: &Connection, table: &str) -> CoreResult<HashSet<String>> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(db_err)?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(db_err)?;
    let mut cols = HashSet::new();
    for col in rows {
        cols.insert(col.map_err(db_err)?);
    }
    Ok(cols)
}

fn has_legacy_chat_unique_constraint(conn: &Connection) -> CoreResult<bool> {
    let mut stmt = conn.prepare("PRAGMA index_list(chats)").map_err(db_err)?;
    let indexes: Vec<(String, i64)> = stmt
        .query_map([], |row| Ok((row.get::<_, String>(1)?, row.get::<_, i64>(2)?)))
        .map_err(db_err)?
        .collect::<Result<_, _>>()
        .map_err(db_err)?;

    for (name, unique) in indexes {
        if unique != 1 {
            continue;
        }
        let mut info_stmt = conn
            .prepare("SELECT name FROM pragma_index_info(?1) ORDER BY seqno")
            .map_err(db_err)?;
        let cols: Vec<String> = info_stmt
            .query_map([&name], |r| r.get::<_, String>(0))
            .map_err(db_err)?
            .collect::<Result<_, _>>()
            .map_err(db_err)?;
        if cols.join(",") == "channel,external_thread_id" {
            return Ok(true);
        }
    }
    Ok(false)
}

fn migrate_thread_sessions(conn: &Connection) -> CoreResult<()> {
    let sql: Option<String> = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bot_thread_sessions'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(db_err)?;
    let Some(sql) = sql else {
        return Ok(());
    };
    let cols = table_columns(conn, "bot_thread_sessions")?;
    if cols.contains("effort")
        && sql.contains(THREAD_EFFORT_CHECK)
        && sql.contains(THREAD_EFFORT_COLUMN)
        && sql.contains(THREAD_PROVIDER_CHECK)
    {
        return Ok(());
    }
    let fields = [
        ("chat_id", "NULL"),
        ("bot_id", "'main'"),
        ("provider", "NULL"),
        ("model", "''"),
        ("effort", "''"),
        ("native_session_id", "NULL"),
        ("terminal_id", "NULL"),
        ("terminal_name", "NULL"),
        ("instance_id", "NULL"),
        ("host_id", "NULL"),
        ("core_session_id", "NULL"),
        ("status", "'stopped'"),
        ("last_error", "NULL"),
        ("created_at", "NULL"),
        ("updated_at", "NULL"),
    ];
    let col_list = fields.iter().map(|(f, _)| *f).collect::<Vec<_>>().join(", ");
    let select_list = fields
        .iter()
        .map(|(f, def)| if cols.contains(*f) { *f } else { *def })
        .collect::<Vec<_>>()
        .join(", ");
    conn.execute_batch(&format!(
        "CREATE TABLE bot_thread_sessions_new {THREAD_SESSION_COLUMNS};
         INSERT INTO bot_thread_sessions_new ({col_list}) SELECT {select_list} FROM bot_thread_sessions;
         DROP TABLE bot_thread_sessions;
         ALTER TABLE bot_thread_sessions_new RENAME TO bot_thread_sessions;"
    ))
    .map_err(db_err)?;
    Ok(())
}

fn infer_chat_bot_id(chat_id: &str, session_bot_id: Option<&str>) -> String {
    if let Some(sb) = session_bot_id
        && sb != "main"
    {
        return sb.to_string();
    }
    if let Some((prefix, _)) = chat_id.split_once(':')
        && is_valid_bot_id(prefix)
    {
        return prefix.to_string();
    }
    "main".to_string()
}

fn rebuild_chats(conn: &Connection, cols: &HashSet<String>) -> CoreResult<()> {
    let existing_bot = if cols.contains("bot_id") {
        "bot_id"
    } else {
        "'main'"
    };
    let title_col = if cols.contains("title") { "title" } else { "NULL" };
    let context_epoch_col = if cols.contains("context_epoch") {
        "context_epoch"
    } else {
        "1"
    };
    let cleared_rowid_col = if cols.contains("cleared_after_turn_rowid") {
        "cleared_after_turn_rowid"
    } else {
        "0"
    };
    let archived_col = if cols.contains("archived_at") {
        "archived_at"
    } else {
        "NULL"
    };
    conn.execute_batch(&format!(
        "CREATE TABLE chats_new {CHAT_COLUMNS};
         INSERT INTO chats_new (
           rowid, chat_id, bot_id, channel, external_thread_id, scope_space_id, scope_repo,
           title, frozen_memory_epoch, context_epoch, cleared_after_turn_rowid,
           archived_at, created_at, updated_at
         ) SELECT rowid, chat_id, {existing_bot}, channel, external_thread_id, scope_space_id, scope_repo,
           {title_col}, frozen_memory_epoch, {context_epoch_col}, {cleared_rowid_col},
           {archived_col}, created_at, updated_at
           FROM chats;"
    ))
    .map_err(db_err)?;

    if !cols.contains("bot_id") {
        let mut stmt = conn
            .prepare(
                "SELECT c.chat_id, s.bot_id AS session_bot_id
                 FROM chats c LEFT JOIN bot_thread_sessions s USING(chat_id)
                 WHERE (s.bot_id IS NOT NULL AND s.bot_id <> 'main') OR instr(c.chat_id, ':') > 0",
            )
            .map_err(db_err)?;
        let rows: Vec<(String, Option<String>)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(db_err)?
            .collect::<Result<_, _>>()
            .map_err(db_err)?;
        for (cid, sbot) in rows {
            let inferred = infer_chat_bot_id(&cid, sbot.as_deref());
            if inferred != "main" {
                conn.execute(
                    "UPDATE chats_new SET bot_id = ?1 WHERE chat_id = ?2",
                    (&inferred, &cid),
                )
                .map_err(db_err)?;
            }
        }
    }

    conn.execute_batch("DROP TABLE chats; ALTER TABLE chats_new RENAME TO chats;")
        .map_err(db_err)?;
    Ok(())
}

fn migrate_schema(conn: &Connection) -> CoreResult<()> {
    conn.execute_batch(CORE_SCHEMA).map_err(db_err)?;
    migrate_thread_sessions(conn)?;

    let chats = table_columns(conn, "chats")?;
    if !chats.contains("bot_id") || has_legacy_chat_unique_constraint(conn)? {
        rebuild_chats(conn, &chats)?;
        let violation: Option<String> = conn
            .query_row("PRAGMA foreign_key_check", [], |r| r.get(0))
            .optional()
            .map_err(db_err)?;
        if let Some(tbl) = violation {
            return Err(CoreError::Internal(format!(
                "Foreign key violation during chats migration in {tbl}"
            )));
        }
    } else {
        if !chats.contains("title") {
            conn.execute_batch("ALTER TABLE chats ADD COLUMN title TEXT")
                .map_err(db_err)?;
        }
        if !chats.contains("archived_at") {
            conn.execute_batch("ALTER TABLE chats ADD COLUMN archived_at INTEGER")
                .map_err(db_err)?;
        }
        if !chats.contains("context_epoch") {
            conn.execute_batch(
                "ALTER TABLE chats ADD COLUMN context_epoch INTEGER NOT NULL DEFAULT 1",
            )
            .map_err(db_err)?;
        }
        if !chats.contains("cleared_after_turn_rowid") {
            conn.execute_batch(
                "ALTER TABLE chats ADD COLUMN cleared_after_turn_rowid INTEGER NOT NULL DEFAULT 0",
            )
            .map_err(db_err)?;
        }
    }

    let turns = table_columns(conn, "chat_turns")?;
    if !turns.contains("turn_kind") {
        conn.execute_batch(
            "ALTER TABLE chat_turns ADD COLUMN turn_kind TEXT NOT NULL DEFAULT 'user' \
             CHECK(turn_kind IN ('user', 'run_summary', 'bot_delegate'))",
        )
        .map_err(db_err)?;
    }

    conn.execute_batch(RUN_AND_EVOLUTION_SCHEMA)
        .map_err(db_err)?;
    Ok(())
}

pub fn migrate_database(conn: &mut Connection) -> CoreResult<()> {
    conn.execute_batch("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF;")
        .map_err(db_err)?;
    let tx_res = (|| {
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(db_err)?;
        migrate_schema(&tx)?;
        tx.commit().map_err(db_err)?;
        Ok(())
    })();
    let fk_res = conn
        .execute_batch("PRAGMA foreign_keys = ON;")
        .map_err(db_err);
    tx_res?;
    fk_res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrates_full_schema_with_fts5_and_immutable_bot_id_trigger() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate_database(&mut conn).unwrap();

        // FTS5 virtual table works with unicode61.
        conn.execute(
            "INSERT INTO episodes_fts(episode_id, repo_slug, title, summary_md, pitfalls_md, user_corrections_text)
             VALUES ('ep1', 'wrepo', 'c中文', 'wsummary', '', '')",
            [],
        )
        .unwrap();
        let hit: String = conn
            .query_row(
                "SELECT episode_id FROM episodes_fts WHERE episodes_fts MATCH '\"c中文\"'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(hit, "ep1");

        // Trigger forbids mutating chats.bot_id.
        conn.execute(
            "INSERT INTO chats(chat_id, bot_id, channel, created_at, updated_at) VALUES ('c1', 'main', 'herdr_local', 1, 1)",
            [],
        )
        .unwrap();
        let err = conn.execute("UPDATE chats SET bot_id = 'other' WHERE chat_id = 'c1'", []);
        assert!(err.is_err());
    }

    #[test]
    fn migrates_stage12_schema_fresh_and_legacy_idempotently() {
        // 1. Fresh DB has new chats columns and all three v2.0 tables + indexes.
        let mut fresh = Connection::open_in_memory().unwrap();
        migrate_database(&mut fresh).unwrap();
        // Idempotent second run.
        migrate_database(&mut fresh).unwrap();

        let chat_cols = table_columns(&fresh, "chats").unwrap();
        assert!(chat_cols.contains("context_epoch"));
        assert!(chat_cols.contains("cleared_after_turn_rowid"));

        let item_cols = table_columns(&fresh, "memory_items").unwrap();
        for expected in [
            "item_id",
            "bot_id",
            "scope",
            "canonical_repo_id",
            "repo_slug",
            "kind",
            "title",
            "content_md",
            "verified_level",
            "status",
            "supersedes_id",
            "evidence_episodes_json",
            "linked_files_json",
            "pinned",
            "recall_count",
            "helpful_score",
            "last_recalled_at",
            "created_at",
            "updated_at",
        ] {
            assert!(item_cols.contains(expected), "missing memory_items.{expected}");
        }
        let cursor_cols = table_columns(&fresh, "reflection_cursors").unwrap();
        assert!(cursor_cols.contains("cursor_key"));
        assert!(cursor_cols.contains("last_rowid"));
        assert!(cursor_cols.contains("last_run_at"));
        assert!(cursor_cols.contains("meta_json"));

        let rej_cols = table_columns(&fresh, "evolution_rejections").unwrap();
        assert!(rej_cols.contains("fingerprint"));
        assert!(rej_cols.contains("cooldown_until"));

        // Verify CHECK constraints on memory_items and reflection_cursors.
        fresh
            .execute(
                "INSERT INTO memory_items(item_id, scope, kind, title, content_md, verified_level, created_at, updated_at)
                 VALUES ('mi_1', 'repo_shared', 'pitfall', 't', 'body', 'verified', 1, 1)",
                [],
            )
            .unwrap();
        assert!(
            fresh
                .execute(
                    "INSERT INTO memory_items(item_id, scope, kind, title, content_md, verified_level, created_at, updated_at)
                     VALUES ('mi_bad', 'invalid_scope', 'pitfall', 't', 'body', 'verified', 1, 1)",
                    [],
                )
                .is_err()
        );
        assert!(
            fresh
                .execute(
                    "INSERT INTO reflection_cursors(cursor_key, last_rowid, last_run_at, meta_json)
                     VALUES ('episodes', 5, 1, 'not-json')",
                    [],
                )
                .is_err()
        );

        // 2. Legacy DB (without title/archived_at/context_epoch/cleared_after_turn_rowid) upgrades
        //    in exact TS column order: title -> archived_at -> context_epoch -> cleared_after_turn_rowid.
        let mut legacy = Connection::open_in_memory().unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE chats (
                   chat_id TEXT PRIMARY KEY,
                   bot_id TEXT NOT NULL DEFAULT 'main',
                   channel TEXT NOT NULL,
                   external_thread_id TEXT,
                   scope_space_id TEXT,
                   scope_repo TEXT,
                   frozen_memory_epoch INTEGER NOT NULL DEFAULT 1,
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL,
                   UNIQUE(bot_id, channel, external_thread_id)
                 );
                 INSERT INTO chats(chat_id, bot_id, channel, created_at, updated_at)
                 VALUES ('default', 'main', 'herdr_local', 100, 200);",
            )
            .unwrap();
        migrate_database(&mut legacy).unwrap();
        let (ce, cleared): (i64, i64) = legacy
            .query_row(
                "SELECT context_epoch, cleared_after_turn_rowid FROM chats WHERE chat_id = 'default'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(ce, 1);
        assert_eq!(cleared, 0);

        let mut stmt = legacy.prepare("PRAGMA table_info(chats)").unwrap();
        let ordered_cols: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        let added_tail = &ordered_cols[ordered_cols.len() - 4..];
        assert_eq!(
            added_tail,
            &["title", "archived_at", "context_epoch", "cleared_after_turn_rowid"]
        );
    }
}
