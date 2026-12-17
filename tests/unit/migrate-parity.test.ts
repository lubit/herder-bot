import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainEngine } from "../../src/chat/brain.ts";
import { HerdrLocalChannelAdapter, InboundHub } from "../../src/chat/channel.ts";
import { InMemoryChatStore, SqliteChatStore } from "../../src/chat/contracts.ts";
import { ChatServer } from "../../src/chat/server.ts";
import { ChatLedger, openDatabase } from "../../src/core/db.ts";
import { migrateDatabase } from "../../src/core/migrate.ts";
import { acquireDaemonLock } from "../../src/daemon/lock.ts";

function schemaSnapshot(db: Database) {
  const tables = db.query<{ name: string }>(
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
  ).all();
  return tables.map(({ name }) => ({
    name,
    columns: db.query("SELECT * FROM pragma_table_info(?) ORDER BY cid").all(name),
    indexes: db.query<{ name: string }>("SELECT * FROM pragma_index_list(?) ORDER BY name").all(name).map((index) => ({
      ...index, columns: db.query("SELECT * FROM pragma_index_info(?) ORDER BY seqno").all(index.name),
    })),
    foreignKeys: db.query("SELECT * FROM pragma_foreign_key_list(?) ORDER BY id, seq").all(name),
  }));
}

