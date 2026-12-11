import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function load<T>(module: Promise<T>): Promise<T> {
  await expect(module).resolves.toBeDefined();
  return module;
}

const ledger = () => load(import("../../src/core/db.ts"));
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "hb-db-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function usingDb<T extends { close(): void }>(db: T, body: (db: T) => void): void {
  try { body(db); } finally { db.close(); }
}

test("initializes the full schema with WAL, foreign keys and constrained work generations", async () => {
  const { openDatabase } = await ledger();
  usingDb(openDatabase(join(root, "botd.sqlite")), (db) => {
    expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    const tables = db.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all().map(({ name }) => name);
    for (const table of ["chats", "chat_turns", "chat_events", "ingest_sources", "episodes", "episodes_fts",
      "bot_items", "bot_work", "skills_registry", "autonomy_grants"]) expect(tables).toContain(table);
    expect(() => db.run("INSERT INTO chat_events(chat_id, kind, payload_json, created_at) VALUES ('missing','delta','{}',1)")).toThrow(/FOREIGN KEY/);
    const add = db.query("INSERT INTO bot_work(work_id, source, external_id, generation, run_id, attempt_id, host_id, created_at) VALUES (?, 'cli', 'ext', ?, 'r', 'a', 'h', 1)");
    add.run("first", 1);
    expect(() => add.run("second", 2)).toThrow(/UNIQUE/);
    db.run("UPDATE bot_work SET closed_at = 2 WHERE work_id = 'first'");
    add.run("second", 2);
  });
});

test("deduplicates the same client message and records a single submission event", async () => {
  const { ChatLedger, openDatabase } = await ledger();
  usingDb(openDatabase(":memory:"), (db) => {
    const chat = new ChatLedger(db, () => 10);
    const a = chat.createChat({ channel: "cli", externalThreadId: "ext", scopeSpaceId: "blue", scopeRepo: "repo" });
    expect(chat.createChat({ channel: "cli", externalThreadId: "ext" })).toBe(a);
    const b = chat.createChat({ channel: "cli" });
    const msg = { chatId: a, clientMsgId: "1", userText: "  原样文本  " };
    const turn = chat.submitTurn(msg);
    expect(chat.submitTurn({ ...msg })).toBe(turn);
    expect(chat.submitTurn({ ...msg, chatId: b })).not.toBe(turn);
    expect(() => chat.submitTurn({ ...msg, userText: msg.userText.trim() })).toThrow(/conflict/i);
    expect(chat.eventsAfter(a).map(({ kind }) => kind)).toEqual(["user_msg"]);
    expect(db.query("SELECT user_text, status FROM chat_turns WHERE turn_id = ?").get(turn))
      .toEqual({ user_text: msg.userText, status: "queued" });
  });
});

test("keeps exact idempotency for distinct texts that redact to the same value", async () => {
  const { ChatLedger, openDatabase } = await ledger();
  usingDb(openDatabase(":memory:"), (db) => {
    const chat = new ChatLedger(db);
    const chatId = chat.createChat({ channel: "herdr_local" });
    const message = { chatId, clientMsgId: "one", userText: "api_key=example-key-12345" };
    const turnId = chat.submitTurn(message);
    expect(chat.submitTurn(message)).toBe(turnId);
    expect(() => chat.submitTurn({ ...message, userText: "api_key=example-key-67890" })).toThrow(/conflict/i);
    expect(db.query("SELECT user_text FROM chat_turns WHERE turn_id = ?").get(turnId))
      .toEqual({ user_text: "api_key=[REDACTED]" });
    chat.appendEvent({ chatId, turnId, kind: "delta", payload: { token: "baretext", text: message.userText } });
    expect(JSON.stringify(chat.eventsAfter(chatId))).not.toContain("baretext");
    expect(JSON.stringify(chat.eventsAfter(chatId))).not.toContain("example-key");
  });
});

test("claims FIFO per chat and holds the queue through an approval round trip", async () => {
  const { ChatLedger, openDatabase } = await ledger();
  usingDb(openDatabase(":memory:"), (db) => {
    const chat = new ChatLedger(db, () => 100);
    const a = chat.createChat({ channel: "cli" });
    const b = chat.createChat({ channel: "cli" });
    const submit = (chatId: string, clientMsgId: string) => chat.submitTurn({ chatId, clientMsgId, userText: "work" });
    const first = submit(a, "1");
    const second = submit(a, "2");
    const parallel = submit(b, "1");
    expect(chat.claimNextTurn(a)?.turn_id).toBe(first);
    expect(chat.claimNextTurn(a)).toBeNull();
    expect(chat.claimNextTurn(b)?.turn_id).toBe(parallel);
    expect(() => chat.transitionTurn(second, { status: "running" })).toThrow(/queued/);
    chat.transitionTurn(first, { status: "needs_you" });
    expect(chat.claimNextTurn(a)).toBeNull();
    chat.transitionTurn(first, { status: "running" });
    chat.transitionTurn(first, { status: "succeeded", replyMd: "Done" });
    expect(chat.claimNextTurn(a)?.turn_id).toBe(second);
    expect(() => chat.transitionTurn(first, { status: "failed" })).toThrow(/succeeded/);
    expect(() => chat.transitionTurn("missing", { status: "failed" })).toThrow(/missing/);
    chat.transitionTurn(second, { status: "failed" });
    expect(chat.claimNextTurn(a)).toBeNull();
    expect(db.query("SELECT reply_md, started_at, completed_at FROM chat_turns WHERE turn_id = ?").get(first))
      .toEqual({ reply_md: "Done", started_at: 100, completed_at: 100 });
  });
});

