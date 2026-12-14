import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { redactJson, redactText } from "./redact.ts";
import type { JsonValue } from "./redact.ts";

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

const threadSessionColumns = `(
  chat_id TEXT PRIMARY KEY REFERENCES chats(chat_id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL DEFAULT 'main',
  provider TEXT NOT NULL CHECK(provider IN ('auto', 'gateway', 'claude', 'claude-carbon', 'codex', 'agy')),
  model TEXT NOT NULL DEFAULT '',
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

const schema = `
CREATE TABLE IF NOT EXISTS chats (
  chat_id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  external_thread_id TEXT,
  scope_space_id TEXT,
  scope_repo TEXT,
  title TEXT,
  frozen_memory_epoch INTEGER NOT NULL DEFAULT 1,
  archived_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(channel, external_thread_id)
);
CREATE TABLE IF NOT EXISTS bot_thread_sessions ${threadSessionColumns};
CREATE TABLE IF NOT EXISTS chat_turns (
  turn_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(chat_id) ON DELETE CASCADE,
  client_msg_id TEXT NOT NULL,
  user_text TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','running','needs_you','succeeded','failed','interrupted')),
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

export function openDatabase(path: string, options: { readonly recoverRunning?: boolean } = {}): Database {
  const db = new Database(path, { create: true, strict: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    db.transaction(() => {
      db.exec(schema);
      const threadSchema = db.query<{ sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bot_thread_sessions'",
      ).get()?.sql;
      if (threadSchema && (!threadSchema.includes("'claude-carbon'") || !threadSchema.includes("'auto'"))) {
        db.exec(`
          CREATE TABLE bot_thread_sessions_new ${threadSessionColumns};
          INSERT INTO bot_thread_sessions_new SELECT * FROM bot_thread_sessions;
          DROP TABLE bot_thread_sessions;
          ALTER TABLE bot_thread_sessions_new RENAME TO bot_thread_sessions;
        `);
      }
      const chatColumns = new Set(db.query<{ name: string }>("PRAGMA table_info(chats)").all().map(({ name }) => name));
      if (!chatColumns.has("title")) {
        db.exec("ALTER TABLE chats ADD COLUMN title TEXT");
      }
      if (!chatColumns.has("archived_at")) {
        db.exec("ALTER TABLE chats ADD COLUMN archived_at INTEGER");
      }
    }).immediate();
    if (options.recoverRunning ?? true) recoverInterruptedTurns(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function ensureWorkerStorage(db: Database): void {
  db.exec(workerStorageSchema);
}

const id = z.string().min(1).max(512);
const chatInput = z.object({
  chatId: id.optional(), channel: id, externalThreadId: id.optional(), scopeSpaceId: id.optional(), scopeRepo: id.optional(),
});
const submitInput = z.object({ chatId: id, clientMsgId: id, userText: z.string() });
const statusInput = z.object({
  status: z.enum(["running", "needs_you", "succeeded", "failed", "interrupted"]),
  replyMd: z.string().optional(),
});
const json: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.string(), z.number().finite(), z.boolean(), z.null(), z.array(json), z.record(json),
]));
const eventInput = z.object({ chatId: id, turnId: id.optional(), kind: id, payload: json });

export type TurnStatus = "queued" | z.infer<typeof statusInput>["status"];
export interface ChatTurn {
  readonly turn_id: string;
  readonly chat_id: string;
  readonly client_msg_id: string;
  readonly user_text: string;
  readonly status: TurnStatus;
  readonly reply_md: string | null;
  readonly started_at: number | null;
  readonly completed_at: number | null;
}
export interface ChatEvent {
  readonly seq: number;
  readonly chat_id: string;
  readonly turn_id: string | null;
  readonly kind: string;
  readonly payload_json: string;
  readonly created_at: number;
}

export class IdempotencyConflictError extends Error {
  constructor() {
    super("Idempotency conflict for (chat_id, client_msg_id)");
    this.name = "IdempotencyConflictError";
  }
}

function addEvent(db: Database, event: z.infer<typeof eventInput>, now: number): number {
  const result = db.run("INSERT INTO chat_events(chat_id, turn_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?)",
    event.chatId, event.turnId ?? null, event.kind, JSON.stringify(event.payload), now);
  return Number(result.lastInsertRowid);
}

export function recoverInterruptedTurns(db: Database, now = Date.now()): number {
  return db.transaction(() => {
    const turned = db.query<Pick<ChatTurn, "turn_id" | "chat_id">>(
      "UPDATE chat_turns SET status = 'interrupted', completed_at = ? WHERE status = 'running' RETURNING turn_id, chat_id",
    ).all(now);
    for (const { chat_id, turn_id } of turned) {
      db.run("UPDATE chats SET updated_at = ? WHERE chat_id = ?", now, chat_id);
      addEvent(db, { chatId: chat_id, turnId: turn_id, kind: "turn_done", payload: { status: "interrupted" } }, now);
    }
    return turned.length;
  }).immediate();
}

const transitions: Readonly<Record<TurnStatus, readonly TurnStatus[]>> = {
  queued: ["interrupted"], running: ["needs_you", "succeeded", "failed", "interrupted"],
  needs_you: ["running", "failed", "interrupted"], succeeded: [], failed: [], interrupted: [],
};

export class ChatLedger {
  constructor(private readonly db: Database, private readonly clock = Date.now, private readonly secrets: readonly string[] = []) {}

  createChat(input: z.input<typeof chatInput>): string {
    const chat = chatInput.parse(input);
    return this.db.transaction(() => {
      const channel = redactText(chat.channel, this.secrets);
      const externalThreadId = chat.externalThreadId ?? null;
      const existing = externalThreadId === null ? null : this.db.query<{ chat_id: string }>(
        "SELECT chat_id FROM chats WHERE channel = ? AND external_thread_id = ?",
      ).get(channel, externalThreadId);
      if (existing) return existing.chat_id;
      const now = this.clock();
      const chatId = chat.chatId ?? randomUUID();
      this.db.run(`INSERT INTO chats(chat_id, channel, external_thread_id, scope_space_id, scope_repo, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`, chatId, channel, externalThreadId,
        chat.scopeSpaceId ? redactText(chat.scopeSpaceId, this.secrets) : null,
        chat.scopeRepo ? redactText(chat.scopeRepo, this.secrets) : null, now, now);
      return chatId;
    }).immediate();
  }

  submitTurn(input: z.input<typeof submitInput>): string {
    const { chatId, clientMsgId, userText } = submitInput.parse(input);
    const fingerprint = createHash("sha256").update(userText, "utf16le").digest("hex");
    return this.db.transaction(() => {
      const existing = this.db.query<{ turn_id: string; user_text: string; fingerprint: string | null }>(`
        SELECT t.turn_id, t.user_text, f.fingerprint FROM chat_turns t
        LEFT JOIN chat_turn_fingerprints f USING(turn_id) WHERE t.chat_id = ? AND t.client_msg_id = ?
      `).get(chatId, clientMsgId);
      if (existing) {
        if (existing.fingerprint === null ? existing.user_text !== userText : existing.fingerprint !== fingerprint) {
          throw new IdempotencyConflictError();
        }
        return existing.turn_id;
      }
      const turnId = randomUUID();
      const now = this.clock();
      const text = redactText(userText, this.secrets);
      this.db.run("INSERT INTO chat_turns(turn_id, chat_id, client_msg_id, user_text, status) VALUES (?, ?, ?, ?, 'queued')",
        turnId, chatId, clientMsgId, text);
      this.db.run("INSERT INTO chat_turn_fingerprints VALUES (?, ?)", turnId, fingerprint);
      this.db.run("UPDATE chats SET archived_at = NULL, updated_at = ? WHERE chat_id = ?", now, chatId);
      addEvent(this.db, { chatId, turnId, kind: "user_msg", payload: { text, client_msg_id: clientMsgId } }, now);
      return turnId;
    }).immediate();
  }

  claimNextTurn(input: string): ChatTurn | null {
    const chatId = id.parse(input);
    return this.db.transaction(() => {
      const turn = this.db.query<ChatTurn>(`SELECT * FROM chat_turns WHERE chat_id = ? AND status = 'queued'
        AND NOT EXISTS (SELECT 1 FROM chat_turns WHERE chat_id = ? AND status IN ('running','needs_you'))
        ORDER BY rowid LIMIT 1`).get(chatId, chatId);
      return turn ? this.updateTurn(turn, "running") : null;
    }).immediate();
  }

  transitionTurn(turnId: string, input: z.input<typeof statusInput>): ChatTurn {
    const { status, replyMd } = statusInput.parse(input);
    return this.db.transaction(() => {
      const turn = this.getTurn(turnId);
      if (!turn) throw new Error("Turn is missing");
      if (!transitions[turn.status].includes(status)) throw new Error("Cannot transition turn from " + turn.status + " to " + status);
      return this.updateTurn(turn, status, replyMd);
    }).immediate();
  }

  getTurn(turnId: string): ChatTurn | null {
    return this.db.query<ChatTurn>("SELECT * FROM chat_turns WHERE turn_id = ?").get(id.parse(turnId));
  }

  private updateTurn(turn: ChatTurn, status: TurnStatus, replyMd?: string): ChatTurn {
    const now = this.clock();
    const done = status === "succeeded" || status === "failed" || status === "interrupted";
    const updated = {
      ...turn, status,
      reply_md: replyMd === undefined ? turn.reply_md : redactText(replyMd, this.secrets),
      started_at: turn.started_at ?? (status === "running" ? now : null),
      completed_at: done ? now : null,
    };
    this.db.run("UPDATE chat_turns SET status = ?, reply_md = ?, started_at = ?, completed_at = ? WHERE turn_id = ?",
      status, updated.reply_md, updated.started_at, updated.completed_at, turn.turn_id);
    this.db.run("UPDATE chats SET updated_at = ? WHERE chat_id = ?", now, turn.chat_id);
    if (done) addEvent(this.db, { chatId: turn.chat_id, turnId: turn.turn_id, kind: "turn_done",
      payload: { status, ...(updated.reply_md === null ? {} : { reply_md: updated.reply_md }) } }, now);
    return updated;
  }

  appendEvent(input: z.input<typeof eventInput>): number {
    const event = eventInput.parse(input);
    return this.db.transaction(() => {
      if (event.turnId && this.getTurn(event.turnId)?.chat_id !== event.chatId) {
        throw new Error("Event turn does not belong to the chat");
      }
      return addEvent(this.db, { ...event, kind: redactText(event.kind, this.secrets), payload: redactJson(event.payload, this.secrets) },
        this.clock());
    }).immediate();
  }

  eventsAfter(chatId: string, afterSeq = 0, limit = 500): readonly ChatEvent[] {
    return this.db.query<ChatEvent>("SELECT * FROM chat_events WHERE chat_id = ? AND seq > ? ORDER BY seq LIMIT ?")
      .all(id.parse(chatId), z.number().int().safe().nonnegative().parse(afterSeq), z.number().int().min(1).max(5000).parse(limit));
  }
}

export interface EpisodeRow {
  readonly episode_id: string;
  readonly host_id: string;
  readonly space_id: string | null;
  readonly repo_slug: string | null;
  readonly harness: string;
  readonly title: string;
  readonly goal: string;
  readonly verified_level: "verified" | "pitfall" | "unverified";
  readonly summary_md: string;
  readonly pitfalls_md: string | null;
  readonly user_corrections_json: string | null;
  readonly git_commits_json: string | null;
  readonly md_path: string;
  readonly deleted_at: number | null;
  readonly created_at: number;
}

const cjk = "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]";
const word = "(?:(?!" + cjk + ")[\\p{L}\\p{N}\\p{M}])";
const memoryWords = new RegExp("(" + cjk + "+)|" + word + "+(?:[-_.:/]+" + word + "+)*(?:\\+{1,2}|#)?", "gu");

export function memoryTokens(text: string, forIndex = false): readonly string[] {
  return [...text.normalize("NFKC").toLowerCase().matchAll(memoryWords)].flatMap(([full, asian]) => {
    if (asian) {
      const characters = [...asian];
      const pairs = characters.slice(1).map((character, i) => "c" + characters[i] + character);
      return [...pairs, ...(forIndex || characters.length === 1 ? characters.map((char) => "c" + char) : [])];
    }
    // Encoding retains punctuation as part of one FTS5 token (HTTP-503 and HTTP-5030 stay distinct).
    return /[-_.:/+#]/.test(full) ? ["p" + Buffer.from(full).toString("hex")] : ["w" + full];
  });
}

export function saveEpisode(db: Database, row: EpisodeRow): void {
  db.run(`INSERT INTO episodes(episode_id, host_id, space_id, repo_slug, harness, title, goal, verified_level,
      summary_md, pitfalls_md, user_corrections_json, git_commits_json, md_path, deleted_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(episode_id) DO UPDATE SET host_id=excluded.host_id, space_id=excluded.space_id, repo_slug=excluded.repo_slug,
      harness=excluded.harness, title=excluded.title, goal=excluded.goal, verified_level=excluded.verified_level,
      summary_md=excluded.summary_md, pitfalls_md=excluded.pitfalls_md, user_corrections_json=excluded.user_corrections_json,
      git_commits_json=excluded.git_commits_json, md_path=excluded.md_path, deleted_at=excluded.deleted_at, created_at=excluded.created_at`,
    row.episode_id, row.host_id, row.space_id, row.repo_slug, row.harness, row.title, row.goal, row.verified_level,
    row.summary_md, row.pitfalls_md, row.user_corrections_json, row.git_commits_json, row.md_path, row.deleted_at, row.created_at);
  db.run("DELETE FROM episodes_fts WHERE episode_id = ?", row.episode_id);
  if (row.deleted_at !== null) return;
  const index = (text: string | null) => memoryTokens(text ?? "", true).join(" ");
  const corrections: string[] = row.user_corrections_json ? JSON.parse(row.user_corrections_json) : [];
  db.run(`INSERT INTO episodes_fts(episode_id, repo_slug, title, summary_md, pitfalls_md, user_corrections_text)
    VALUES (?, ?, ?, ?, ?, ?)`, row.episode_id, index(row.repo_slug), index(row.title), index(row.goal + " " + row.summary_md),
    index(row.pitfalls_md), index(corrections.join(" ")));
}