function seedLegacyDb(db: Database): void {
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE chats (
      chat_id TEXT PRIMARY KEY, channel TEXT NOT NULL, external_thread_id TEXT,
      scope_space_id TEXT, scope_repo TEXT, title TEXT, frozen_memory_epoch INTEGER NOT NULL DEFAULT 1,
      archived_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE(channel, external_thread_id)
    );
    CREATE TABLE bot_thread_sessions (
      chat_id TEXT PRIMARY KEY REFERENCES chats(chat_id) ON DELETE CASCADE,
      bot_id TEXT NOT NULL DEFAULT 'main', provider TEXT NOT NULL CHECK(provider IN ('codex', 'claude', 'agy')),
      model TEXT NOT NULL DEFAULT '', native_session_id TEXT NOT NULL, terminal_name TEXT,
      updated_at INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE chat_turns (
      turn_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(chat_id) ON DELETE CASCADE,
      client_msg_id TEXT NOT NULL, user_text TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('queued','running','needs_you','succeeded','failed','interrupted')),
      reply_md TEXT, started_at INTEGER, completed_at INTEGER, UNIQUE(chat_id, client_msg_id)
    );
    CREATE TABLE chat_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL REFERENCES chats(chat_id) ON DELETE CASCADE,
      turn_id TEXT, kind TEXT NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
      created_at INTEGER NOT NULL
    );
    INSERT INTO chats (chat_id, channel, external_thread_id, title, archived_at, created_at, updated_at) VALUES
      ('prefix:home', 'herdr_local', 'thread-1', 'Legacy title', 9, 1, 2),
      ('review:home', 'herdr_local', NULL, NULL, NULL, 1, 2),
      ('旧助手:home', 'herdr_local', NULL, NULL, NULL, 1, 2),
      ('.invalid:home', 'herdr_local', NULL, NULL, NULL, 1, 2),
      ('legacy', 'herdr_local', NULL, NULL, NULL, 1, 2);
    INSERT INTO bot_thread_sessions (chat_id, bot_id, provider, model, native_session_id, terminal_name, updated_at, created_at) VALUES
      ('prefix:home', 'qa', 'codex', 'old-model', 'old-session', 'old-terminal', 8, 3),
      ('review:home', 'main', 'codex', '', 'main-session', NULL, 8, 3);
    INSERT INTO chat_turns (turn_id, chat_id, client_msg_id, user_text, status, reply_md)
      VALUES ('old-turn', 'prefix:home', 'old-msg', 'legacy text', 'succeeded', 'legacy reply');
    INSERT INTO chat_events (seq, chat_id, turn_id, kind, payload_json, created_at) VALUES
      (41, 'prefix:home', 'old-turn', 'turn_done', '{"status":"succeeded"}', 7),
      (80, 'prefix:home', 'old-turn', 'system_notice', '{}', 8);
    DELETE FROM chat_events WHERE seq = 80;
  `);
}

test("openDatabase and SqliteChatStore initialize identical tables and indexes", () => {
  const fromOpen = openDatabase(":memory:");
  const fromStore = new Database(":memory:");
  try {
    new SqliteChatStore(fromStore);
    expect(schemaSnapshot(fromStore)).toEqual(schemaSnapshot(fromOpen));
    expect(fromStore.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  } finally {
    fromStore.close();
    fromOpen.close();
  }
});

test("migration backfills immutable Bot ownership and preserves legacy history", () => {
  const directory = mkdtempSync(join(tmpdir(), "bot-migrate-"));
  const path = join(directory, "botd.sqlite");
  try {
    const legacy = new Database(path);
    try { seedLegacyDb(legacy); } finally { legacy.close(); }

    const db = openDatabase(path);
    try {
      const store = new SqliteChatStore(db);
      expect(Object.fromEntries(db.query<{ chat_id: string; bot_id: string }>("SELECT chat_id, bot_id FROM chats")
        .all().map(({ chat_id, bot_id }) => [chat_id, bot_id]))).toEqual({
        "prefix:home": "qa",
        "review:home": "review",
        "旧助手:home": "旧助手",
        ".invalid:home": "main",
        legacy: "main",
      });
      expect(store.getChat("prefix:home")?.archived_at).toBe(9);
      expect(store.getChat("prefix:home")).toMatchObject({ context_epoch: 1, cleared_after_turn_rowid: 0 });
      expect(db.query("SELECT title FROM chats WHERE chat_id = 'prefix:home'").get()).toEqual({ title: "Legacy title" });
      expect(db.query(`
        SELECT provider, model, native_session_id, terminal_name, status, created_at, updated_at
        FROM bot_thread_sessions WHERE chat_id = 'prefix:home'
      `).get()).toEqual({
        provider: "codex", model: "old-model", native_session_id: "old-session", terminal_name: "old-terminal",
        status: "stopped", created_at: 3, updated_at: 8,
      });
      expect(store.getTurn("old-turn")?.turn_kind).toBe("user");
      expect(store.getTurn("old-turn")?.reply_md).toBe("legacy reply");
      expect(store.listEventsAfter("prefix:home", 40).map(({ seq }) => seq)).toEqual([41]);
      const summary = store.appendEvent({ chat_id: "prefix:home", kind: "run_summary", payload: { turn_kind: "run_summary" } });
      expect(summary.seq).toBeGreaterThan(80);
      store.appendEvent({ chat_id: "prefix:home", kind: "run_update", payload: { turn_kind: "bot_delegate" } });
      expect(() => db.run("UPDATE chats SET bot_id = 'other' WHERE chat_id = 'prefix:home'")).toThrow("chats.bot_id is immutable");
      expect(() => db.run("UPDATE chat_turns SET turn_kind = 'unknown' WHERE turn_id = 'old-turn'")).toThrow(/CHECK/u);
      db.run("UPDATE bot_thread_sessions SET bot_id = 'other' WHERE chat_id = 'prefix:home'");
    } finally { db.close(); }

    const reopened = new Database(path);
    try {
      const store = new SqliteChatStore(reopened);
      expect(reopened.query("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(store.getChat("prefix:home")?.bot_id).toBe("qa");
      expect(store.listEventsAfter("prefix:home", 41).map(({ kind, payload }) => ({ kind, payload }))).toEqual([
        { kind: "run_summary", payload: { turn_kind: "run_summary" } },
        { kind: "run_update", payload: { turn_kind: "bot_delegate" } },
      ]);
      reopened.run("DELETE FROM chats WHERE chat_id = 'prefix:home'");
      expect(store.getTurn("old-turn")).toBeNull();
      expect(store.listEventsAfter("prefix:home", 0)).toEqual([]);
    } finally { reopened.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("Stage 12 upgrades Bot-owned chats in place and retains memory constraints on reopen", () => {
  const db = new Database(":memory:");
  try {
    db.exec(
      "CREATE TABLE chats (chat_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL DEFAULT 'main', channel TEXT NOT NULL, "
      + "external_thread_id TEXT, scope_space_id TEXT, scope_repo TEXT, frozen_memory_epoch INTEGER NOT NULL DEFAULT 1, "
      + "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(bot_id, channel, external_thread_id)); "
      + "INSERT INTO chats(chat_id, bot_id, channel, frozen_memory_epoch, created_at, updated_at) "
      + "VALUES ('review:home', 'review', 'herdr_local', 7, 10, 20);",
    );
    migrateDatabase(db);
    const epochs = db.query("SELECT context_epoch, cleared_after_turn_rowid, frozen_memory_epoch FROM chats WHERE chat_id = 'review:home'");
    expect(epochs.get()).toEqual({ context_epoch: 1, cleared_after_turn_rowid: 0, frozen_memory_epoch: 7 });
    expect(db.query("SELECT name, type, [notnull], dflt_value FROM pragma_table_info('chats') "
      + "WHERE cid >= 9 ORDER BY cid").all()).toEqual([
      { name: "title", type: "TEXT", notnull: 0, dflt_value: null },
      { name: "archived_at", type: "INTEGER", notnull: 0, dflt_value: null },
      { name: "context_epoch", type: "INTEGER", notnull: 1, dflt_value: "1" },
      { name: "cleared_after_turn_rowid", type: "INTEGER", notnull: 1, dflt_value: "0" },
    ]);
    db.run("UPDATE chats SET context_epoch = 3, cleared_after_turn_rowid = 12 WHERE chat_id = 'review:home'");
    const insert = db.query("INSERT INTO memory_items(item_id, scope, kind, title, content_md, verified_level, "
      + "supersedes_id, evidence_episodes_json, linked_files_json, pinned, created_at, updated_at) "
      + "VALUES (?, ?, ?, 'Title', 'Content', ?, ?, ?, ?, ?, 1, 1)");
    const memoryRow = ["bot_private", "decision", "verified", null, "[]", "[]", 0] as const;
    insert.run("base", ...memoryRow);
    expect(db.query("SELECT bot_id, status, recall_count, helpful_score FROM memory_items").get())
      .toEqual({ bot_id: "main", status: "active", recall_count: 0, helpful_score: 0 });
    for (const [column, value] of [[0, "open"], [1, "unknown"], [2, "unchecked"], [4, "invalid"], [5, "invalid"], [6, 2]] as const) {
      expect(() => insert.run("invalid", ...memoryRow.map((part, index) => column === index ? value : part))).toThrow(/CHECK/u);
    }
    expect(() => insert.run("dangling", ...memoryRow.map((part, index) => index === 3 ? "absent" : part))).toThrow(/FOREIGN KEY/u);
    expect(() => db.run("UPDATE memory_items SET status = 'unknown'")).toThrow(/CHECK/u);
    const indexColumns = (name: string) => db.query<{ name: string }>("SELECT name FROM pragma_index_info(?) ORDER BY seqno").all(name)
      .map((column) => column.name);
    expect(indexColumns("idx_memory_items_scope")).toEqual(["scope", "bot_id", "canonical_repo_id", "status"]);
    expect(indexColumns("idx_memory_items_repo")).toEqual(["repo_slug", "status", "kind"]);
    db.run("INSERT INTO reflection_cursors(cursor_key, last_run_at) VALUES ('episodes', 7)");
    expect(db.query("SELECT last_rowid, meta_json FROM reflection_cursors").get()).toEqual({ last_rowid: 0, meta_json: "{}" });
    expect(() => db.run("UPDATE reflection_cursors SET meta_json = 'invalid'")).toThrow(/CHECK/u);
    db.run("UPDATE reflection_cursors SET last_rowid = 5");
    db.run("INSERT INTO evolution_rejections(fingerprint, kind, reason, cooldown_until, created_at) "
      + "VALUES ('workflow', 'skill_proposal', 'already covered', 9, 7)");
    expect(() => db.run("INSERT INTO evolution_rejections(fingerprint, kind, cooldown_until, created_at) "
      + "VALUES ('workflow', 'skill_proposal', 10, 8)")).toThrow(/UNIQUE/u);

    const before = schemaSnapshot(db);
    migrateDatabase(db);
    expect(schemaSnapshot(db)).toEqual(before);
    expect(epochs.get()).toEqual({ context_epoch: 3, cleared_after_turn_rowid: 12, frozen_memory_epoch: 7 });
    expect(db.query("SELECT item_id FROM memory_items").all()).toEqual([{ item_id: "base" }]);
    expect(db.query("SELECT last_rowid FROM reflection_cursors").get()).toEqual({ last_rowid: 5 });
    expect(db.query("SELECT bot_id, reason FROM evolution_rejections").get()).toEqual({ bot_id: "main", reason: "already covered" });
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { db.close(); }
});

test("migrated chats allow the same external thread for different Bots", () => {
  const db = new Database(":memory:");
  try {
    seedLegacyDb(db);
    const store = new SqliteChatStore(db);
    const ledger = new ChatLedger(db);
    const origin = { channel: "herdr_local", externalThreadId: "thread-1" };
    expect(ledger.createChat({ ...origin, botId: "qa" })).toBe("prefix:home");
    expect(ledger.createChat({ ...origin, chatId: "main-chat" })).toBe("main-chat");
    expect(ledger.createChat(origin)).toBe("main-chat");
    expect(store.getChat("main-chat")?.bot_id).toBe("main");
    expect(() => store.ensureChat({ chat_id: "duplicate", bot_id: "qa", external_thread_id: "thread-1" })).toThrow(/UNIQUE/u);
    const { turn } = store.submitTurn({ chat_id: "main-chat", client_msg_id: "new-msg", user_text: "hello" });
    expect(turn.turn_kind).toBe("user");
  } finally { db.close(); }
});

test("a Run dispatch can only have one open question across attempts", () => {
  const db = openDatabase(":memory:");
  try {
    const ledger = new ChatLedger(db);
    const chatId = ledger.createChat({ channel: "herdr_local" });
    const turnId = ledger.submitTurn({ chatId, clientMsgId: "origin", userText: "Run two workers" });
    db.run(`INSERT INTO bot_runs (run_id, initiator_bot_id, origin_chat_id, origin_turn_id, origin_channel,
      objective, delegation_depth, status, created_at, updated_at)
      VALUES ('run', 'main', ?, ?, 'herdr_local', 'Review', 0, 'running', 1, 1)`, chatId, turnId);
    db.exec(`INSERT INTO bot_run_dispatches (dispatch_id, run_id, seq, target_kind, title, task_spec, status, created_at, updated_at)
      VALUES ('dispatch-1', 'run', 1, 'worker', 'First', 'Review', 'waiting_for_input', 1, 1),
             ('dispatch-2', 'run', 2, 'worker', 'Second', 'Review', 'waiting_for_input', 1, 1)`);
    const openQuestion = db.query(`INSERT INTO bot_run_questions
      (question_id, dispatch_id, attempt_id, event_id, kind, prompt, status, created_at)
      VALUES (?, ?, ?, ?, 'question', 'Which option?', 'open', 1)`);
    openQuestion.run("question-1", "dispatch-1", "attempt-1", "event-1");
    expect(() => openQuestion.run("question-2", "dispatch-1", "attempt-2", "event-2")).toThrow(/UNIQUE/u);
    openQuestion.run("question-3", "dispatch-2", "attempt-3", "event-3");
    db.run("UPDATE bot_run_questions SET status = 'answered' WHERE question_id = 'question-1'");
    openQuestion.run("question-2", "dispatch-1", "attempt-2", "event-2");
    expect(db.query("SELECT question_id, status FROM bot_run_questions ORDER BY question_id").all()).toEqual([
      { question_id: "question-1", status: "answered" },
      { question_id: "question-2", status: "open" },
      { question_id: "question-3", status: "open" },
    ]);
  } finally { db.close(); }
});

function acquireLockInChild(stateDir: string) {
  const result = spawnSync(process.execPath, ["-e", `
    import { acquireDaemonLock } from "./src/daemon/lock.ts";
    acquireDaemonLock(process.argv[1]!);
  `, stateDir], { cwd: join(import.meta.dir, "../.."), encoding: "utf8", timeout: 3_000 });
  if (result.error) throw result.error;
  return result;
}

test("daemon lock excludes another process and releases only its own file", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "bot-lock-"));
  try {
    const lock = acquireDaemonLock(stateDir);
    try {
      const contender = acquireLockInChild(stateDir);
      expect(contender.status).toBe(1);
      expect(contender.stderr).toContain("Daemon is already running");
      expect(readFileSync(lock.path, "utf8").trim()).toBe(String(process.pid));
      renameSync(lock.path, join(stateDir, "original.lock"));
      writeFileSync(lock.path, "replacement\n", { mode: 0o600 });
      lock.release();
      expect(readFileSync(lock.path, "utf8")).toBe("replacement\n");
    } finally { lock.release(); }
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
});

test("daemon lock reclaims the record left by an exited process", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "bot-stale-lock-"));
  const path = join(stateDir, "botd.lock");
  try {
    const owner = acquireLockInChild(stateDir);
    expect(owner.status).toBe(0);
    expect(readFileSync(path, "utf8").trim()).toBe(String(owner.pid));
    const lock = acquireDaemonLock(stateDir);
    try { expect(readFileSync(path, "utf8").trim()).toBe(String(process.pid)); }
    finally { lock.release(); }
    expect(existsSync(path)).toBe(false);
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
});

test("POST routes authenticate by default before invoking handlers", async () => {
  const directory = mkdtempSync(join(tmpdir(), "bot-route-auth-"));
  const store = new InMemoryChatStore();
  const hub = new InboundHub();
  const localAdapter = new HerdrLocalChannelAdapter();
  hub.register(localAdapter);
  const brain = new BrainEngine({ store, hub });
  const server = new ChatServer({ store, hub, localAdapter, brain, endpointPath: join(directory, "endpoint.json") });
  const path = "/v1/test-mutation";
  let calls = 0;
  server.registerRoute({ method: "POST", path, handler: ({ principal, body }) => {
    calls += 1;
    return Response.json({ principal, body });
  } });
  try {
    const { token, port } = await server.start();
    const base = "http://127.0.0.1:" + port;
    const post = (route: string, headers?: HeadersInit, body = "{") => fetch(base + route, { method: "POST", headers, body });
    const bearer = { Authorization: "Bearer " + token };
    const legacy = { "x-bot-token": token };
    for (const route of [path, "/v1/ws", "/v1/health", "/v1/unknown"]) {
      const response = await post(route);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ ok: false, error: "unauthorized" });
    }
    expect((await post(path, { Authorization: "Bearer incorrect" })).status).toBe(401);
    expect((await post(path, legacy)).status).toBe(401);
    expect(calls).toBe(0);
    const authorized = await post(path, bearer, '{"input":true}');
    expect(authorized.status).toBe(200);
    expect(await authorized.json()).toEqual({ principal: { kind: "human" }, body: { input: true } });
    expect(calls).toBe(1);
    expect((await fetch(base + "/v1/health")).status).toBe(200);
    expect((await post("/v1/ws", bearer)).status).toBe(400);
    expect((await post("/v1/unknown", bearer)).status).toBe(404);
    expect((await post("/v1/chat/send", legacy)).status).toBe(400);
    expect((await post("/v1/models/select", legacy)).status).toBe(401);
  } finally {
    await server.stop();
    await hub.stopAll();
    rmSync(directory, { recursive: true, force: true });
  }
});
