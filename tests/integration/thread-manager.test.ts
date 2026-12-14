import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainEngine, DeterministicStreamModelProvider } from "../../src/chat/brain.ts";
import { HerdrLocalChannelAdapter, InboundHub } from "../../src/chat/channel.ts";
import { SqliteChatStore } from "../../src/chat/contracts.ts";
import { ChatServer } from "../../src/chat/server.ts";
import { loadConfig } from "../../src/core/config.ts";
import { openDatabase } from "../../src/core/db.ts";
import { HcClient, type HcTerminal } from "../../src/core/hc-client.ts";
import { ThreadManager, type ThreadManagerOptions } from "../../src/worker/thread-manager.ts";

function labelArgs(args: readonly string[]): Record<string, string> {
  const labels = args.flatMap((arg, index) => arg === "--label" ? [args[index + 1]!] : []);
  return Object.fromEntries(labels.map((label) => {
    const equals = label.indexOf("=");
    return [label.slice(0, equals), label.slice(equals + 1)];
  }));
}

function threadFixture(root: string, options?: Partial<ThreadManagerOptions>) {
  const config = loadConfig({ HERDR_BOT_CONFIG_DIR: join(root, "config"), HERDR_BOT_STATE_DIR: join(root, "state") });
  const db = openDatabase(config.dbPath);
  const store = new SqliteChatStore(db);
  const terminals = new Map<string, HcTerminal>();
  const launches: (readonly string[])[] = [];
  const kills: string[] = [];
  const sent: { target: string; message: string }[] = [];
  let loseRunResponse = false;
  let launchGate: Promise<void> | undefined;
  const hc = new HcClient(async (_, args) => {
    const json = (body: unknown) => ({ exitCode: 0, stdout: JSON.stringify(body), stderr: "" });
    switch (args[0]) {
      case "server": return json({ core: { id: "test-host" }, pid: 123 });
      case "run": {
        launches.push(args);
        const terminal = {
          address: "t" + launches.length, name: args[args.indexOf("--name") + 1],
          state: "live", created_ms: 1000 + launches.length, labels: labelArgs(args),
        };
        terminals.set(terminal.address, terminal);
        if (launchGate) await launchGate;
        if (loseRunResponse) {
          loseRunResponse = false;
          return { exitCode: 1, stdout: "", stderr: "lost reply" };
        }
        return json(terminal);
      }
      case "get": return terminals.has(args[1]!) ? json(terminals.get(args[1]!))
        : { exitCode: 1, stdout: "", stderr: '{"error":{"kind":"not_found"}}' };
      case "ls": return json({ terminals: [...terminals.values()] });
      case "kill": {
        const target = args.at(-1)!;
        const terminal = [...terminals.values()].find(({ name }) => name === target);
        if (!terminal) throw new Error("Tried to kill an unbound terminal");
        kills.push(target);
        terminals.set(terminal.address, { ...terminal, state: "finished" });
        return json({});
      }
      case "send":
        sent.push({ target: args.at(-2)!, message: args.at(-1)! });
        return json({});
      default: throw new Error("Unexpected hc command: " + args[0]);
    }
  });
  const threads = new ThreadManager(db, store, hc, {
    botDir: config.botDir, stateDir: config.stateDir,
    defaultModel: () => ({ provider: "claude", model: "sonnet" }), secrets: ["internal-secret"],
    ...options,
  });
  return { config, db, store, threads, terminals, launches, kills, sent,
    waitForLaunch(gate: Promise<void>) { launchGate = gate; },
    loseNextRunResponse() { loseRunResponse = true; } };
}