test("reopens an interrupted turn and resumes the chat event cursor without crossing chats", async () => {
  const { ChatLedger, openDatabase } = await ledger();
  const file = join(root, "restart.sqlite");
  const before = openDatabase(file);
  const chat = new ChatLedger(before);
  const chatId = chat.createChat({ channel: "feishu" });
  const other = chat.createChat({ channel: "slack" });
  const turnId = chat.submitTurn({ chatId, clientMsgId: "once", userText: "resume" });
  const queued = chat.submitTurn({ chatId, clientMsgId: "twice", userText: "queued" });
  chat.claimNextTurn(chatId);
  const seq = chat.appendEvent({ chatId, turnId, kind: "delta", payload: { part: "a" } });
  chat.appendEvent({ chatId: other, kind: "proposal_card", payload: {} });
  expect(() => chat.appendEvent({ chatId: other, turnId, kind: "delta", payload: {} })).toThrow(/chat/i);
  const delta = chat.appendEvent({ chatId, turnId, kind: "delta", payload: { part: "b" } });
  usingDb(openDatabase(file, { recoverRunning: false }), (reader) => {
    expect(reader.query("SELECT status FROM chat_turns WHERE turn_id = ?").get(turnId)).toEqual({ status: "running" });
  });
  before.close();
  usingDb(openDatabase(file), (db) => {
    const restarted = new ChatLedger(db);
    expect(restarted.eventsAfter(chatId, seq, 1).map((event) => event.seq)).toEqual([delta]);
    const events = restarted.eventsAfter(chatId, delta);
    expect(events.map(({ kind, turn_id }) => [kind, turn_id])).toEqual([["turn_done", turnId]]);
    expect(JSON.parse(events[0]!.payload_json)).toEqual({ status: "interrupted" });
    expect(restarted.claimNextTurn(chatId)?.turn_id).toBe(queued);
  });
});

test("loads isolated directories and preserves existing bot materials and settings", async () => {
  const { loadConfig } = await load(import("../../src/core/config.ts"));
  const env = { HERDR_BOT_CONFIG_DIR: join(root, "config"), HERDR_BOT_STATE_DIR: join(root, "state") };
  const first = loadConfig(env);
  expect(first.botDir).toBe(join(env.HERDR_BOT_CONFIG_DIR, "bots", "main"));
  expect(first.memoryDir).toBe(join(env.HERDR_BOT_CONFIG_DIR, "memory"));
  expect(first.dbPath).toBe(join(env.HERDR_BOT_STATE_DIR, "botd.sqlite"));
  expect(first.socketPath).toBe(join(env.HERDR_BOT_STATE_DIR, "botd.sock"));
  for (const file of [join(first.botDir, "bot.toml"), join(first.botDir, "SOUL.md"),
    join(first.botDir, "MEMORY.md"), join(first.memoryDir, "USER.md")]) {
    expect(readFileSync(file, "utf8").length).toBeGreaterThan(0);
  }
  chmodSync(first.stateDir, 0o755);
  writeFileSync(join(first.botDir, "SOUL.md"), "my soul");
  writeFileSync(join(first.botDir, "bot.toml"), '[model]\nprovider = "codex"\n[spaces.private]\nmemory = "off"\n[dlp]\nsecrets = ["test-only"]\n');
  const configured = loadConfig(env);
  expect(configured.bot.model.provider).toBe("codex");
  expect(configured.bot.spaces.private?.memory).toBe("off");
  expect(configured.bot.dlp.secrets).toEqual(["test-only"]);
  expect(statSync(first.stateDir).mode & 0o777).toBe(0o700);
  expect(readFileSync(join(first.botDir, "SOUL.md"), "utf8")).toBe("my soul");
});

test("dispatches hc arguments verbatim and validates JSON command output", async () => {
  const { HcClient } = await load(import("../../src/core/hc-client.ts"));
  const terminal = { address: "remote/t7", cwd: "/repo", labels: { space_id: "green" }, status: "working" };
  const hc = new HcClient(async (path, args) => {
    expect(path.endsWith("/.local/bin/hc")).toBe(true);
    if (args[0] === "ls") {
      expect(args).toEqual(["ls", "--json"]);
      return { stdout: JSON.stringify({ terminals: [terminal] }), stderr: "", exitCode: 0 };
    }
    if (args[0] === "get") {
      expect(args).toEqual(["get", "remote/t7", "--json"]);
      return { stdout: JSON.stringify(terminal), stderr: "", exitCode: 0 };
    }
    return { stdout: JSON.stringify(args), stderr: "", exitCode: args[0] === "exec" ? 4 : 0 };
  });
  expect(await hc.ls()).toEqual([terminal]);
  expect(await hc.get("remote/t7")).toEqual(terminal);
  expect(JSON.parse((await hc.run(["--bg", "--", "printf", "a b"])).stdout)).toEqual(["run", "--bg", "--", "printf", "a b"]);
  expect(await hc.exec(["--", "false"])).toEqual({ stdout: '["exec","--","false"]', stderr: "", exitCode: 4 });
  await expect(hc.get("--help")).rejects.toThrow();
  const invalid = new HcClient(async () => ({ stdout: '{"terminals":[{}]}', stderr: "", exitCode: 0 }));
  await expect(invalid.ls()).rejects.toThrow();
  const failed = new HcClient(async () => ({ stdout: "", stderr: "missing", exitCode: 3 }));
  await expect(failed.get("t99")).rejects.toThrow(/3/);
});

test("the real process runner captures output and propagates spawn errors", async () => {
  const { HcClient } = await load(import("../../src/core/hc-client.ts"));
  const output = await new HcClient(undefined, "/usr/bin/printf").run([]);
  expect(output.stdout).toBe("run");
  expect(output.exitCode).toBe(0);
  await expect(new HcClient(undefined, join(root, "missing-hc")).exec(["ls"])).rejects.toThrow();
});
