import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { BrainEngine } from "../../src/chat/brain.ts";
import { HerdrLocalChannelAdapter, InboundHub } from "../../src/chat/channel.ts";
import { SqliteChatStore, type ModelProvider } from "../../src/chat/contracts.ts";
import { ChatServer } from "../../src/chat/server.ts";
import { createMarkdownStreamer, createSpinner, createStyler, formatTurnFooter } from "../../src/chat/tui-format.ts";
import { formatOsc7501, runBotTui, type TuiOptions } from "../../src/chat/tui.ts";
import { loadConfig, type BotConfig } from "../../src/core/config.ts";
import { episodeScopeRecord, openDatabase, saveEpisode } from "../../src/core/db.ts";
import { createOrcaItem } from "../../src/core/orca-board.ts";
import { canonicalRepoId } from "../../src/core/repo-id.ts";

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

  function repoEpisodeScope() {
    return JSON.stringify([episodeScopeRecord({ bot_id: "main", scope: "repo_shared",
      canonical_repo_id: canonicalRepoId(root), source: "transcript" })]);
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
      user_corrections_json: '["Enable WAL"]', git_commits_json: repoEpisodeScope(), md_path: "episodes/episode.md", deleted_at: null, created_at: now });
    db.close();

    const session = terminal(["", "/help", "/board", "/workers", "/recall SQLite", "/skills", "/stats",
      "/new Release notes", "/new release-notes", "Hello from the terminal", "/unknown", "/exit", "ignored"]);
    expect(await session.done).toEqual({ chatId: "main:release-notes", turnsExecuted: 1, commandsExecuted: 10, usedDaemon: false });
    const output = session.text();
    for (const value of ["Herdr Bot", "Thread default", "Needs you 1", "Workers 1", "记忆 1", "#1 Approve patch", "Needs you", "In progress", "Planned", "Closed",
      "Fix Safari tap", "bot/safari", "t9", "SQLite write lock", "Enable WAL", "sqlite-guard", "L3", "Evolution Stats", "Unknown command", "Hello from the terminal", "Bye."]) {
      expect(output).toContain(value);
    }
    expect(output).not.toContain("ignored");
    expect(output).toContain("Invalid thread name");
    const frames = [...output.matchAll(/\x1b\]7501;([^\x07]+)\x07/g)].map((match) => JSON.parse(match[1]!));
    expect(frames[0]).toEqual({ app: "herdr-bot", state: "idle" });
    expect(frames.some(({ app, state }) => app === "herdr-bot" && state === "working")).toBe(true);
    expect(frames.at(-1)).toEqual({ app: "herdr-bot", state: "idle" });
    const verify = openDatabase(config.dbPath);
    try {
      expect(verify.query("SELECT chat_id, status FROM chat_turns").all()).toEqual([{ chat_id: "main:release-notes", status: "succeeded" }]);
      expect(verify.query("SELECT chat_id FROM chats WHERE chat_id = 'main:Release notes'").get()).toBeNull();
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
        git_commits_json: repoEpisodeScope(), md_path: "episodes/legacy.md", deleted_at: null, created_at: Date.now() });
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

  it("waits for a daemon turn beyond the old default deadline", async () => {
    endpoint();
    writeFileSync(join(config.botDir, "bot.toml"), "[model]\ntimeout_ms = 1\n");
    let sent = false;
    let reads = 0;
    const now = Date.now;
    const fetchImpl = (async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === "/v1/health") return Response.json({ ok: true });
      if (pathname === "/v1/chat/send") {
        sent = true;
        return Response.json({ turn_id: "slow" }, { status: 202 });
      }
      if (!sent) return Response.json({ last_seq: 0, events: [] });
      if (++reads === 1) {
        // Advance past the former five-second grace period between polls.
        Date.now = () => now() + 5_100;
        return Response.json({ last_seq: 0, events: [] });
      }
      return Response.json({ events: [
        { seq: 1, turn_id: "slow", kind: "turn_done", payload: { status: "succeeded", reply_md: "late reply" } },
      ] });
    }) as typeof fetch;
    try {
      const session = terminal(["Wait", "/exit"], { fetchImpl });
      expect(await session.done).toMatchObject({ usedDaemon: true, turnsExecuted: 1, commandsExecuted: 1 });
      expect(session.text()).toContain("late reply");
      expect(session.text()).not.toContain("[timeout waiting for botd reply]");
    } finally { Date.now = now; }
  });

  it("returns to the prompt when the daemon becomes unreachable after submission", async () => {
    endpoint();
    let sent = false;
    let failedPolls = 0;
    const fetchImpl = (async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === "/v1/health" && !sent) return Response.json({ ok: true });
      if (pathname === "/v1/chat/send") {
        sent = true;
        return Response.json({ turn_id: "lost" }, { status: 202 });
      }
      if (!sent) return Response.json({ last_seq: 0, events: [] });
      if (pathname === "/v1/chat/events") failedPolls++;
      throw new Error("connection refused");
    }) as typeof fetch;
    const session = terminal(["Wait", "/exit"], { fetchImpl });
    expect(await session.done).toMatchObject({ usedDaemon: true, turnsExecuted: 1, commandsExecuted: 1 });
    expect(failedPolls).toBeGreaterThan(1);
    expect(session.text()).toContain("[lost connection to botd while waiting for reply]");
    expect(session.text()).toContain(formatOsc7501("idle"));
    expect(session.text()).toContain("Bye.");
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

  async function withLiveServer(modelProvider: ModelProvider, run: (ctx: {
    readonly hub: InboundHub;
    readonly adapter: HerdrLocalChannelAdapter;
    readonly store: SqliteChatStore;
    readonly brain: BrainEngine;
    readonly port: number;
    readonly token: string;
  }) => Promise<void>) {
    const db = openDatabase(config.dbPath);
    const store = new SqliteChatStore(db);
    const hub = new InboundHub();
    const adapter = new HerdrLocalChannelAdapter();
    hub.register(adapter);
    const brain = new BrainEngine({ store, hub, modelProvider });
    const server = new ChatServer({
      store, hub, localAdapter: adapter, brain, db,
      botDir: config.botDir, memoryDir: config.memoryDir,
      endpointPath: join(config.stateDir, "endpoint.json"),
    });
    const started = await server.start();
    try {
      await run({ hub, adapter, store, brain, port: started.port, token: started.token });
    } finally {
      await server.stop();
      db.close();
    }
  }

  async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await Bun.sleep(10);
    if (!predicate()) throw new Error("Timed out waiting for condition");
  }

  it("restores per-thread scope, turns and WebSocket cursors on navigation", async () => {
    const task = "main:review";
    const scopes: Array<string | null | undefined> = [];
    await withLiveServer({ id: "gateway", async *stream(request) {
      scopes.push(request.scopeRepo);
      yield { kind: "delta", text: "new reply" };
    } }, async ({ store, hub, adapter }) => {
      store.ensureChat({ chat_id: "default", scope_repo: "home-repo" });
      store.ensureChat({ chat_id: task, scope_repo: null });
      const { turn } = store.submitTurn({ chat_id: task, client_msg_id: "old", user_text: "prior task" });
      store.updateTurnStatus(turn.turn_id, "succeeded", { reply_md: "prior task reply" });
      const prior = store.appendEvent({ chat_id: task, kind: "system_notice", payload: { text: "old notice" } });
      const subscriptions: Array<{ chat_id: string; after_seq: number }> = [];
      let socket: WebSocket;
      class TrackingSocket extends WebSocket {
        constructor(url: string | URL) { super(url); socket = this; }
        override send(data: Parameters<WebSocket["send"]>[0]): void {
          const frame = typeof data === "string" ? JSON.parse(data) : null;
          if (frame?.type === "auth" || frame?.type === "subscribe") subscriptions.push({ chat_id: frame.chat_id, after_seq: frame.after_seq });
          super.send(data);
        }
      }
      const input = new PassThrough();
      let rendered = "";
      const output = new Writable({ write(data, _, done) { rendered += data.toString(); done(); } });
      const done = runBotTui({ env, cwd: root, input, output, terminal: true, provider: "gateway", webSocketImpl: TrackingSocket });
      try {
        await waitFor(() => rendered.includes("you> "));
        input.write("/threads\n/switch #2\nreview this\n/clear\n");
        await waitFor(() => rendered.includes("Context cleared: " + task));
        expect(rendered).toContain("#2 · " + task);
        expect(rendered).toContain("prior task reply");
        expect(scopes).toEqual([null]);
        expect(store.getChat(task)?.scope_repo).toBeNull();
        const clearedSeq = store.latestEventSeq(task);
        expect(subscriptions).toEqual([{ chat_id: "default", after_seq: 0 }, { chat_id: task, after_seq: prior.seq }, { chat_id: task, after_seq: clearedSeq }]);
        for (const event of [prior, { ...prior, chat_id: "default", seq: clearedSeq + 100 }]) {
          socket!.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ ...event, type: "event" }) }));
        }
        const event = store.appendEvent({ chat_id: task, kind: "system_notice", payload: { text: "post-clear notice" } });
        await hub.deliver({ channel: adapter.id, chat_id: task, event });
        await waitFor(() => rendered.includes("post-clear notice"));
        expect(rendered).not.toContain("old notice");
        expect(store.listTurns(task, 10)).toEqual([]);
        input.write("/home\ncontinue at home\n");
        await waitFor(() => scopes.length === 2);
        expect(subscriptions.at(-1)).toEqual({ chat_id: "default", after_seq: 0 });
        expect(scopes[1]).toBe("home-repo");
      } finally { input.end("/exit\n"); await done; }
    });
  }, 10_000);

  it("resumes the same daemon from the consumed cursor and deduplicates HTTP and WS events", async () => {
    const produceMissed = Promise.withResolvers<void>();
    const produceLive = Promise.withResolvers<void>();
    const resumeAuth = Promise.withResolvers<void>();
    const provider: ModelProvider = {
      id: "gateway",
      async *stream() {
        yield { kind: "delta", text: "first " };
        await produceMissed.promise;
        yield { kind: "delta", text: "replayed " };
        await produceLive.promise;
        yield { kind: "delta", text: "live" };
      },
    };
    await withLiveServer(provider, async ({ store }) => {
      const sockets: WebSocket[] = [];
      const authCursors: number[] = [];
      const polledCursors: number[] = [];
      const reconnectedDeltas: string[] = [];
      class TrackingSocket extends WebSocket {
        constructor(url: string | URL) {
          super(url);
          sockets.push(this);
          if (sockets.length === 2) this.addEventListener("message", ({ data }) => {
            const frame = JSON.parse(String(data));
            if (frame.type === "event" && frame.kind === "delta") reconnectedDeltas.push(frame.payload.text);
          });
        }

        override send(data: Parameters<WebSocket["send"]>[0]): void {
          const frame = typeof data === "string" ? JSON.parse(data) : null;
          if (frame?.type === "auth") {
            authCursors.push(frame.after_seq);
            if (this === sockets[1]) {
              void resumeAuth.promise.then(() => {
                if (this.readyState === WebSocket.OPEN) super.send(data);
              });
              return;
            }
          }
          super.send(data);
        }
      }
      const fetchImpl = (async (resource, init) => {
        const url = new URL(String(resource));
        if (url.pathname === "/v1/chat/events") polledCursors.push(Number(url.searchParams.get("after_seq")));
        return fetch(resource, init);
      }) as typeof fetch;
      let raw = "";
      const input = new PassThrough();
      const output = new Writable({ write(data, _, done) { raw += data.toString(); done(); } });
      const plain = () => stripVTControlCharacters(raw);
      const done = runBotTui({ env, cwd: root, input, output, terminal: true, provider: "gateway",
        fetchImpl, webSocketImpl: TrackingSocket, turnTimeoutMs: 4_000 });
      try {
        await waitFor(() => raw.includes("you> "));
        input.write("reconnect a running turn\n");
        await waitFor(() => plain().includes("assistant> first "));
        const first = store.listEventsAfter("default", 0).find((event) => event.kind === "delta")!;
        const readsBeforeDrop = polledCursors.length;
        sockets[0]!.close();
        await waitFor(() => authCursors.length === 2);
        expect(authCursors).toEqual([0, first.seq]);
        expect(polledCursors[readsBeforeDrop]).toBe(first.seq);

        produceMissed.resolve();
        await waitFor(() => plain().includes("assistant> first replayed "));
        resumeAuth.resolve();
        await waitFor(() => reconnectedDeltas.includes("replayed "));
        await Bun.sleep(60); // Let an in-flight HTTP poll settle before sending the live delta.
        const readsAfterReconnect = polledCursors.length;
        produceLive.resolve();
        await waitFor(() => plain().includes("assistant> first replayed live"));
        expect(reconnectedDeltas).toEqual(["replayed ", "live"]);
        expect(polledCursors).toHaveLength(readsAfterReconnect);
        expect(plain().match(/replayed /gu)).toHaveLength(1);
        expect(sockets).toHaveLength(2);
      } finally {
        produceMissed.resolve();
        resumeAuth.resolve();
        produceLive.resolve();
        input.end("/exit\n");
        await done;
      }
    });
  }, 10_000);

  it("launches the configured Rust binary with a live daemon and keeps the TS fallback", async () => {
    const binary = join(root, "fake rust tui");
    writeFileSync(binary, [
      "#!/bin/sh",
      "[ -t 0 ] && [ -t 1 ] && printf 'rust-tty=yes\\n'",
      'printf "rust-env=%s\\n" "$HERDR_BOT_TUI_FIXTURE" "$HERDR_BOT_STATE_DIR" "$HERDR_BOT_CONFIG_DIR"',
      'printf "rust-arg=%s\\n" "$@"',
      "exit 37", "",
    ].join("\n"), { mode: 0o700 });
    const cli = resolve(import.meta.dir, "../../bin/hc-bot.ts");
    const flags = { chat: "main:test-thread", repo: "test repo", cwd: root, provider: "gateway", model: "test/model",
      "state-dir": config.stateDir, "config-dir": config.configDir };
    const command = [process.execPath, "run", cli, "tui", ...Object.entries(flags).flatMap(([name, value]) => ["--" + name, value])];
    const childEnv = { ...env, HERDR_BOT_TUI_BIN: binary, HERDR_BOT_TUI_FIXTURE: "inherited value",
      HERDR_BOT_STATE_DIR: join(root, "ignored-state"), HERDR_BOT_CONFIG_DIR: join(root, "ignored-config") };

    async function runInPty(env: NodeJS.ProcessEnv) {
      let output = "", sentQuit = false;
      const decoder = new TextDecoder();
      const child = Bun.spawn(command, { cwd: root, env, signal: AbortSignal.timeout(4_000), terminal: {
        cols: 100, rows: 30,
        data(terminal, bytes) {
          output += decoder.decode(bytes, { stream: true });
          if (!sentQuit && output.includes("you> ")) {
            sentQuit = true;
            terminal.write("/exit\n");
          }
        },
      } });
      try { return { code: await child.exited, output }; }
      finally { child.terminal?.close(); }
    }

    await withLiveServer({ id: "gateway", async *stream() { yield { kind: "delta", text: "ok" }; } }, async () => {
      const rust = await runInPty(childEnv);
      expect(rust.code).toBe(37);
      const lines = rust.output.split(/\r?\n/u);
      expect(lines).toContain("rust-tty=yes");
      expect(lines.filter((line) => line.startsWith("rust-env="))).toEqual(
        ["inherited value", config.stateDir, config.configDir].map((value) => "rust-env=" + value),
      );
      expect(lines.filter((line) => line.startsWith("rust-arg="))).toEqual(
        Object.entries(flags).map(([name, value]) => "rust-arg=--" + name + "=" + value),
      );
      const legacy = await runInPty({ ...childEnv, HERDR_BOT_LEGACY_TUI: "1" });
      expect(legacy.code).toBe(0);
      expect(legacy.output).toContain("Thread main:test-thread");
      expect(legacy.output).toContain("Bye.");
      expect(legacy.output).not.toContain("rust-tty=");

      let pipedOutput = "";
      const piped = spawn(command[0]!, command.slice(1), { cwd: root, env: childEnv, signal: AbortSignal.timeout(4_000) });
      piped.stdout.setEncoding("utf8").on("data", (data: string) => { pipedOutput += data; });
      piped.stdin.end("/exit\n");
      expect((await once(piped, "close"))[0]).toBe(0);
      expect(pipedOutput).toContain("Thread main:test-thread");
      expect(pipedOutput).not.toContain("rust-tty=");
    });

    const offline = await runInPty(childEnv);
    expect(offline.code).toBe(0);
    expect(offline.output).toContain("· local ·");
    expect(offline.output).toContain("Bye.");
    expect(offline.output).not.toContain("rust-tty=");
  }, 20_000);

  it("hides thinking by default with a thinking spinner, toggles via /thinking on|off, and stays clean in non-TTY", async () => {
    const provider: ModelProvider = {
      id: "gateway",
      async *stream() {
        yield { kind: "meta", provider: "gateway", model: "demo-model" };
        await Bun.sleep(20);
        yield { kind: "thinking_delta", text: "checking files" };
        await Bun.sleep(30);
        yield { kind: "tool_event", payload: { id: "t1", tool: "read_file", summary: "README.md", state: "running" } };
        yield { kind: "tool_event", payload: { id: "t1", tool: "read_file", summary: "README.md", state: "done" } };
        await Bun.sleep(20);
        yield { kind: "delta", text: "## Title\nUse `bun test`\n```ts\nconst x = 1;\n```\n" };
      },
    };
    await withLiveServer(provider, async () => {
      // TTY mode: hidden thinking by default (with thinking spinner), /thinking on reveals it.
      let rawTty = "";
      const input = new PassThrough();
      const output = new Writable({ write(data, _, done) { rawTty += data.toString(); done(); } });
      const done = runBotTui({ env, cwd: root, repoSlug: "repo", input, output, terminal: true, provider: "gateway" });
      await waitFor(() => rawTty.includes("you> "));
      input.write("hello\n");
      await waitFor(() => stripVTControlCharacters(rawTty).includes("[gateway · demo-model"));
      const firstPlain = stripVTControlCharacters(rawTty);
      expect(firstPlain).not.toContain("thinking>");
      expect(firstPlain).not.toContain("checking files");
      expect(firstPlain).toContain("正在思考");

      input.write("/thinking on\n");
      await waitFor(() => stripVTControlCharacters(rawTty).includes("Thinking: on"));
      const beforeSecond = rawTty.length;
      input.write("second\n");
      await waitFor(() => stripVTControlCharacters(rawTty.slice(beforeSecond)).includes("const x = 1;"));
      const secondPlain = stripVTControlCharacters(rawTty.slice(beforeSecond));
      expect(secondPlain).toContain("thinking>");
      expect(secondPlain).toContain("checking files");

      input.write("/thinking off\n");
      await waitFor(() => stripVTControlCharacters(rawTty).includes("Thinking: off"));
      input.write("/exit\n");
      const res = await done;
      expect(res.usedDaemon).toBe(true);
      expect(res.turnsExecuted).toBe(2);
      expect(rawTty).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
      expect(rawTty).toContain("\x1b[1;33myou> \x1b[0;93m");
      expect(rawTty).toContain("\x1b[1;36massistant> \x1b[0m");
      expect(rawTty).toContain("\r\x1b[2K");
      expect(rawTty).toContain("\x1b[1;36m## Title\x1b[0m");
      const plain = stripVTControlCharacters(rawTty);
      expect(plain).toContain("▸ read_file README.md");
      expect(plain).toContain("✓ read_file · README.md");
      expect(plain).toContain("[gateway · demo-model");

      // Non-TTY mode: no carriage return spinner garbage, no SGR escape sequences, thinking hidden by default.
      const nonTty = terminal(["plain run", "/exit"], { provider: "gateway" });
      await nonTty.done;
      const withoutOsc = nonTty.text().replace(/\x1b\]7501;[^\x07]*\x07/gu, "");
      expect(withoutOsc).not.toContain("\r");
      expect(withoutOsc).not.toContain("\x1b[");
      expect(withoutOsc).not.toContain("checking files");
      expect(withoutOsc).toContain("## Title");
      expect(withoutOsc).toContain("▸ read_file README.md");
    });
  });

  it("preserves partial reply before interleaved thinking, tracks concurrent tools, truncates narrow spinners, and formats thinking footer", async () => {
    const provider: ModelProvider = {
      id: "gateway",
      async *stream() {
        yield { kind: "meta", provider: "gateway", model: "kimi-k3.1-pro" };
        yield { kind: "delta", text: "先看下文件" };
        await Bun.sleep(20);
        yield { kind: "thinking_delta", text: "隐藏的第二段思考" };
        await Bun.sleep(30);
        yield { kind: "tool_event", payload: { id: "t1", tool: "read_file", summary: "a.ts", state: "running" } };
        yield { kind: "tool_event", payload: { id: "t2", tool: "grep_files", summary: "b.ts", state: "running" } };
        await Bun.sleep(20);
        yield { kind: "tool_event", payload: { id: "t1", tool: "read_file", summary: "a.ts", state: "done" } };
        await Bun.sleep(20);
        yield { kind: "tool_event", payload: { id: "t2", tool: "grep_files", summary: "b.ts", state: "done" } };
        await Bun.sleep(30);
        yield { kind: "delta", text: "最终结论" };
      },
    };
    await withLiveServer(provider, async () => {
      let raw = "";
      const input = new PassThrough();
      const output = new Writable({ write(data, _, done) { raw += data.toString(); done(); } });
      const done = runBotTui({ env, cwd: root, repoSlug: "repo", input, output, terminal: true, provider: "gateway" });
      await waitFor(() => raw.includes("you> "));
      input.write("check\n");
      await waitFor(() => stripVTControlCharacters(raw).includes("最终结论"));
      input.write("/exit\n");
      await done;

      // Partial reply must be ended with a newline before the spinner clears the next line.
      expect(raw).toContain("先看下文件\n");
      const plain = stripVTControlCharacters(raw);
      expect(plain).not.toContain("隐藏的第二段思考");
      expect(plain).toContain("grep_files (+1)");
      const afterSecondToolDone = plain.slice(plain.indexOf("✓ grep_files"));
      expect(afterSecondToolDone).toContain("正在思考");
      expect(afterSecondToolDone).toContain("最终结论");
    });

    // Narrow TTY spinner truncation & footer thinking_ms formatting.
    let narrowOut = "";
    const narrowStream = Object.assign(
      new Writable({ write(data, _, done) { narrowOut += data.toString(); done(); } }),
      { columns: 24 },
    );
    const sp = createSpinner(narrowStream, { enabled: true, color: false, intervalMs: 500 });
    sp.start("正在思考 · gateway/very-long-model-name-for-narrow-pane…");
    sp.stop();
    const firstFrame = narrowOut.split("\r\x1b[2K").find((part) => part.length > 0) ?? "";
    expect(firstFrame).toContain("…");
    expect(firstFrame.length).toBeLessThanOrEqual(24);

    const styler = createStyler(false);
    expect(formatTurnFooter({ provider: "gateway", model: "kimi-k3.1-pro", thinking_ms: 1500, duration_ms: 3200 }, styler))
      .toBe("[gateway · kimi-k3.1-pro · 思考 1.5s · 3.2s]");
    expect(formatTurnFooter({ provider: "gateway", model: "kimi-k3.1-pro", thinking_ms: 200, duration_ms: 800 }, styler))
      .toBe("[gateway · kimi-k3.1-pro · 0.8s]");
  });

  it("follows daemon selections across turns and persists offline /model to the owning bot", async () => {
    const seenModels: string[] = [];
    const provider: ModelProvider = {
      id: "deterministic",
      async *stream(req) {
        seenModels.push(req.model ?? "");
        yield { kind: "delta", text: "used:" + (req.model ?? "") };
      },
    };
    await withLiveServer(provider, async ({ brain }) => {
      brain.providers.select({ provider: "deterministic", model: "saved-v1" });
      let raw = "";
      const input = new PassThrough();
      const output = new Writable({ write(data, _, done) { raw += data.toString(); done(); } });
      const done = runBotTui({ env, cwd: root, repoSlug: "repo", input, output, terminal: true });
      await waitFor(() => raw.includes("you> "));
      expect(stripVTControlCharacters(raw)).toContain("deterministic · saved-v1");
      input.write("first\n");
      await waitFor(() => stripVTControlCharacters(raw).includes("used:saved-v1"));

      // Switch daemon active model externally without restarting the live TUI.
      brain.providers.select({ provider: "deterministic", model: "saved-v2" });
      input.write("second\n");
      await waitFor(() => stripVTControlCharacters(raw).includes("used:saved-v2"));
      input.write("/exit\n");
      await done;
      expect(seenModels).toEqual(["saved-v1", "saved-v2"]);
    });

    const mainPath = join(config.botDir, "bot.toml");
    const mainToml = readFileSync(mainPath, "utf8");
    const qaDir = join(config.configDir, "bots", "qa");
    mkdirSync(qaDir, { recursive: true });
    writeFileSync(join(qaDir, "SOUL.md"), "# QA Bot\n");
    const offline = terminal(["/model agy gemini-4-neon-high", "/exit"], { chatId: "qa:home" });
    expect((await offline.done).usedDaemon).toBe(false);
    expect(readFileSync(mainPath, "utf8")).toBe(mainToml);
    const { provider: savedProvider, model, effort } = loadConfig(env, "qa").bot.model;
    expect({ provider: savedProvider, model, effort }).toEqual({ provider: "agy", model: "gemini-4-neon-high", effort: "" });

    // Online /model sends source_chat_id to /v1/models/select to avoid echoing back to the sender.
    endpoint();
    const selectBodies: unknown[] = [];
    const fetchImpl = (async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/health") return Response.json({ ok: true, pid: process.pid, generation: 1 });
      if (url.pathname === "/v1/models/select") {
        selectBodies.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true, active: { provider: "gateway", model: "kimi-k3.1-pro", effort: "high" } });
      }
      return Response.json({ ok: false }, { status: 404 });
    }) as typeof fetch;
    const online = terminal(["/model gateway kimi-k3.1-pro", "/exit"], { chatId: "chat-abc", fetchImpl });
    expect((await online.done).usedDaemon).toBe(true);
    expect(selectBodies).toEqual([{ patch: { provider: "gateway", model: "kimi-k3.1-pro" }, source_chat_id: "chat-abc" }]);
    expect(online.text()).toContain("gateway · kimi-k3.1-pro · high");
    expect(readFileSync(mainPath, "utf8")).toBe(mainToml);
  });

  it("delivers idle system_notice (syncing provider/model) and worker_card over WS, and handles /model and /dispatch", async () => {
    const seenProviders: Array<{ provider?: string; model?: string }> = [];
    const provider: ModelProvider = {
      id: "deterministic",
      async *stream(req) {
        seenProviders.push({ provider: "deterministic", model: req.model });
        yield { kind: "delta", text: "ok:" + (req.model ?? "") };
      },
    };
    const nonGitRoot = mkdtempSync(join(tmpdir(), "herdr-tui-nongit-"));
    const projectDir = join(nonGitRoot, "my_repo");
    mkdirSync(projectDir);
    writeFileSync(join(config.botDir, "projects.md"), `# Open Herdr projects\n\n- my\\_repo — \`${projectDir}\`\n`);
    try {
    await withLiveServer(provider, async ({ hub, adapter, store }) => {
      let raw = "";
      const input = new PassThrough();
      const output = new Writable({ write(data, _, done) { raw += data.toString(); done(); } });
      const isolatedEnv = { ...env, HC_SOCKET: join(root, "missing.sock"), HC_TERMINAL_SOCKET: join(root, "missing-term.sock") };
      const done = runBotTui({ env: isolatedEnv, cwd: root, repoSlug: "repo", input, output, terminal: true });
      await waitFor(() => raw.includes("you> "));
      await Bun.sleep(40);
      const notice = store.appendEvent({
        chat_id: "default",
        kind: "system_notice",
        payload: { text: "已切换引擎为 deterministic · m2", provider: "deterministic", model: "m2" },
      });
      await hub.deliver({ channel: adapter.id, chat_id: "default", event: notice });
      const card = store.appendEvent({
        chat_id: "default",
        kind: "worker_card",
        payload: { title: "Fix bug", status: "done", repo: "my_repo", terminal_id: "t99", summary: "All green" },
      });
      await hub.deliver({ channel: adapter.id, chat_id: "default", event: card });
      await waitFor(() => stripVTControlCharacters(raw).includes("All green"));
      input.write("ping\n");
      await waitFor(() => stripVTControlCharacters(raw).includes("ok:m2"));
      input.write("/model\n");
      await waitFor(() => stripVTControlCharacters(raw).includes("Gateway API"));
      input.write("/model codex gpt-5.4\n");
      await waitFor(() => stripVTControlCharacters(raw).includes("已切换引擎为 codex · gpt-5.4"));
      input.write("/dispatch\n");
      await waitFor(() => stripVTControlCharacters(raw).includes("Usage: /dispatch"));
      input.write("/dispatch missing-repo do work\n");
      await waitFor(() => stripVTControlCharacters(raw).includes("Project or directory not found: missing-repo"));
      input.write("/dispatch my_repo inspect\n");
      await waitFor(() => stripVTControlCharacters(raw).includes("Error: Worker git"));
      input.write("/exit\n");
      await done;
      expect(seenProviders).toEqual([{ provider: "deterministic", model: "m2" }]);
      const plain = stripVTControlCharacters(raw);
      expect(plain).toContain("[notice] 已切换引擎为 deterministic · m2");
      expect(plain).toContain("[worker] Fix bug · done · my_repo · t99 — All green");
    });
    } finally {
      rmSync(nonGitRoot, { recursive: true, force: true });
    }
  });

  it("cancels an active turn on TTY Ctrl+C without exiting the TUI", async () => {
    const started = Promise.withResolvers<void>();
    const provider: ModelProvider = {
      id: "gateway",
      async *stream(_req, signal) {
        yield { kind: "delta", text: "partial" };
        started.resolve();
        await new Promise<void>((resolveWait) => {
          if (signal?.aborted) { resolveWait(); return; }
          signal?.addEventListener("abort", () => resolveWait(), { once: true });
        });
      },
    };
    await withLiveServer(provider, async () => {
      let raw = "";
      const input = new PassThrough();
      const output = new Writable({ write(data, _, done) { raw += data.toString(); done(); } });
      const done = runBotTui({ env, cwd: root, repoSlug: "repo", input, output, terminal: true, provider: "gateway" });
      await waitFor(() => raw.includes("you> "));
      input.write("long task\n");
      await started.promise;
      await waitFor(() => stripVTControlCharacters(raw).includes("partial"));
      input.write("\x03");
      await waitFor(() => stripVTControlCharacters(raw).includes("[interrupted]"));
      input.write("/help\n");
      await waitFor(() => stripVTControlCharacters(raw).includes("/dispatch"));
      input.write("/exit\n");
      const res = await done;
      expect(res.turnsExecuted).toBe(1);
      expect(res.commandsExecuted).toBe(2);
    });
  });

  it("coalesces styled Markdown runs and strips injected terminal escapes", () => {
    let out = "";
    const sink = new Writable({ write(data, _, done) { out += data.toString(); done(); } });
    const md = createMarkdownStreamer(sink, { color: true });
    md.write("## Hello \x1b]52;c;evil\x07World\x1b[31m\n");
    md.flush();
    expect(out).toBe("\x1b[1;36m## Hello World\x1b[0m\n");
  });
});
