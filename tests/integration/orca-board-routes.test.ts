import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../../src/core/config.ts";
import { openDatabase, saveEpisode } from "../../src/core/db.ts";
import { HcClient, type HcTerminal } from "../../src/core/hc-client.ts";
import { resolveEffectiveEffort } from "../../src/core/model-effort.ts";
import { buildOrcaBoardSnapshot } from "../../src/core/orca-board.ts";
import { BrainEngine, DeterministicStreamModelProvider, FileSystemPromptFilesProvider, FtsMemoryRecallProvider } from "../../src/chat/brain.ts";
import { HerdrLocalChannelAdapter, InboundHub } from "../../src/chat/channel.ts";
import { SqliteChatStore } from "../../src/chat/contracts.ts";
import type { ModelCatalog } from "../../src/chat/model-providers.ts";
import { ChatServer } from "../../src/chat/server.ts";
import { ThreadManager } from "../../src/worker/thread-manager.ts";

describe("Stage 6 Track E: Orca Board API (/v1/orca/board & /v1/orca/items/action)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function startSeededServer() {
    const root = mkdtempSync(join(tmpdir(), "herdr-bot-orca-board-"));
    const configDir = join(root, "config");
    const stateDir = join(root, "state");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HERDR_BOT_CONFIG_DIR: configDir,
      HERDR_BOT_STATE_DIR: stateDir,
      HERDR_BOT_MODEL: "deterministic",
    };
    const config = loadConfig(env);
    mkdirSync(config.botDir, { recursive: true });
    mkdirSync(config.memoryDir, { recursive: true });
    writeFileSync(join(config.botDir, "SOUL.md"), "# SOUL\nLocal-first Orca style bot.\n", "utf8");
    writeFileSync(join(config.botDir, "MEMORY.md"), "# MEMORY\nKeep WAL enabled.\n", "utf8");
    writeFileSync(join(config.memoryDir, "USER.md"), "# USER\nPrefers concise diffs.\n", "utf8");

    const db = openDatabase(config.dbPath, { recoverRunning: false });
    const now = Date.now();

    // Seed chats + turns + workers
    db.run(
      `INSERT INTO chats(chat_id, channel, scope_repo, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
      "default", "herdr_local", "herdr-bot", now - 60_000, now - 10_000,
    );
    db.run(
      `INSERT INTO chats(chat_id, channel, scope_repo, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
      "thread-wal", "herdr_local", "herdr-bot", now - 120_000, now - 20_000,
    );
    db.run(
      `INSERT INTO chat_turns(turn_id, chat_id, client_msg_id, user_text, status, reply_md, started_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      "turn-1", "thread-wal", "msg-1", "Investigate SQLite WAL lock", "succeeded", "WAL fixed.", now - 25_000, now - 20_000,
    );
    db.run(
      `INSERT INTO bot_work(work_id, source, external_id, generation, run_id, attempt_id, host_id, terminal_id, human_kept, current, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      "work-1", "chat", "default", 1, "run-1", "att-1", "local", "t99", 0, 1, now - 5_000,
    );

    // Seed episodes
    saveEpisode(db, {
      episode_id: "ep-1", host_id: "local", space_id: "sp-1", repo_slug: "herdr-bot",
      harness: "claude-code", title: "SQLite WAL deadlock fix", goal: "Fix busy timeout",
      verified_level: "verified", summary_md: "Enabled busy_timeout=5000", pitfalls_md: null,
      user_corrections_json: null, git_commits_json: null, md_path: join(config.memoryDir, "ep-1.md"),
      deleted_at: null, created_at: now - 30_000,
    });
    saveEpisode(db, {
      episode_id: "ep-2", host_id: "local", space_id: "sp-1", repo_slug: "herdr-bot",
      harness: "codex", title: "Avoid raw HTML in markdown", goal: "Prevent XSS",
      verified_level: "pitfall", summary_md: "Always pass raw_html(false)", pitfalls_md: "raw_html(true) breaks layout",
      user_corrections_json: null, git_commits_json: null, md_path: join(config.memoryDir, "ep-2.md"),
      deleted_at: null, created_at: now - 15_000,
    });

    // Seed candidate & active skill
    const manifestPath = join(config.memoryDir, "skills", "_candidates", "wal-guard", "v1", "manifest.json");
    mkdirSync(join(config.memoryDir, "skills", "_candidates", "wal-guard", "v1"), { recursive: true });
    writeFileSync(manifestPath, JSON.stringify({ skill_slug: "wal-guard", version: 1 }), "utf8");
    db.run(
      `INSERT INTO skills_registry(skill_slug, version, artifact_kind, repo_scope, status, oracle_cmd, manifest_path, source_episodes_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      "wal-guard", 1, "skill", "herdr-bot", "shadow", "bun test", manifestPath, JSON.stringify(["ep-1"]), now - 40_000,
    );
    db.run(
      `INSERT INTO skills_registry(skill_slug, version, artifact_kind, repo_scope, status, oracle_cmd, manifest_path, source_episodes_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      "lint-check", 2, "script", "*", "active", "bun run typecheck", manifestPath, JSON.stringify(["ep-2"]), now - 50_000,
    );
    db.run(
      `INSERT INTO autonomy_grants(skill_slug, repo_scope, level, active_version, total_runs, consecutive_clean_passes, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      "lint-check", "*", 3, 2, 6, 4, now - 10_000,
    );

    // Seed 4-state bot_items (including 7 closed items to test remaining_closed)
    const items: Array<[string, string, string, string, Record<string, unknown>]> = [
      ["item-ny-1", "skill_proposal", "needs_you", "Adopt wal-guard v1", { skill_slug: "wal-guard", version: 1, repo_scope: "herdr-bot" }],
      ["item-ny-2", "approval", "needs_you", "Approve PR merge", { terminal_id: "t99" }],
      ["item-wip-1", "task", "working", "Refactor sidebar tree", { terminal_id: "t99", repo: "herdr-bot" }],
      ["item-plan-1", "task", "waiting", "Add dark mode contrast check", {}],
      ["item-c-1", "task", "done", "Closed 1", {}],
      ["item-c-2", "task", "done", "Closed 2", {}],
      ["item-c-3", "task", "done", "Closed 3", {}],
      ["item-c-4", "task", "done", "Closed 4", {}],
      ["item-c-5", "task", "done", "Closed 5", {}],
      ["item-c-6", "task", "canceled", "Closed 6", {}],
      ["item-c-7", "task", "done", "Closed 7", {}],
    ];
    for (let i = 0; i < items.length; i += 1) {
      const [itemId, kind, status, title, payload] = items[i]!;
      db.run(
        `INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        itemId, "default", kind, status, title, JSON.stringify(payload), now - (items.length - i) * 1000, now - (items.length - i) * 1000,
      );
    }

    const store = new SqliteChatStore(db, { secrets: config.bot.dlp.secrets });
    const hub = new InboundHub();
    const adapter = new HerdrLocalChannelAdapter();
    hub.register(adapter);
    const brain = new BrainEngine({
      store, hub, modelProvider: new DeterministicStreamModelProvider(),
      promptFiles: new FileSystemPromptFilesProvider({
        soulPath: join(config.botDir, "SOUL.md"),
        memoryPath: join(config.botDir, "MEMORY.md"),
        userPath: join(config.memoryDir, "USER.md"),
      }),
      memoryRecall: new FtsMemoryRecallProvider(db),
    });
    const terminals = new Map<string, HcTerminal>();
    const hc = new HcClient(async (_, args) => {
      const json = (body: unknown) => ({ exitCode: 0, stdout: JSON.stringify(body), stderr: "" });
      switch (args[0]) {
        case "server": return json({ core: { id: "board-test" }, pid: 123 });
        case "run": {
          const terminal = {
            address: "t" + (terminals.size + 1), name: args[args.indexOf("--name") + 1], state: "live",
            created_ms: now + terminals.size,
            labels: Object.fromEntries(args.flatMap((arg, i) => arg === "--label" ? [args[i + 1]!.split("=", 2)] : [])),
          };
          terminals.set(terminal.address, terminal);
          return json(terminal);
        }
        case "get": return json(terminals.get(args[1]!));
        case "kill": {
          const terminal = [...terminals.values()].find(({ name }) => name === args.at(-1));
          if (!terminal) throw new Error("Tried to stop an unknown terminal");
          terminals.set(terminal.address, { ...terminal, state: "finished" });
          return json({});
        }
        default: throw new Error("Unexpected hc command: " + args[0]);
      }
    });
    const threads = new ThreadManager(db, store, hc, {
      botDir: config.botDir, stateDir,
      defaultModel: () => brain.providers.forTurn({}),
      onBeforeStopSession: (chatId) => brain.abortChat(chatId),
      onStopSession: (chatId) => brain.providers.closeChat(chatId),
    });
    const server = new ChatServer({
      store, hub, localAdapter: adapter, brain, db, threads,
      botDir: config.botDir, memoryDir: config.memoryDir,
      endpointPath: join(stateDir, "endpoint.json"),
      host: "127.0.0.1", port: 0,
    });
    const started = await server.start();
    cleanups.push(async () => {
      await server.stop();
      await threads.drain();
      db.close();
      rmSync(root, { recursive: true, force: true });
    });
    return { started, db, adapter, config, env };
  }

  it("authenticates model discovery and selection, persists the defaults, and exposes them on the board", async () => {
    const { started, config, env, db, adapter } = await startSeededServer();
    const base = "http://127.0.0.1:" + started.port;
    const token = { Authorization: "Bearer " + started.token };
    const toml = join(config.botDir, "bot.toml");
    const otherSettings = '[spaces.private]\nmemory = "off"\n\n[dlp]\nsecrets = ["literal-test-secret"]\n';
    const source = '[model] # defaults\nprovider = "claude"\nmodel = "sonnet"\nstrict_mcp = false\ntimeout_ms = 9000\n\n' + otherSettings;
    writeFileSync(toml, source);
    for (const [chatId, status] of [["default", "running"], ["thread-wal", "stopped"]]) {
      db.run(`INSERT INTO bot_thread_sessions (chat_id, provider, model, native_session_id, status, created_at, updated_at)
        VALUES (?, 'claude', 'sonnet', ?, ?, 1, 1)`, chatId!, chatId!, status!);
    }
    const notices: string[] = [];
    cleanups.push(adapter.subscribe(({ event }) => { if (event.kind === "system_notice") notices.push(event.chat_id); }));

    const select = (input: Record<string, unknown>, authorization: Record<string, string> = token) => fetch(base + "/v1/models/select", {
      method: "POST", headers: { "Content-Type": "application/json", ...authorization }, body: JSON.stringify(input),
    });
    expect((await fetch(base + "/v1/models")).status).toBe(401);
    expect((await select({ provider: "codex" }, { "x-bot-token": started.token })).status).toBe(401);
    const initial = await fetch(base + "/v1/models", { headers: token });
    expect(initial.status).toBe(200);
    const { ok, ...catalog } = await initial.json() as ModelCatalog & { ok: boolean };
    expect(ok).toBe(true);
    expect(catalog.active).toEqual({ provider: "deterministic", model: "", effort: "" });
    expect(catalog.providers.map(({ id }) => id)).toEqual(["auto", "gateway", "claude", "claude-carbon", "codex", "agy", "gemini", "deterministic"]);
    expect(catalog.providers.every((p) => p.label && Array.isArray(p.models) && typeof p.installed === "boolean")).toBe(true);
    expect(catalog.providers.find(({ id }) => id === "deterministic")?.installed).toBe(true);

    expect((await select({ provider: "unknown" })).status).toBe(400);
    expect((await select({ provider: "agy", model: "x".repeat(129) })).status).toBe(400);
    expect(readFileSync(toml, "utf8")).toBe(source);
    const active = { provider: "codex", model: "custom-codex", effort: "max" } as const;
    const effective_effort = resolveEffectiveEffort(active.provider, active.effort);
    const result = await select(active);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ ok: true, bot_id: "main", active, effective_effort });
    const current = { ...catalog, active, effective_effort };
    expect(await (await fetch(base + "/v1/models", { headers: token })).json()).toEqual({ ok: true, ...current });
    const board = await (await fetch(base + "/v1/orca/board", { headers: token })).json() as { model_config: unknown };
    expect(board.model_config).toEqual(current);
    const rows = () => db.query("SELECT chat_id, provider, model, effort, status FROM bot_thread_sessions ORDER BY chat_id").all();
    expect(rows()).toEqual([
      { chat_id: "default", ...active, status: "running" },
      { chat_id: "thread-wal", ...active, status: "stopped" },
    ]);
    expect(notices).toEqual(["default"]);
    const modelSettings = { strict_mcp: false, permission_mode: "none", approval_timeout_ms: 300_000, extra_allowed_tools: [], timeout_ms: 9000, session_idle_ms: 1_800_000 };
    const remembered = { claude: "sonnet", codex: "custom-codex" };
    expect(loadConfig(env).bot.model).toEqual({ ...active, ...modelSettings, by_agent: remembered });
    expect(readFileSync(toml, "utf8")).toContain(otherSettings);
    expect(statSync(toml).mode & 0o777).toBe(0o600);

    const reset = { provider: "agy", model: "", effort: "max" } as const;
    expect(await (await select({ provider: reset.provider })).json()).toEqual({
      ok: true, bot_id: "main", active: reset, effective_effort: resolveEffectiveEffort(reset.provider, reset.effort),
    });
    expect(loadConfig(env).bot.model).toEqual({ ...reset, ...modelSettings, by_agent: { ...remembered, agy: "" } });
    const savedRows = rows();
    const invalid = '[model]\nprovider = "';
    writeFileSync(toml, invalid);
    const failed = await select({ provider: "gateway", model: "new", source_chat_id: "default" });
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ ok: false, error: "model_config_write_failed" });
    expect(readFileSync(toml, "utf8")).toBe(invalid);
    expect(rows()).toEqual(savedRows);
    expect(notices).toEqual(["default", "default"]);
    expect((await (await fetch(base + "/v1/models", { headers: token })).json()).active).toEqual(reset);

    writeFileSync(toml, source);
    const deterministic = { provider: "deterministic", model: "", effort: "" } as const;
    expect(await (await select(deterministic)).json()).toEqual({
      ok: true, bot_id: "main", active: deterministic, effective_effort: resolveEffectiveEffort(deterministic.provider, deterministic.effort),
    });
    expect(rows()).toEqual(savedRows);
  });

  it("requires auth and returns full 4-state board, bot tree, skills, episodes, and files from GET /v1/orca/board", async () => {
    const { started } = await startSeededServer();
    const base = `http://127.0.0.1:${started.port}`;

    const unauth = await fetch(`${base}/v1/orca/board`);
    expect(unauth.status).toBe(401);

    const res = await fetch(`${base}/v1/orca/board`, {
      headers: { Authorization: `Bearer ${started.token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;

    expect(body.ok).toBe(true);
    expect(Array.isArray(body.bots)).toBe(true);
    expect(body.bots[0].name).toBe("Herdr Bot");
    expect(body.bots[0].status).toBe("needs_you");
    expect(body.bots[0].needs_you_count).toBe(2);
    expect(body.bots[0].working_count).toBe(1);
    expect(body.bots[0].home_chat.workers.length).toBe(1);
    expect(body.bots[0].home_chat.workers[0].terminal_id).toBe("t99");
    expect(body.bots[0].home_chat.workers[0].branch).toBe("bot/run-1");
    expect(body.bots[0].home_chat.workers[0].agent).toBe("chat");
    expect(body.bots[0].threads.some((t: any) => t.chat_id === "thread-wal")).toBe(true);

    expect(body.board.needs_you.length).toBe(2);
    expect(body.board.needs_you[0].version).toBe(1);
    expect(String(body.board.needs_you[0].short_id).startsWith("#")).toBe(true);
    expect(body.board.in_progress.length).toBe(1);
    expect(body.board.planned.length).toBe(1);
    expect(body.board.closed.length).toBe(5);
    expect(body.board.remaining_closed).toBe(2);

    expect(body.skills.length).toBe(2);
    expect(body.skills.find((s: any) => s.skill_slug === "lint-check").level).toBe(3);

    expect(body.episodes_summary.total).toBe(2);
    expect(body.episodes_summary.verified).toBe(1);
    expect(body.episodes_summary.pitfall).toBe(1);
    expect(body.recent_episodes.length).toBe(2);

    expect(body.files.soul.exists).toBe(true);
    expect(body.files.soul.preview).toContain("Orca style bot");
    expect(body.files.memory.preview).toContain("WAL enabled");
    expect(body.files.user.preview).toContain("concise diffs");

    // Verify closed_limit expansion for "Show N more"
    const resAll = await fetch(`${base}/v1/orca/board?closed_limit=20`, {
      headers: { Authorization: `Bearer ${started.token}` },
    });
    const bodyAll = (await resAll.json()) as Record<string, any>;
    expect(bodyAll.board.closed.length).toBe(7);
    expect(bodyAll.board.remaining_closed).toBe(0);
  });

  it("authenticates thread close, hides archived threads in both board views, and retains their work", async () => {
    const { started, config, db } = await startSeededServer();
    const base = "http://127.0.0.1:" + started.port;
    const headers = { Authorization: "Bearer " + started.token, "Content-Type": "application/json" };
    const post = (path: string, body: unknown, auth: Record<string, string> = headers) =>
      fetch(base + path, { method: "POST", headers: auth, body: JSON.stringify(body) });
    const board = async () => {
      const response = await fetch(base + "/v1/orca/board", { headers });
      expect(response.status).toBe(200);
      return await response.json() as {
        bots: Array<{
          id: string; needs_you_count: number;
          threads: Array<{ chat_id: string }>;
          home_chat: { workers: Array<{ work_id: string; chat_id: string | null }> };
        }>;
        board: { needs_you: Array<{ item_id: string; chat_id: string | null }> };
      };
    };
    const snapshotThreads = () => buildOrcaBoardSnapshot(db, config).bots.flatMap(({ threads }) => threads);
    const chatId = "thread-reviewer-wal";
    const itemId = "archived-thread-item";
    const workId = "archived-thread-work";
    const close = { chat_id: chatId };

    // Seed a non-prefixed chat owned by reviewer with a completed turn.
    const seedNow = Date.now();
    db.run(
      "INSERT INTO chats(chat_id, bot_id, channel, scope_repo, created_at, updated_at) VALUES (?, 'reviewer', 'herdr_local', 'herdr-bot', ?, ?)",
      chatId, seedNow - 120_000, seedNow - 20_000,
    );
    db.run(
      "INSERT INTO chat_turns(turn_id, chat_id, client_msg_id, user_text, status, reply_md, started_at, completed_at) VALUES (?, ?, 'msg-rev-1', 'Investigate SQLite WAL lock', 'succeeded', 'WAL fixed.', ?, ?)",
      "turn-rev-1", chatId, seedNow - 25_000, seedNow - 20_000,
    );
    const opened = await post("/v1/threads/open", { ...close, bot_id: "reviewer" });
    expect(opened.status).toBe(200);
    const { session_id } = await opened.json();
    db.run("INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, created_at, updated_at) "
      + "VALUES (?, ?, 'task', 'needs_you', 'Review WAL', '{}', 1, 1)", itemId, chatId);
    db.run("INSERT INTO bot_work(work_id, source, external_id, generation, run_id, attempt_id, host_id, terminal_id, created_at) "
      + "VALUES (?, 'chat', ?, 1, 'thread-run', 'thread-attempt', 'local', 't100', 1)", workId, chatId);
    db.run("INSERT INTO bot_worker_attempts(work_id, chat_id, repo_path, worktree_path, attempt_path, last_activity_at) "
      + "VALUES (?, ?, '/repo', '/repo/worktree', '/repo/attempt', 1)", workId, chatId);

    const before = await board();
    expect(before.bots.find(({ id }) => id === "reviewer")?.threads.map(({ chat_id }) => chat_id)).toEqual([chatId]);
    expect(snapshotThreads().some(({ chatId: id }) => id === chatId)).toBe(true);
    expect((await post("/v1/threads/close", close, { "Content-Type": "application/json", "x-bot-token": started.token })).status).toBe(401);
    expect(db.query("SELECT archived_at FROM chats WHERE chat_id = ?").get(chatId)).toEqual({ archived_at: null });
    const home = await post("/v1/threads/close", { chat_id: "reviewer:home" });
    expect(home.status).toBe(400);
    const { ok, error, message } = await home.json();
    expect({ ok, error }).toEqual({ ok: false, error: "cannot_archive_home_chat" });
    expect(typeof message).toBe("string");

    const closed = await post("/v1/threads/close", close);
    expect(closed.status).toBe(200);
    expect(await closed.json()).toEqual({ ok: true, ...close, stopped: true, archived: true });
    const after = await board();
    expect(after.bots.flatMap(({ threads }) => threads).some(({ chat_id }) => chat_id === chatId)).toBe(false);
    expect(after.board.needs_you.find(({ item_id }) => item_id === itemId)?.chat_id).toBe(chatId);
    const reviewer = after.bots.find(({ id }) => id === "reviewer");
    expect(reviewer?.needs_you_count).toBe(1);
    expect(reviewer?.home_chat.workers.map(({ work_id, chat_id }) => ({ work_id, chat_id })))
      .toEqual([{ work_id: workId, chat_id: chatId }]);
    expect(snapshotThreads().some(({ chatId: id }) => id === chatId)).toBe(false);

    const action = await post("/v1/orca/items/action", { item_id: itemId, action: "defer" });
    expect(action.status).toBe(200);
    expect((await board()).bots.flatMap(({ threads }) => threads).some(({ chat_id }) => chat_id === chatId)).toBe(false);

    const reopened = await post("/v1/threads/open", close);
    expect(reopened.status).toBe(200);
    const { session_id: reopenedSessionId, status } = await reopened.json();
    expect(reopenedSessionId).toBe(session_id);
    expect(status).toBe("running");
    expect((await board()).bots.find(({ id }) => id === "reviewer")?.threads.map(({ chat_id }) => chat_id)).toEqual([chatId]);
    const thread = snapshotThreads().find(({ chatId: id }) => id === chatId);
    expect(thread?.lastTurnStatus).toBe("succeeded");
    expect(thread?.summary).toBe("WAL fixed.");
  });

  it("handles POST /v1/orca/items/action (adopt, defer, approve, close) and broadcasts board update events", async () => {
    const { started, adapter } = await startSeededServer();
    const base = `http://127.0.0.1:${started.port}`;
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${started.token}` };

    const received: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    const unsub = adapter.subscribe((env) => received.push({ kind: env.event.kind, payload: env.event.payload }));
    cleanups.push(unsub);

    // 1) adopt skill_proposal -> done + skill activated
    const adoptRes = await fetch(`${base}/v1/orca/items/action`, {
      method: "POST", headers,
      body: JSON.stringify({ item_id: "item-ny-1", action: "adopt" }),
    });
    expect(adoptRes.status).toBe(200);
    const adoptJson = (await adoptRes.json()) as Record<string, unknown>;
    expect(adoptJson.ok).toBe(true);
    expect(adoptJson.item_id).toBe("item-ny-1");
    expect(adoptJson.action).toBe("adopt");
    expect(adoptJson.status).toBe("done");

    // 2) defer approval -> waiting (Planned)
    const deferRes = await fetch(`${base}/v1/orca/items/action`, {
      method: "POST", headers,
      body: JSON.stringify({ item_id: "item-ny-2", action: "defer" }),
    });
    expect(deferRes.status).toBe(200);
    const deferJson = (await deferRes.json()) as Record<string, unknown>;
    expect(deferJson.ok).toBe(true);
    expect(deferJson.status).toBe("waiting");

    // 3) start planned task -> working (In progress) with version bump
    const startRes = await fetch(`${base}/v1/orca/items/action`, {
      method: "POST", headers,
      body: JSON.stringify({ item_id: "item-plan-1", action: "start", expected_version: 1 }),
    });
    expect(startRes.status).toBe(200);
    const startJson = (await startRes.json()) as Record<string, unknown>;
    expect(startJson.ok).toBe(true);
    expect(startJson.status).toBe("working");
    expect(startJson.version).toBe(2);

    // 4) stale expected_version -> 409 version_conflict
    const conflictRes = await fetch(`${base}/v1/orca/items/action`, {
      method: "POST", headers,
      body: JSON.stringify({ item_id: "item-plan-1", action: "close", expected_version: 1 }),
    });
    expect(conflictRes.status).toBe(409);
    expect(((await conflictRes.json()) as Record<string, unknown>).error).toBe("version_conflict");

    // 5) close working item -> done, cancel another -> canceled
    const closeRes = await fetch(`${base}/v1/orca/items/action`, {
      method: "POST", headers,
      body: JSON.stringify({ item_id: "item-wip-1", action: "close", choice: "ship-it" }),
    });
    expect(closeRes.status).toBe(200);
    const closeJson = (await closeRes.json()) as Record<string, unknown>;
    expect(closeJson.ok).toBe(true);
    expect(closeJson.status).toBe("done");

    const cancelRes = await fetch(`${base}/v1/orca/items/action`, {
      method: "POST", headers,
      body: JSON.stringify({ item_id: "item-ny-2", action: "cancel" }),
    });
    expect(cancelRes.status).toBe(200);
    expect(((await cancelRes.json()) as Record<string, unknown>).status).toBe("canceled");

    // 6) missing item -> 404
    const missingRes = await fetch(`${base}/v1/orca/items/action`, {
      method: "POST", headers,
      body: JSON.stringify({ item_id: "nonexistent", action: "close" }),
    });
    expect(missingRes.status).toBe(404);

    // Verify board state reflects transitions, choice persistence, and broadcast events
    const afterBoard = (await (await fetch(`${base}/v1/orca/board?closed_limit=20`, { headers })).json()) as Record<string, any>;
    expect(afterBoard.board.needs_you.length).toBe(0);
    expect(afterBoard.board.in_progress.length).toBe(1);
    expect(afterBoard.board.in_progress[0].item_id).toBe("item-plan-1");
    expect(afterBoard.board.in_progress[0].version).toBe(2);
    const closedWip = afterBoard.board.closed.find((i: any) => i.item_id === "item-wip-1");
    expect(closedWip?.payload?.choice).toBe("ship-it");
    expect(received.filter((e) => e.kind === "board_item_updated").length).toBe(5);
  });

  it("enforces DLP redaction, rejects symlink docs, validates proposal payload, and discovers multiple bots", async () => {
    const { started, db } = await startSeededServer();
    const base = `http://127.0.0.1:${started.port}`;
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${started.token}` };
    const secret = "sk-ant-api03-SECRETTOKEN1234567890ABCDEF";

    // Inspect current files to find dirs
    const initBoard = (await (await fetch(`${base}/v1/orca/board`, { headers })).json()) as Record<string, any>;
    const soulPath = String(initBoard.files.soul.path);
    const userPath = String(initBoard.files.user.path);
    const botsRoot = dirname(dirname(soulPath));

    // Inject secret into SOUL.md and replace USER.md with a symlink to a secret file
    writeFileSync(soulPath, `# SOUL\nUse key ${secret}\n`, "utf8");
    const leakTarget = join(dirname(userPath), "secret-target.txt");
    writeFileSync(leakTarget, `top secret ${secret}\n`, "utf8");
    rmSync(userPath, { force: true });
    symlinkSync(leakTarget, userPath);

    // Add a second bot directory + a symlinked bot directory (must be ignored)
    const reviewerDir = join(botsRoot, "reviewer");
    mkdirSync(reviewerDir, { recursive: true });
    writeFileSync(join(reviewerDir, "bot.toml"), 'name = "PR Reviewer"\n', "utf8");
    symlinkSync(reviewerDir, join(botsRoot, "symlink-bot"));

    const now = Date.now();
    db.run(
      `INSERT INTO chats(chat_id, channel, scope_repo, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
      "reviewer:pr-42", "herdr_local", "herdr-bot", now, now,
    );
    db.run(
      `INSERT INTO chat_turns(turn_id, chat_id, client_msg_id, user_text, status, started_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      "turn-rev-1", "reviewer:pr-42", "m-rev-1", `Review PR with ${secret}`, "succeeded", now, now,
    );
    saveEpisode(db, {
      episode_id: "ep-secret", host_id: "local", space_id: "sp-1", repo_slug: "herdr-bot",
      harness: "claude-code", title: `Leak ${secret}`, goal: "Test DLP",
      verified_level: "pitfall", summary_md: `Summary ${secret}`, pitfalls_md: `Pitfall ${secret}`,
      user_corrections_json: null, git_commits_json: null, md_path: join(dirname(userPath), "ep-secret.md"),
      deleted_at: null, created_at: now + 1000,
    });
    db.run(
      `INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      "item-bad-prop", "default", "skill_proposal", "needs_you",
      `Proposal ${secret}`, JSON.stringify({ api_key: secret, bad: true }), now + 2000, now + 2000,
    );

    const board = (await (await fetch(`${base}/v1/orca/board`, { headers })).json()) as Record<string, any>;
    const serialized = JSON.stringify(board);
    expect(serialized).not.toContain(secret);
    expect(board.files.soul.preview).toContain("[REDACTED]");
    expect(board.files.user.exists).toBe(false);
    expect(board.files.user.preview).toBe("");

    // Multi-bot discovery: main first, reviewer second, symlink-bot ignored
    expect(board.bots.map((b: any) => b.id)).toEqual(["main", "reviewer"]);
    expect(board.bots[1].name).toBe("PR Reviewer");
    expect(board.bots[1].threads.some((t: any) => t.chat_id === "reviewer:pr-42")).toBe(true);
    expect(board.bots[1].threads[0].title).toContain("[REDACTED]");

    // Invalid skill_proposal payload must return 400 and stay needs_you
    const badAdopt = await fetch(`${base}/v1/orca/items/action`, {
      method: "POST", headers,
      body: JSON.stringify({ item_id: "item-bad-prop", action: "adopt" }),
    });
    expect(badAdopt.status).toBe(400);
    expect(((await badAdopt.json()) as Record<string, unknown>).error).toBe("invalid_proposal_payload");
    const stillPending = db.query<{ status: string }>("SELECT status FROM bot_items WHERE item_id = ?").get("item-bad-prop");
    expect(stillPending?.status).toBe("needs_you");
  });
});
