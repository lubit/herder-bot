import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { formatOsc7501, runBotTui, type TuiOptions } from "../../src/chat/tui.ts";
import { loadConfig, type BotConfig } from "../../src/core/config.ts";
import { openDatabase, saveEpisode } from "../../src/core/db.ts";
import { createOrcaItem } from "../../src/core/orca-board.ts";

const scratch = resolve(import.meta.dir, "../../.tmp-tests");

describe("Stage 6 native Bot REPL", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;
  let config: BotConfig;

  beforeEach(() => {
    mkdirSync(scratch, { recursive: true });
    root = mkdtempSync(join(scratch, "bot-tui-"));
    env = { HOME: root, HERDR_BOT_CONFIG_DIR: join(root, "config"), HERDR_BOT_STATE_DIR: join(root, "state"), HERDR_BOT_MODEL: "deterministic" };
    config = loadConfig(env);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    try { rmdirSync(scratch); } catch (error) {
      if (!["ENOENT", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  });

  function terminal(lines: readonly string[], options: TuiOptions = {}) {
    let captured = "";
    const output = new Writable({ write(data, _, done) { captured += data.toString(); done(); } });
    const input = Readable.from([lines.join("\n") + "\n"]);
    return {
      done: runBotTui({ env, cwd: root, repoSlug: "repo", input, output, terminal: false, pollIntervalMs: 1, ...options }),
      text: () => captured,
    };
  }

  function endpoint() {
    const token = "isolated-test-token";
    writeFileSync(join(config.stateDir, "endpoint.json"), JSON.stringify({ port: 42321, token, pid: process.pid, generation: 1 }));
    return token;
  }

  function seedActionItems() {
    const db = openDatabase(config.dbPath);
    try {
      createOrcaItem(db, { itemId: "approval", title: "Approve patch", kind: "approval", status: "needs_you",
        payload: { choices: ["yes", "ship it"] } });
      createOrcaItem(db, { itemId: "planned", title: "Plan cleanup" });
    } finally { db.close(); }
  }

  function itemStates() {
    const db = openDatabase(config.dbPath);
    try { return db.query("SELECT item_id, status, version FROM bot_items ORDER BY rowid").all(); }
    finally { db.close(); }
  }

  it("prints the status header, lanes, workers and recall, then persists a named thread", async () => {
    const db = openDatabase(config.dbPath);
    const now = Date.now();
    for (const [id, status, title] of [["ask", "needs_you", "Approve patch"], ["next", "waiting", "Plan cleanup"], ["end", "done", "Run finished"]]) {
      db.run("INSERT INTO bot_items(item_id,kind,status,title,payload_json,created_at,updated_at) VALUES (?, 'task', ?, ?, '{}', ?, ?)", id, status, title, now, now);
    }
    db.run("INSERT INTO bot_work(work_id,source,external_id,generation,run_id,attempt_id,host_id,terminal_id,created_at) VALUES ('work-1', 'codex', 'Fix Safari tap', 1, 'safari', 'a', 'host', 't9', ?)", now);
    db.run("INSERT INTO skills_registry VALUES ('sqlite-guard', 1, 'skill', 'repo', 'active', 'test', 'manifest', '[]', 2)");
    db.run("INSERT INTO autonomy_grants(skill_slug,repo_scope,level,active_version,updated_at) VALUES ('sqlite-guard','repo',3,1,1)");
    saveEpisode(db, { episode_id: "episode", host_id: "host", space_id: "space", repo_slug: "repo", harness: "claude-code",
      title: "SQLite write lock", goal: "", verified_level: "pitfall", summary_md: "Use WAL", pitfalls_md: "Avoid locks",
      user_corrections_json: '["Enable WAL"]', git_commits_json: null, md_path: "episodes/episode.md", deleted_at: null, created_at: now });
    db.close();

    const session = terminal(["", "/help", "/board", "/workers", "/recall SQLite", "/skills", "/stats", "/new Release notes", "Hello from the terminal", "/unknown", "/exit", "ignored"]);
    expect(await session.done).toEqual({ chatId: "main:Release notes", turnsExecuted: 1, commandsExecuted: 9, usedDaemon: false });
    const output = session.text();
    for (const value of ["Herdr Bot", "Thread default", "Needs you 1", "Workers 1", "记忆 1", "#1 Approve patch", "Needs you", "In progress", "Planned", "Closed",
      "Fix Safari tap", "bot/safari", "t9", "SQLite write lock", "Enable WAL", "sqlite-guard", "L3", "Evolution Stats", "Unknown command", "Hello from the terminal", "Bye."]) {
      expect(output).toContain(value);
    }
    expect(output).not.toContain("ignored");
    const frames = [...output.matchAll(/\x1b\]7501;([^\x07]+)\x07/g)].map((match) => JSON.parse(match[1]!));
    expect(frames[0]).toEqual({ app: "herdr-bot", state: "idle" });
    expect(frames.some(({ app, state }) => app === "herdr-bot" && state === "working")).toBe(true);
    expect(frames.at(-1)).toEqual({ app: "herdr-bot", state: "idle" });
    const verify = openDatabase(config.dbPath);
    try {
      expect(verify.query("SELECT chat_id, status FROM chat_turns").all()).toEqual([{ chat_id: "main:Release notes", status: "succeeded" }]);
    } finally { verify.close(); }
  });

  it("redacts all recalled fields with current DLP secrets before shortening previews", async () => {
    const secrets = ["private-title", "private-pitfall-at-preview-boundary", "private-correction", "private-summary"];
    const pitfallPrefix = "Avoid using the old values. ".repeat(3);
    const db = openDatabase(config.dbPath);
    try {
      saveEpisode(db, { episode_id: "legacy", host_id: "host", space_id: "space", repo_slug: "repo", harness: "claude-code",
        title: "SQLite " + secrets[0], goal: "", verified_level: "pitfall", summary_md: "Summary " + secrets[3] + ", password=legacy-password",
        pitfalls_md: pitfallPrefix + secrets[1], user_corrections_json: JSON.stringify(["Correction " + secrets[2]]),
        git_commits_json: null, md_path: "episodes/legacy.md", deleted_at: null, created_at: Date.now() });
    } finally { db.close(); }
    writeFileSync(join(config.botDir, "bot.toml"), "[dlp]\nsecrets = " + JSON.stringify(secrets) + "\n");

    const session = terminal(["/recall SQLite"]);
    await session.done;
    const output = session.text();
    expect(output).toContain("[pitfall] SQLite [REDACTED]: " + pitfallPrefix + "[REDACTED]");
    expect(output).toContain("Correction [REDACTED]");
    expect(output).toContain("SQLite [REDACTED] (pitfall) — Summary [REDACTED], password=[REDACTED]");
    for (const secret of [...secrets, "private-pitfall", "legacy-password"]) expect(output).not.toContain(secret);
  });

  it("starts and approves items by short ID when botd is offline", async () => {
    seedActionItems();
    endpoint();
    const fetchImpl = (async () => new Response(null, { status: 503 })) as typeof fetch;
    const session = terminal(["/help", "/act start #2", "/act approve #1"], { fetchImpl });
    expect((await session.done).usedDaemon).toBe(false);
    expect(session.text()).toContain("/act <approve|start|defer|close|cancel> <#shortId|itemId> [choice]");
    expect(session.text()).toContain("Updated planned -> working");
    expect(session.text()).toContain("Updated approval -> done");
    expect(itemStates()).toEqual([
      { item_id: "approval", status: "done", version: 2 },
      { item_id: "planned", status: "working", version: 2 },
    ]);
  });

  it("accepts an item ID and a multi-word choice in offline mode", async () => {
    seedActionItems();
    const session = terminal(["/act approve approval ship it"]);
    await session.done;
    expect(session.text()).toContain("Updated approval -> done");
    const db = openDatabase(config.dbPath);
    try {
      expect(db.query("SELECT json_extract(payload_json, '$.choice') AS choice FROM bot_items WHERE item_id = ?").get("approval"))
        .toEqual({ choice: "ship it" });
    } finally { db.close(); }
  });

  it("reports unknown short IDs and shows usage for unsupported actions", async () => {
    seedActionItems();
    const session = terminal(["/act start #99", "/act reopen #1"]);
    await session.done;
    expect(session.text()).toContain("Error: Item not found: #99");
    expect(session.text()).toContain("Error: Usage: /act");
  });

  it("posts the resolved item and choice to botd with Bearer authorization", async () => {
    seedActionItems();
    const token = endpoint();
    const requests: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (input, init) => {
      const url = String(input);
      if (new URL(url).pathname === "/v1/health") return Response.json({ ok: true, pid: process.pid, generation: 1, channel: "herdr_local" });
      requests.push({ url, init });
      return Response.json({ ok: true, item_id: "approval", action: "approve", status: "done", version: 2, updated: true });
    }) as typeof fetch;
    const session = terminal(["/act approve #1 yes"], { fetchImpl });
    const result = await session.done;
    expect(requests).toHaveLength(1);
    const { url, init } = requests[0]!;
    expect(url).toBe("http://127.0.0.1:42321/v1/orca/items/action");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer " + token);
    expect(new Headers(init?.headers).get("Content-Type")).toBe("application/json");
    expect(JSON.parse(String(init?.body))).toEqual({ item_id: "approval", action: "approve", choice: "yes" });
    expect(result.usedDaemon).toBe(true);
    expect(session.text()).toContain("Updated approval -> done");
    expect(itemStates()[0]).toEqual({ item_id: "approval", status: "needs_you", version: 1 });
  });

  it("preserves the local item when botd rejects its action", async () => {
    seedActionItems();
    endpoint();
    const fetchImpl = (async (input) => new URL(String(input)).pathname === "/v1/health"
      ? Response.json({ ok: true }) : Response.json({ ok: false, error: "version_conflict" }, { status: 409 })) as typeof fetch;
    const session = terminal(["/act approve #1 yes"], { fetchImpl });
    await session.done;
    expect(session.text()).toMatch(/Error: .*HTTP 409/);
    expect(itemStates()[0]).toEqual({ item_id: "approval", status: "needs_you", version: 1 });
  });

  it("selects the Bot from its Home Chat and creates an empty named thread in its namespace", async () => {
    const bot = join(config.configDir, "bots", "qa");
    mkdirSync(bot);
    writeFileSync(join(bot, "SOUL.md"), "# QA Bot\n\nTesting assistance.");
    const session = terminal(["/workers", "/recall", "/skills", "/new Smoke", "/quit"], { chatId: "qa:home" });
    expect(await session.done).toEqual({ chatId: "qa:Smoke", turnsExecuted: 0, commandsExecuted: 5, usedDaemon: false });
    for (const value of ["QA Bot", "Thread qa:home", "Workers 0", "No workers", "No pitfalls", "No candidate or active skills"]) {
      expect(session.text()).toContain(value);
    }
    const verify = openDatabase(config.dbPath);
    try {
      expect(verify.query("SELECT chat_id FROM chats").all()).toEqual([{ chat_id: "qa:Smoke" }]);
    } finally { verify.close(); }
  });

  it("streams only the matching botd turn, resuming after a transient polling error", async () => {
    const token = endpoint();
    let posts = 0;
    let reads = 0;
    let displayed: () => string = () => "";
    const fetchImpl = (async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/health") return Response.json({ ok: true });
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer " + token);
      if (url.pathname === "/v1/chat/send") {
        posts += 1;
        const { chat_id, text, scope_repo } = JSON.parse(String(init?.body));
        expect({ chat_id, text, scope_repo }).toEqual({ chat_id: "default", text: "Stream", scope_repo: "repo" });
        return Response.json({ turn_id: "mine" }, { status: 202 });
      }
      if (!posts) return Response.json({ last_seq: 4, events: [] });
      reads += 1;
      if (reads === 1) return new Response("temporarily unavailable", { status: 503 });
      if (reads === 2) return Response.json({ events: [
        { seq: 5, turn_id: "other", kind: "delta", payload: { text: "wrong-turn" } },
        { seq: 6, turn_id: "mine", kind: "delta", payload: { text: "first " } },
      ] });
      expect(url.searchParams.get("after_seq")).toBe("6");
      expect(displayed()).toContain("first ");
      return Response.json({ events: [
        { seq: 7, turn_id: "mine", kind: "delta", payload: { text: "second" } },
        { seq: 8, turn_id: "mine", kind: "turn_done", payload: { status: "succeeded", reply_md: "first second" } },
      ] });
    }) as typeof fetch;
    const session = terminal(["Stream", "/exit"], { fetchImpl, turnTimeoutMs: 500 });
    displayed = session.text;
    expect(await session.done).toEqual({ chatId: "default", usedDaemon: true, turnsExecuted: 1, commandsExecuted: 1 });
    expect(posts).toBe(1);
    expect(session.text()).toContain("first second");
    expect(session.text().match(/first second/g)).toHaveLength(1);
    expect(session.text()).not.toContain("wrong-turn");
  });

  it("falls back offline before submission, and avoids replay after an ambiguous POST", async () => {
    endpoint();
    const offline = terminal(["Local fallback"], { fetchImpl: (async () => { throw new Error("down"); }) as typeof fetch });
    expect(await offline.done).toEqual({ chatId: "default", usedDaemon: false, turnsExecuted: 1, commandsExecuted: 0 });
    expect(offline.text()).toContain("Local fallback");
    const uncertain = terminal(["Unsafe replay", "/exit"], { fetchImpl: (async (input) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname === "/v1/health") return Response.json({ ok: true });
      if (pathname === "/v1/chat/events") return Response.json({ events: [], last_seq: 0 });
      throw new Error("connection lost after POST");
    }) as typeof fetch });
    await uncertain.done;
    expect(uncertain.text()).toMatch(/Error: .*botd.*submission/i);
    expect(uncertain.text()).toContain(formatOsc7501("idle"));
    const verify = openDatabase(config.dbPath);
    try {
      expect(verify.query("SELECT user_text FROM chat_turns").all()).toEqual([{ user_text: "Local fallback" }]);
    } finally { verify.close(); }
  });
});
