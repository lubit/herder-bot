import type { Database } from "bun:sqlite";
import { BotIdSchema } from "./bot-registry.ts";
import { ModelEffortSchema } from "./model-effort.ts";

const workerStorageSchema = `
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
`;

const threadEffortCheck = `CHECK(effort IN (${ModelEffortSchema.options.map((effort) => "'" + effort + "'").join(", ")}))`;
const threadProviderCheck = "CHECK(provider IN ('auto', 'gateway', 'claude', 'claude-carbon', 'codex', 'agy', 'gemini'))";
const threadEffortColumn = "effort TEXT NOT NULL DEFAULT '' " + threadEffortCheck;
const threadSessionColumns = `(
  chat_id TEXT PRIMARY KEY REFERENCES chats(chat_id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL DEFAULT 'main',
  provider TEXT NOT NULL ${threadProviderCheck},
  model TEXT NOT NULL DEFAULT '',
  ${threadEffortColumn},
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
)`;

const chatColumns = `(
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
)`;

const memoryV2Schema = `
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
`;

const schema = `
CREATE TABLE IF NOT EXISTS chats ${chatColumns};
CREATE TABLE IF NOT EXISTS bot_thread_sessions ${threadSessionColumns};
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
${workerStorageSchema}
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
`;


const runSchema = `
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
`;

function tableColumns(db: Database, table: "chats" | "chat_turns" | "bot_thread_sessions"): ReadonlySet<string> {
  return new Set(db.query<{ name: string }>(`PRAGMA table_info(${table})`).all().map(({ name }) => name));
}

function hasLegacyChatUniqueConstraint(db: Database): boolean {
  const indexes = db.query<{ name: string; unique: number }>("PRAGMA index_list(chats)").all();
  return indexes.some((index) => index.unique === 1 && db.query<{ name: string }>(
    "SELECT name FROM pragma_index_info(?) ORDER BY seqno",
  ).all(index.name).map(({ name }) => name).join(",") === "channel,external_thread_id");
}

function copyColumn(name: string, columns: ReadonlySet<string>, fallback = "NULL"): string {
  return columns.has(name) ? name : fallback;
}

function migrateThreadSessions(db: Database): void {
  const sql = db.query<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bot_thread_sessions'").get()?.sql;
  if (!sql) return;
  const columns = tableColumns(db, "bot_thread_sessions");
  if (columns.has("effort") && sql.includes(threadEffortColumn) && sql.includes(threadProviderCheck)) return;
  const fields = [
    "chat_id", "bot_id", "provider", "model", "effort", "native_session_id", "terminal_id", "terminal_name",
    "instance_id", "host_id", "core_session_id", "status", "last_error", "created_at", "updated_at",
  ];
  const defaults: Readonly<Record<string, string>> = { bot_id: "'main'", model: "''", effort: "''", status: "'stopped'" };
  db.exec(`
    CREATE TABLE bot_thread_sessions_new ${threadSessionColumns};
    INSERT INTO bot_thread_sessions_new (${fields.join(", ")})
      SELECT ${fields.map((field) => copyColumn(field, columns, defaults[field])).join(", ")} FROM bot_thread_sessions;
    DROP TABLE bot_thread_sessions;
    ALTER TABLE bot_thread_sessions_new RENAME TO bot_thread_sessions;
  `);
}

function inferChatBotId(chatId: string, sessionBotId: string | null): string {
  if (sessionBotId !== null && sessionBotId !== "main") return sessionBotId;
  const colon = chatId.indexOf(":");
  const parsed = BotIdSchema.safeParse(colon > 0 && chatId.slice(0, colon));
  return parsed.success ? parsed.data : "main";
}

function rebuildChats(db: Database, columns: ReadonlySet<string>): void {
  db.exec(`CREATE TABLE chats_new ${chatColumns}`);
  const existingBot = copyColumn("bot_id", columns, "'main'");
  db.exec(`
    INSERT INTO chats_new (
      rowid, chat_id, bot_id, channel, external_thread_id, scope_space_id, scope_repo,
      title, frozen_memory_epoch, context_epoch, cleared_after_turn_rowid, archived_at, created_at, updated_at
    ) SELECT rowid, chat_id, ${existingBot}, channel, external_thread_id, scope_space_id, scope_repo,
      ${copyColumn("title", columns)}, frozen_memory_epoch, ${copyColumn("context_epoch", columns, "1")},
      ${copyColumn("cleared_after_turn_rowid", columns, "0")}, ${copyColumn("archived_at", columns)}, created_at, updated_at
      FROM chats;
  `);
  if (!columns.has("bot_id")) {
    const ownership = db.query<{ chat_id: string; session_bot_id: string | null }>(`
      SELECT c.chat_id, s.bot_id AS session_bot_id
        FROM chats c LEFT JOIN bot_thread_sessions s USING(chat_id)
       WHERE (s.bot_id IS NOT NULL AND s.bot_id <> 'main') OR instr(c.chat_id, ':') > 0
    `).all();
    const assign = db.query("UPDATE chats_new SET bot_id = ? WHERE chat_id = ?");
    for (const { chat_id, session_bot_id } of ownership) {
      const botId = inferChatBotId(chat_id, session_bot_id);
      if (botId !== "main") assign.run(botId, chat_id);
    }
  }
  // The original name is kept until after the copy so dependent foreign keys keep targeting chats.
  db.exec("DROP TABLE chats; ALTER TABLE chats_new RENAME TO chats;");
}

function migrateSchema(db: Database): void {
  db.exec(schema);
  migrateThreadSessions(db);
  const chats = tableColumns(db, "chats");
  if (!chats.has("bot_id") || hasLegacyChatUniqueConstraint(db)) {
    rebuildChats(db, chats);
    const violation = db.query<{ table: string }>("PRAGMA foreign_key_check").get();
    if (violation) throw new Error("Foreign key violation during chats migration in " + violation.table);
  } else {
    if (!chats.has("title")) db.exec("ALTER TABLE chats ADD COLUMN title TEXT");
    if (!chats.has("archived_at")) db.exec("ALTER TABLE chats ADD COLUMN archived_at INTEGER");
    if (!chats.has("context_epoch")) db.exec("ALTER TABLE chats ADD COLUMN context_epoch INTEGER NOT NULL DEFAULT 1");
    if (!chats.has("cleared_after_turn_rowid")) db.exec("ALTER TABLE chats ADD COLUMN cleared_after_turn_rowid INTEGER NOT NULL DEFAULT 0");
  }
  if (!tableColumns(db, "chat_turns").has("turn_kind")) {
    db.exec("ALTER TABLE chat_turns ADD COLUMN turn_kind TEXT NOT NULL DEFAULT 'user' CHECK(turn_kind IN ('user', 'run_summary', 'bot_delegate'))");
  }
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS chats_bot_id_immutable BEFORE UPDATE OF bot_id ON chats
    WHEN NEW.bot_id IS NOT OLD.bot_id BEGIN
      SELECT RAISE(ABORT, 'chats.bot_id is immutable');
    END;
    ${runSchema}
    ${memoryV2Schema}
  `);
}

export function migrateDatabase(db: Database): void {
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
  // SQLite cannot disable foreign keys inside a transaction. Leave them enabled for every caller.
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.transaction(() => migrateSchema(db)).immediate();
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

export function ensureWorkerStorage(db: Database): void {
  db.exec(workerStorageSchema);
}