async function withThreads(run: (fixture: ReturnType<typeof threadFixture> & { root: string }) => Promise<void>,
  options?: Partial<ThreadManagerOptions>) {
  const root = mkdtempSync(join(tmpdir(), "herdr-thread-"));
  try {
    const fixture = threadFixture(root, options);
    try { await run({ ...fixture, root }); }
    finally {
      await fixture.threads.drain();
      fixture.db.close();
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("serializes opens, switches models in a live TUI, and rotates memory when starting fresh", async () => {
  const selections: Parameters<NonNullable<ThreadManagerOptions["onSelectModel"]>>[] = [];
  const notices: [string, string][] = [];
  const sessions: Parameters<NonNullable<ThreadManagerOptions["onOpenSession"]>>[0][] = [];
  await withThreads(async ({ config, db, store, threads, launches, kills }) => {
    const [first, same, other] = await Promise.all([
      threads.openThread({ chat_id: "qa:release", bot_id: "qa", title: "Release notes", scope_repo: "fixture" }),
      threads.openThread({ chat_id: "qa:release" }),
      threads.openThread({ chat_id: "default" }),
    ]);
    const { ok, chat_id, bot_id, provider, model, status, reused } = first;
    expect({ ok, chat_id, bot_id, provider, model, status, reused }).toEqual({
      ok: true, chat_id: "qa:release", bot_id: "qa", provider: "claude", model: "sonnet", status: "running", reused: false,
    });
    expect(same).toEqual({ ...first, reused: true });
    expect(other.terminal_id).not.toBe(first.terminal_id);
    expect(launches).toHaveLength(2);
    const botDir = join(config.configDir, "bots", "qa");
    const mcpPath = join(botDir, ".mcp.json");
    const launch = launches.find((args) => labelArgs(args)["herdr.bot_chat"] === "qa:release")!;
    expect(launch.slice(0, 4)).toEqual(["run", "--json", "--bg", "--outlive-parent"]);
    expect(labelArgs(launch)).toEqual({ "herdr.bot": "qa", "herdr.bot_chat": "qa:release" });
    expect(launch.slice(launch.indexOf("--") + 1)).toEqual([
      "/usr/bin/env", "HERDR_BOT_CONFIG_DIR=" + config.configDir, "HERDR_BOT_STATE_DIR=" + config.stateDir,
      process.execPath, "run", join(import.meta.dir, "../../bin/hc-bot.ts"), "tui",
      "--chat=qa:release",
    ]);
    for (const file of ["CLAUDE.md", "AGENTS.md", "projects.md", ".mcp.json"]) {
      expect(statSync(join(botDir, file)).mode & 0o777).toBe(0o600);
    }
    expect(JSON.parse(readFileSync(mcpPath, "utf8")).mcpServers["herdr-bot"]).toEqual({
      command: process.execPath, args: [join(import.meta.dir, "../../bin/hc-bot.ts"), "mcp"],
      env: { HERDR_BOT_STATE_DIR: config.stateDir, HERDR_BOT_CONFIG_DIR: config.configDir },
    });
    expect(db.query("SELECT title, scope_repo FROM chats WHERE chat_id = ?").get(first.chat_id))
      .toEqual({ title: "Release notes", scope_repo: "fixture" });

    expect(await threads.stopThread({ chat_id: first.chat_id })).toEqual({ ok: true, chat_id: first.chat_id, stopped: true });
    await threads.stopThread({ chat_id: first.chat_id });
    expect(kills).toEqual([first.terminal_name!]);
    const resumed = await threads.openThread({ chat_id: first.chat_id });
    expect(resumed.session_id).toBe(first.session_id);
    expect(resumed.reused).toBe(false);
    expect(resumed.provider).toBe(first.provider);
    expect(resumed.model).toBe(first.model);
    expect(launches.at(-1)!.slice(-2)).toEqual(["tui", "--chat=qa:release"]);

    const switched = await threads.openThread({ chat_id: first.chat_id, provider: "gateway", model: "opus" });
    expect(switched).toEqual({ ...resumed, provider: "gateway", model: "opus", reused: true });
    expect(launches).toHaveLength(3);
    expect(selections).toEqual([[{ provider: "gateway", model: "opus" }, first.chat_id]]);
    expect(notices).toEqual([[first.chat_id, "已切换引擎为 gateway · opus"]]);
    expect(sessions.at(-1)).toEqual({ chatId: first.chat_id, provider: "gateway", model: "opus", reset: false });
    expect(db.query("SELECT provider, model, terminal_id FROM bot_thread_sessions WHERE chat_id = ?").get(first.chat_id))
      .toEqual({ provider: "gateway", model: "opus", terminal_id: switched.terminal_id });

    const epoch = store.getChat(first.chat_id)!.frozen_memory_epoch;
    const fresh = await threads.openThread({ chat_id: first.chat_id, resume: false, provider: "claude-carbon", model: "sonnet" });
    expect(fresh.reused).toBe(false);
    expect(fresh.terminal_id).not.toBe(switched.terminal_id);
    expect(fresh.session_id).not.toBe(first.session_id);
    expect(launches.at(-1)!.slice(-2)).toEqual(["tui", "--chat=qa:release"]);
    expect(store.getChat(first.chat_id)!.frozen_memory_epoch).toBe(epoch + 1);
    expect(kills).toEqual([first.terminal_name!, switched.terminal_name!]);
    expect(selections).toEqual([[{ provider: "gateway", model: "opus" }, first.chat_id],
      [{ provider: "claude-carbon", model: "sonnet" }, first.chat_id]]);
    expect(sessions.at(-1)).toEqual({ chatId: first.chat_id, provider: "claude-carbon", model: "sonnet", reset: true });
  }, {
    onSelectModel: (...args) => selections.push(args),
    publishNotice: (chat, notice) => notices.push([chat, notice]),
    onOpenSession: (session) => sessions.push(session),
  });
});

test("restores the global model in a live or stopped session without persisting stale thread values", async () => {
  let active = { provider: "codex", model: "initial" };
  const selections: unknown[] = [];
  const notices: unknown[] = [];
  await withThreads(async ({ db, threads, launches }) => {
    const first = await threads.openThread({ chat_id: "default" });
    active = { provider: "gateway", model: "saved" };
    const reused = await threads.openThread({ chat_id: "default" });
    expect(reused).toEqual({ ...first, ...active, reused: true });
    expect(notices).toEqual([["default", "已切换引擎为 gateway · saved", active]]);
    await threads.openThread({ chat_id: "default" });
    expect(notices).toHaveLength(1);

    await threads.stopThread({ chat_id: "default" });
    active = { provider: "agy", model: "" };
    const resumed = await threads.openThread({ chat_id: "default" });
    const { provider, model, session_id, reused: reusedTerminal } = resumed;
    expect({ provider, model, session_id, reused: reusedTerminal }).toEqual({ ...active, session_id: first.session_id, reused: false });
    expect(db.query("SELECT provider, model FROM bot_thread_sessions").get()).toEqual(active);
    expect(launches.at(-1)!.slice(-2)).toEqual(["tui", "--chat=default"]);
    expect(selections).toEqual([]);
  }, { defaultModel: () => active, onSelectModel: (selection) => selections.push(selection), publishNotice: (...args) => notices.push(args) });
});

test("takes the latest saved model when an ordinary open overlaps a Core launch", async () => {
  let active = { provider: "claude", model: "previous" };
  await withThreads(async ({ db, threads, launches, waitForLaunch }) => {
    const gate = Promise.withResolvers<void>();
    waitForLaunch(gate.promise);
    const pending = threads.openThread({ chat_id: "default" });
    try {
      const deadline = Date.now() + 1_000;
      while (launches.length === 0 && Date.now() < deadline) await Bun.sleep(5);
      expect(launches).toHaveLength(1);
      active = { provider: "gateway", model: "concurrent" };
    } finally { gate.resolve(); }
    const { provider, model } = await pending;
    expect({ provider, model }).toEqual(active);
    expect(db.query("SELECT provider, model FROM bot_thread_sessions").get()).toEqual(active);
  }, { defaultModel: () => active });
});

test("persists model-only changes and keeps the terminal binding when persistence fails", async () => {
  const selections: Parameters<NonNullable<ThreadManagerOptions["onSelectModel"]>>[] = [];
  let active = { provider: "claude", model: "initial" };
  await withThreads(async ({ db, threads, launches }) => {
    const first = await threads.openThread({ chat_id: "default" });
    const switched = await threads.openThread({ chat_id: "default", model: "updated" });
    expect(switched).toEqual({ ...first, model: "updated", reused: true });
    expect(selections).toEqual([[{ provider: "claude", model: "updated" }, "default"]]);

    await expect(threads.openThread({ chat_id: "default", provider: "gateway", model: "invalid" })).rejects.toThrow("write failed");
    expect(db.query("SELECT provider, model, terminal_id, status FROM bot_thread_sessions").get()).toEqual({
      provider: "claude", model: "updated", terminal_id: first.terminal_id, status: "running",
    });
    expect(await threads.openThread({ chat_id: "default" })).toEqual(switched);
    expect(launches).toHaveLength(1);
  }, {
    defaultModel: () => active,
    onSelectModel: (selection, chatId) => {
      if (selection.model === "invalid") throw new Error("write failed");
      selections.push([selection, chatId]);
      active = selection;
    },
  });
});

test("checks terminal identity before sending or stopping, even when Core reuses an address", async () => {
  await withThreads(async ({ db, threads, terminals, kills, sent }) => {
    const first = await threads.openThread({ chat_id: "default" });
    const address = first.terminal_id!;
    const saved = terminals.get(address)!;
    expect(await threads.notify("default", "legacy notification")).toBe(true);
    expect(sent).toEqual([{ target: first.terminal_name!, message: "legacy notification" }]);
    sent.length = 0;
    terminals.set(address, { ...saved, created_ms: saved.created_ms! + 1 });
    expect(await threads.notify("default", "notification")).toBe(false);
    await threads.stopThread({ chat_id: "default" });
    expect(kills).toEqual([]);
    expect(sent).toEqual([]);
    expect(db.query("SELECT terminal_id, status FROM bot_thread_sessions").get())
      .toEqual({ terminal_id: null, status: "stopped" });
    const second = await threads.openThread({ chat_id: "default", provider: "codex", model: "gpt-5.4" });
    expect(second.provider).toBe("codex");
    expect(second.model).toBe("gpt-5.4");
    expect(second.reused).toBe(false);
    expect(second.terminal_id).not.toBe(address);
  });
});

test("publishes redacted notices only for the bound live TUI", async () => {
  const notices: [string, string][] = [];
  await withThreads(async ({ threads, terminals, launches, sent }) => {
    const first = await threads.openThread({ chat_id: "-notify" });
    expect(launches[0]).toContain("--chat=-notify");
    expect(await threads.notify("missing", "ignored")).toBe(false);
    expect(await threads.notify(first.chat_id, "ready\ninternal-secret\u0085done")).toBe(true);
    const terminal = terminals.get(first.terminal_id!)!;
    terminals.set(terminal.address, { ...terminal, created_ms: terminal.created_ms! + 1 });
    expect(await threads.notify(first.chat_id, "ignored")).toBe(false);
    expect(notices).toEqual([[first.chat_id, "ready [REDACTED] done"]]);
    expect(sent).toEqual([]);
  }, { publishNotice: (chat, notice) => notices.push([chat, notice]) });
});

test("migrates legacy thread rows with their bindings and cascading foreign key", () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-thread-migration-"));
  const path = join(root, "old.sqlite");
  try {
    const old = new Database(path, { create: true });
    try {
      old.exec(`
        CREATE TABLE chats (
          chat_id TEXT PRIMARY KEY, channel TEXT NOT NULL, external_thread_id TEXT, scope_space_id TEXT, scope_repo TEXT,
          frozen_memory_epoch INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          UNIQUE(channel, external_thread_id)
        );
        CREATE TABLE bot_thread_sessions (
          chat_id TEXT PRIMARY KEY REFERENCES chats(chat_id) ON DELETE CASCADE,
          bot_id TEXT NOT NULL DEFAULT 'main', provider TEXT NOT NULL CHECK(provider IN ('claude', 'codex', 'agy')),
          model TEXT NOT NULL DEFAULT '', native_session_id TEXT NOT NULL, terminal_id TEXT, terminal_name TEXT,
          instance_id TEXT, host_id TEXT, core_session_id TEXT,
          status TEXT NOT NULL DEFAULT 'stopped' CHECK(status IN ('starting', 'running', 'stopped', 'failed')),
          last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        INSERT INTO chats (chat_id, channel, created_at, updated_at) VALUES ('old', 'herdr_local', 1, 2);
        INSERT INTO bot_thread_sessions VALUES
          ('old', 'qa', 'codex', 'existing', 'legacy-id', 't1', 'old-terminal', 'instance', 'host', 'core', 'failed', 'error', 3, 4);
      `);
    } finally { old.close(); }

    for (let attempt = 0; attempt < 2; attempt++) {
      const db = openDatabase(path);
      try {
        expect(db.query("SELECT * FROM bot_thread_sessions").get()).toEqual({
          chat_id: "old", bot_id: "qa", provider: "codex", model: "existing", native_session_id: "legacy-id",
          terminal_id: "t1", terminal_name: "old-terminal", instance_id: "instance", host_id: "host", core_session_id: "core",
          status: "failed", last_error: "error", created_at: 3, updated_at: 4,
        });
        if (attempt === 0) continue;
        for (const provider of ["auto", "gateway", "claude-carbon"]) {
          expect(db.run("UPDATE bot_thread_sessions SET provider = ?", provider).changes).toBe(1);
        }
        expect(() => db.run("UPDATE bot_thread_sessions SET provider = 'unknown'")).toThrow(/CHECK/iu);
        db.run("DELETE FROM chats WHERE chat_id = 'old'");
        expect(db.query("SELECT * FROM bot_thread_sessions").get()).toBeNull();
      } finally { db.close(); }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("fetches terminal metadata when Core returns a compact launch response", async () => {
  const launched = { address: "t1", agent: "claude", cwd: "/repo", name: "bot-thread", state: "live", turn: null };
  const details = {
    ...launched, labels: { "herdr.bot": "default", "herdr.bot_chat": "default" }, created_ms: 1001, identity: "terminal-1",
  };
  const commands: (readonly string[])[] = [];
  const hc = new HcClient(async (_, args) => {
    commands.push(args);
    return { exitCode: 0, stdout: JSON.stringify(args[0] === "run" ? launched : details), stderr: "" };
  });

  expect(await hc.runTerminal(["--bg", "--", "claude"])).toEqual(details);
  expect(commands).toEqual([["run", "--json", "--bg", "--", "claude"], ["get", launched.address, "--json"]]);
});

test("rebinds a terminal when Core executed the launch but its response was lost", async () => {
  await withThreads(async ({ db, threads, launches, loseNextRunResponse }) => {
    loseNextRunResponse();
    await expect(threads.openThread({ chat_id: "default" })).rejects.toThrow("hc run exited with status 1");
    expect(db.query("SELECT terminal_id, status, last_error FROM bot_thread_sessions").get())
      .toEqual({ terminal_id: null, status: "failed", last_error: "hc run exited with status 1" });
    const recovered = await threads.openThread({ chat_id: "default" });
    expect(recovered.terminal_id).toBe("t1");
    expect(recovered.status).toBe("running");
    expect(recovered.reused).toBe(true);
    expect(launches).toHaveLength(1);
    expect(db.query("SELECT status, last_error FROM bot_thread_sessions").get()).toEqual({ status: "running", last_error: null });
  });
});

test("syncs a private redacted project index and refuses unsafe bot directories", async () => {
  await withThreads(async ({ config, threads, launches, root }) => {
    const qa = join(config.configDir, "bots", "qa");
    mkdirSync(qa);
    symlinkSync(root, join(config.configDir, "bots", "outside"));
    const result = threads.syncProjects({ projects: [{
      name: "engine\n# label", path: "/repo/bizad_ai_yuanxi_skills internal-secret", branch: "feature", space_id: "sp1",
    }] });
    expect(result).toEqual({ ok: true, count: 1, path: join(config.botDir, "projects.md") });
    const index = readFileSync(result.path, "utf8");
    expect(index).toContain("- engine # label — `/repo/bizad_ai_yuanxi_skills [REDACTED]` · branch feature · Space sp1");
    expect(index).not.toContain("internal-secret");
    expect(readFileSync(join(qa, "projects.md"), "utf8")).toBe(index);
    expect(statSync(result.path).mode & 0o777).toBe(0o600);
    await expect(threads.openThread({ chat_id: "out", bot_id: "outside" })).rejects.toThrow(/owned state directory/u);
    expect(launches).toHaveLength(0);
  });
});

test("requires Bearer authorization for each mutation and projects terminal fields onto the Board", async () => {
  await withThreads(async ({ config, db, store, threads, launches }) => {
    const hub = new InboundHub();
    const localAdapter = new HerdrLocalChannelAdapter();
    hub.register(localAdapter);
    const brain = new BrainEngine({ hub, store, modelProvider: new DeterministicStreamModelProvider() });
    const server = new ChatServer({ store, db, hub, localAdapter, brain, threads, botDir: config.botDir,
      memoryDir: config.memoryDir, endpointPath: join(config.stateDir, "endpoint.json") });
    const { token, port } = await server.start();
    const base = "http://127.0.0.1:" + port;
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    const post = (path: string, body: unknown, auth: Record<string, string> = headers) =>
      fetch(base + path, { method: "POST", headers: auth, body: JSON.stringify(body) });
    try {
      const open = { chat_id: "default", title: "Home Chat" };
      const projects = { projects: [{ name: "repo", path: "/repo", branch: "main", space_id: "sp1" }] };
      for (const [path, body] of [["/v1/threads/open", open], ["/v1/threads/stop", open], ["/v1/projects/sync", projects]] as const) {
        expect((await post(path, body, { "x-bot-token": token })).status).toBe(401);
      }
      expect(launches).toHaveLength(0);
      expect((await post("/v1/threads/open", { ...open, bot_id: "../outside" })).status).toBe(400);
      expect((await post("/v1/projects/sync", projects)).status).toBe(200);
      const opened = await post("/v1/threads/open", open);
      expect(opened.status).toBe(200);
      const { terminal_id } = await opened.json();
      expect((await post("/v1/threads/open", { chat_id: "release", title: "Release", provider: "codex", model: "gpt-5.4" })).status).toBe(200);
      const board = await (await fetch(base + "/v1/orca/board", { headers })).json();
      const { home_chat: home, threads: [release] } = board.bots[0];
      expect(home.terminal_id).toBe(terminal_id);
      expect(home.provider).toBe("claude");
      expect(home.model).toBe("sonnet");
      expect(home.term_status).toBe("running");
      expect(release.chat_id).toBe("release");
      expect(release.title).toBe("Release");
      expect(release.provider).toBe("codex");
      expect(release.model).toBe("gpt-5.4");
      expect(release.term_status).toBe("running");
      expect(await (await post("/v1/threads/stop", open)).json()).toEqual({ ok: true, chat_id: "default", stopped: true });
    } finally { await server.stop(); }
  });
});
