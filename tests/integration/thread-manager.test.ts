import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainEngine, DeterministicStreamModelProvider } from "../../src/chat/brain.ts";
import { HerdrLocalChannelAdapter, InboundHub } from "../../src/chat/channel.ts";
import { SqliteChatStore, type ModelProvider } from "../../src/chat/contracts.ts";
import { ChatServer } from "../../src/chat/server.ts";
import { loadConfig } from "../../src/core/config.ts";
import { ChatLedger, openDatabase } from "../../src/core/db.ts";
import { HcClient, type HcTerminal } from "../../src/core/hc-client.ts";
import { CannotArchiveHomeChatError, ThreadBotMismatchError, ThreadManager, type ThreadManagerOptions } from "../../src/worker/thread-manager.ts";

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
  let failKill = false;
  let coreUnavailable = false;
  let launchGate: Promise<void> | undefined;
  const hc = new HcClient(async (_, args) => {
    const json = (body: unknown) => ({ exitCode: 0, stdout: JSON.stringify(body), stderr: "" });
    switch (args[0]) {
      case "server": return coreUnavailable
        ? { exitCode: 1, stdout: "", stderr: "Core unavailable" }
        : json({ core: { id: "test-host" }, pid: 123 });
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
        if (failKill) return { exitCode: 1, stdout: "", stderr: "Could not stop terminal" };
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
    setKillFailure(fail: boolean) { failKill = fail; },
    setCoreUnavailable(unavailable: boolean) { coreUnavailable = unavailable; },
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
    const { ok, chat_id, bot_id, provider, model, effort, status, reused } = first;
    expect({ ok, chat_id, bot_id, provider, model, effort, status, reused }).toEqual({
      ok: true, chat_id: "qa:release", bot_id: "qa", provider: "claude", model: "sonnet", effort: "", status: "running", reused: false,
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
      env: {
        HERDR_BOT_ID: "qa",
        HERDR_BOT_DIR: botDir,
        HERDR_BOT_STATE_DIR: config.stateDir,
        HERDR_BOT_CONFIG_DIR: config.configDir,
      },
    });
    expect(db.query("SELECT bot_id, title, scope_repo FROM chats WHERE chat_id = ?").get(first.chat_id))
      .toEqual({ bot_id: "qa", title: "Release notes", scope_repo: "fixture" });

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

test("stops threads and archives them according to the requested mode", async () => {
  await withThreads(async ({ db, store, threads, terminals, kills }) => {
    const cases = [
      ["default-mode", undefined, true, true],
      ["always", "always", true, true],
      ["empty", "if_empty", false, true],
      ["has-turn", "if_empty", true, false],
      ["never", "never", false, false],
      ["legacy-true", true, false, true],
      ["legacy-false", false, false, false],
    ] as const;
    for (const [chatId, archive, hasTurn, archived] of cases) {
      const opened = await threads.openThread({ chat_id: chatId });
      if (hasTurn) {
        const { turn } = store.submitTurn({ chat_id: chatId, client_msg_id: "first", user_text: "hello" });
        store.updateTurnStatus(turn.turn_id, "succeeded", { reply_md: "hi", completed_at: Date.now() });
      }

      const expected = { ok: true, chat_id: chatId, stopped: true, archived };
      expect(await threads.closeThread({ chat_id: chatId, archive })).toEqual(expected);
      const archivedAt = store.getChat(chatId)?.archived_at;
      if (archived) expect(typeof archivedAt).toBe("number");
      else expect(archivedAt).toBeNull();
      expect(terminals.get(opened.terminal_id!)?.state).toBe("finished");
      expect(kills.at(-1)).toBe(opened.terminal_name!);
      expect(db.query("SELECT status, terminal_id, terminal_name, instance_id, native_session_id FROM bot_thread_sessions WHERE chat_id = ?").get(chatId))
        .toEqual({ status: "stopped", terminal_id: null, terminal_name: null, instance_id: null, native_session_id: opened.session_id });
      expect(await threads.closeThread({ chat_id: chatId, archive })).toEqual(expected);
      expect(store.getChat(chatId)?.archived_at).toBe(archivedAt);
    }
    expect(kills).toHaveLength(cases.length);
    expect(await threads.closeThread({ chat_id: "missing" })).toEqual({ ok: true, chat_id: "missing", stopped: true, archived: true });
    expect(store.getChat("missing")).toBeNull();
  });
});

test("protects Home Chats from explicit and automatic archiving", async () => {
  await withThreads(async ({ store, threads, terminals }) => {
    for (const chatId of ["default", "main", "评审-1.备用:home"]) {
      const opened = await threads.openThread({ chat_id: chatId });
      const result = await threads.closeThread({ chat_id: chatId, archive: "always" }).catch((error: unknown) => error);
      expect(result instanceof CannotArchiveHomeChatError).toBe(true);
      expect(terminals.get(opened.terminal_id!)?.state).toBe("live");
      expect(store.getChat(chatId)?.archived_at).toBeNull();
      expect(await threads.closeThread({ chat_id: chatId, archive: "if_empty" }))
        .toEqual({ ok: true, chat_id: chatId, stopped: true, archived: false });
      expect(terminals.get(opened.terminal_id!)?.state).toBe("finished");
      expect(store.getChat(chatId)?.archived_at).toBeNull();
    }
  });
});

test("preserves the terminal binding and archive state on Core or kill failure, then allows retry", async () => {
  await withThreads(async ({ db, store, threads, terminals, kills, setKillFailure, setCoreUnavailable }) => {
    const chatId = "retry-close";
    const opened = await threads.openThread({ chat_id: chatId });
    const session = () => db.query("SELECT status, terminal_id, last_error FROM bot_thread_sessions WHERE chat_id = ?").get(chatId);
    const binding = { status: "running", terminal_id: opened.terminal_id };

    setCoreUnavailable(true);
    await expect(threads.closeThread({ chat_id: chatId })).rejects.toThrow("hc server exited with status 1");
    expect(session()).toEqual({ ...binding, last_error: "hc server exited with status 1" });
    expect(store.getChat(chatId)?.archived_at).toBeNull();

    setCoreUnavailable(false);
    setKillFailure(true);
    const killError = "Could not stop Bot terminal " + opened.terminal_id;
    await expect(threads.closeThread({ chat_id: chatId })).rejects.toThrow(killError);
    expect(session()).toEqual({ ...binding, last_error: killError });
    expect(store.getChat(chatId)?.archived_at).toBeNull();
    expect(terminals.get(opened.terminal_id!)?.state).toBe("live");

    setKillFailure(false);
    expect(await threads.closeThread({ chat_id: chatId })).toEqual({ ok: true, chat_id: chatId, stopped: true, archived: true });
    expect(kills).toEqual([opened.terminal_name!]);
    expect(session()).toEqual({ status: "stopped", terminal_id: null, last_error: null });
    expect(typeof store.getChat(chatId)?.archived_at).toBe("number");
  });
});

test("interrupts active, pending, and persisted unfinished turns once before closing the terminal", async () => {
  const entered = Promise.withResolvers<AbortSignal | undefined>();
  const release = Promise.withResolvers<void>();
  const modelProvider: ModelProvider = {
    id: "deterministic",
    async *stream(_request, signal) {
      entered.resolve(signal);
      await release.promise;
      yield { kind: "delta", text: "late model output" };
    },
  };
  let brain: BrainEngine;
  await withThreads(async ({ store, threads, kills }) => {
    const hub = new InboundHub();
    const adapter = new HerdrLocalChannelAdapter();
    hub.register(adapter);
    brain = new BrainEngine({ hub, store, modelProvider });
    const chatId = "active-close";
    const opened = await threads.openThread({ chat_id: chatId });
    const delivered: (string | null)[] = [];
    const unsubscribe = adapter.subscribe(({ event }) => {
      if (event.kind === "turn_done") delivered.push(event.turn_id);
    });
    try {
      const active = brain.enqueueTurn({ chat_id: chatId, client_msg_id: "active", text: "active message" });
      const queued = brain.enqueueTurn({ chat_id: chatId, client_msg_id: "pending", text: "queued message" });
      const persisted = (["queued", "running", "needs_you"] as const).map((status) => {
        const { turn } = store.submitTurn({ chat_id: chatId, client_msg_id: status, user_text: status });
        return store.updateTurnStatus(turn.turn_id, status);
      });
      const unrelated = store.submitTurn({ chat_id: "other", client_msg_id: "other", user_text: "other" }).turn;
      const signal = await entered.promise;
      expect(store.getTurn(active.turn.turn_id)?.status).toBe("running");
      expect(store.getTurn(queued.turn.turn_id)?.status).toBe("queued");
      expect(await threads.closeThread({ chat_id: chatId })).toEqual({ ok: true, chat_id: chatId, stopped: true, archived: true });
      expect(signal?.aborted).toBe(true);
      expect(kills).toEqual([opened.terminal_name!]);
      expect((await active.done).status).toBe("interrupted");
      expect((await queued.done).status).toBe("interrupted");
      expect(store.getTurn(unrelated.turn_id)?.status).toBe("queued");

      release.resolve();
      await Bun.sleep(0);
      const turnIds = [active.turn, queued.turn, ...persisted].map(({ turn_id }) => turn_id).sort();
      const events = store.listEventsAfter(chatId, 0);
      const done = events.filter(({ kind }) => kind === "turn_done");
      expect(done.map(({ turn_id }) => turn_id).sort()).toEqual(turnIds);
      expect(done.every(({ payload }) => payload.status === "interrupted")).toBe(true);
      expect(delivered.sort()).toEqual(turnIds);
      expect(events.some(({ kind }) => kind === "delta")).toBe(false);
      for (const id of turnIds) {
        const interrupted = store.getTurn(id);
        expect(interrupted?.status).toBe("interrupted");
        expect(typeof interrupted?.completed_at).toBe("number");
      }
      expect(typeof store.getChat(chatId)?.archived_at).toBe("number");
    } finally {
      release.resolve();
      unsubscribe();
    }
  }, { onBeforeStopSession: (chatId) => brain.abortChat(chatId) });
});

test("unarchives for new messages in both stores and preserves the archive on replay and background events", async () => {
  await withThreads(async ({ db, store, threads }) => {
    const chatId = "resume-message";
    const input = { chat_id: chatId, client_msg_id: "old", user_text: "first message" };
    const ledger = new ChatLedger(db);
    const original = store.submitTurn(input);
    await threads.closeThread({ chat_id: chatId });
    const archivedAt = store.getChat(chatId)?.archived_at;
    expect(typeof archivedAt).toBe("number");

    store.ensureChat({ chat_id: chatId, scope_repo: "refreshed" });
    store.appendEvent({ chat_id: chatId, kind: "system_notice", payload: { text: "background event" } });
    ledger.appendEvent({ chatId, kind: "worker_card", payload: { text: "worker finished" } });
    const replay = store.submitTurn(input);
    expect(replay.duplicate).toBe(true);
    expect(replay.turn.turn_id).toBe(original.turn.turn_id);
    expect(ledger.submitTurn({ chatId, clientMsgId: input.client_msg_id, userText: input.user_text })).toBe(original.turn.turn_id);
    expect(store.getChat(chatId)?.archived_at).toBe(archivedAt);

    expect(store.submitTurn({ ...input, client_msg_id: "new-from-store" }).duplicate).toBe(false);
    expect(store.getChat(chatId)?.archived_at).toBeNull();
    await threads.closeThread({ chat_id: chatId });
    expect(typeof store.getChat(chatId)?.archived_at).toBe("number");
    ledger.submitTurn({ chatId, clientMsgId: "new-from-ledger", userText: "new message" });
    expect(store.getChat(chatId)?.archived_at).toBeNull();
  });
});

test("serializes close behind a starting terminal and reopens the archived thread with its original session and history", async () => {
  await withThreads(async ({ store, threads, launches, kills, terminals, waitForLaunch }) => {
    const chatId = "open-close-open";
    const { turn } = store.submitTurn({ chat_id: chatId, client_msg_id: "old", user_text: "first message" });
    store.updateTurnStatus(turn.turn_id, "succeeded", { reply_md: "saved reply" });
    const gate = Promise.withResolvers<void>();
    waitForLaunch(gate.promise);
    const opening = threads.openThread({ chat_id: chatId });
    const closing = threads.closeThread({ chat_id: chatId });
    const reopening = threads.openThread({ chat_id: chatId });
    try {
      const deadline = Date.now() + 1_000;
      while (launches.length === 0 && Date.now() < deadline) await Bun.sleep(5);
      expect(launches).toHaveLength(1);
      expect(kills).toHaveLength(0);
      expect(store.getChat(chatId)?.archived_at).toBeNull();
    } finally { gate.resolve(); }

    const [opened, closed, reopened] = await Promise.all([opening, closing, reopening]);
    expect(closed).toEqual({ ok: true, chat_id: chatId, stopped: true, archived: true });
    expect(kills).toEqual([opened.terminal_name!]);
    expect(launches).toHaveLength(2);
    const { session_id, status, reused } = reopened;
    expect({ session_id, status, reused }).toEqual({ session_id: opened.session_id, status: "running", reused: false });
    expect(reopened.terminal_id).not.toBe(opened.terminal_id);
    expect(terminals.get(reopened.terminal_id!)?.state).toBe("live");
    expect(store.getChat(chatId)?.archived_at).toBeNull();
    expect(store.listTurns(chatId).map(({ turn_id, reply_md }) => ({ turn_id, reply_md })))
      .toEqual([{ turn_id: turn.turn_id, reply_md: "saved reply" }]);
  });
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
        expect(db.query("SELECT archived_at FROM chats WHERE chat_id = 'old'").get())
          .toEqual({ archived_at: attempt === 0 ? null : 100 });
        expect(db.query("SELECT * FROM bot_thread_sessions").get()).toEqual({
          chat_id: "old", bot_id: "qa", provider: "codex", model: "existing", effort: "", native_session_id: "legacy-id",
          terminal_id: "t1", terminal_name: "old-terminal", instance_id: "instance", host_id: "host", core_session_id: "core",
          status: "failed", last_error: "error", created_at: 3, updated_at: 4,
        });
        if (attempt === 0) {
          db.run("UPDATE chats SET archived_at = 100 WHERE chat_id = 'old'");
          continue;
        }
        for (const provider of ["auto", "gateway", "claude-carbon", "gemini"]) {
          expect(db.run("UPDATE bot_thread_sessions SET provider = ?", provider).changes).toBe(1);
        }
        expect(() => db.run("UPDATE bot_thread_sessions SET provider = 'unknown'")).toThrow(/CHECK/iu);
        expect(() => db.run("UPDATE bot_thread_sessions SET effort = 'invalid'")).toThrow(/CHECK/iu);
        db.run("DELETE FROM chats WHERE chat_id = 'old'");
        expect(db.query("SELECT * FROM bot_thread_sessions").get()).toBeNull();
      } finally { db.close(); }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("migrates a legacy chat table when SqliteChatStore owns schema initialization", () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE chats (chat_id TEXT PRIMARY KEY, channel TEXT NOT NULL, external_thread_id TEXT, "
      + "scope_space_id TEXT, scope_repo TEXT, frozen_memory_epoch INTEGER NOT NULL DEFAULT 1, "
      + "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(channel, external_thread_id)); "
      + "INSERT INTO chats (chat_id, channel, created_at, updated_at) VALUES ('old', 'herdr_local', 1, 2)");
    const store = new SqliteChatStore(db);
    const { archived_at, frozen_memory_epoch, created_at, updated_at } = store.getChat("old")!;
    expect({ archived_at, frozen_memory_epoch, created_at, updated_at })
      .toEqual({ archived_at: null, frozen_memory_epoch: 1, created_at: 1, updated_at: 2 });
    db.run("UPDATE chats SET archived_at = 100 WHERE chat_id = 'old'");
    expect(new SqliteChatStore(db).getChat("old")?.archived_at).toBe(100);
  } finally { db.close(); }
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

test("enforces chats.bot_id === bot_thread_sessions.bot_id and isolates per-bot .mcp.json env", async () => {
  const defaultsFor = new Map<string, string>();
  await withThreads(async ({ config, db, store, threads, launches }) => {
    const opened = await threads.openThread({ chat_id: "qa:isolated", bot_id: "qa" });
    expect(store.getChat("qa:isolated")?.bot_id).toBe("qa");
    expect(launches).toHaveLength(1);

    // Attempting to reopen qa:isolated as another bot MUST be rejected without clobbering qa's live session.
    const crossErr = await threads.openThread({ chat_id: "qa:isolated", bot_id: "ops" }).catch((err: unknown) => err);
    expect(crossErr instanceof ThreadBotMismatchError).toBe(true);
    expect(launches).toHaveLength(1);
    expect(db.query("SELECT bot_id, status, terminal_id FROM bot_thread_sessions WHERE chat_id = ?").get("qa:isolated"))
      .toEqual({ bot_id: "qa", status: "running", terminal_id: opened.terminal_id });

    // Pre-existing chat owned by 'ops': opening with wrong bot_id fails; omitting bot_id inherits 'ops' and writes ops .mcp.json.
    store.ensureChat({ chat_id: "ops-thread", bot_id: "ops" });
    const wrongOwner = await threads.openThread({ chat_id: "ops-thread", bot_id: "qa" }).catch((err: unknown) => err);
    expect(wrongOwner instanceof ThreadBotMismatchError).toBe(true);
    const opsOpened = await threads.openThread({ chat_id: "ops-thread" });
    const { bot_id, provider, model, effort } = opsOpened;
    expect({ bot_id, provider, model, effort }).toEqual({ bot_id: "ops", provider: "gemini", model: "gemini-pro", effort: "high" });
    expect(defaultsFor).toEqual(new Map([["qa:isolated", "qa"], ["ops-thread", "ops"]]));
    expect(db.query("SELECT provider, model, effort FROM bot_thread_sessions WHERE chat_id = ?").get("ops-thread"))
      .toEqual({ provider: "gemini", model: "gemini-pro", effort: "high" });
    const opsDir = join(config.configDir, "bots", "ops");
    expect(JSON.parse(readFileSync(join(opsDir, ".mcp.json"), "utf8")).mcpServers["herdr-bot"].env).toEqual({
      HERDR_BOT_ID: "ops",
      HERDR_BOT_DIR: opsDir,
      HERDR_BOT_CONFIG_DIR: config.configDir,
      HERDR_BOT_STATE_DIR: config.stateDir,
    });

    // Corrupted session row with bot_id diverging from chats.bot_id is rejected on open/reuse.
    db.run("UPDATE bot_thread_sessions SET bot_id = 'main' WHERE chat_id = 'ops-thread'");
    const corruptErr = await threads.openThread({ chat_id: "ops-thread" }).catch((err: unknown) => err);
    expect(corruptErr instanceof ThreadBotMismatchError).toBe(true);
  }, {
    defaultModel: (chatId, botId) => {
      defaultsFor.set(chatId, botId);
      return botId === "ops" ? { provider: "gemini", model: "gemini-pro", effort: "high" } : { provider: "claude", model: "sonnet" };
    },
  });
});

test("closeThread if_empty counts only user turns and stop/close only interrupts turn_kind='user'", async () => {
  await withThreads(async ({ db, store, threads }) => {
    // 1. Chat with only an active run_summary turn (no user turns): if_empty archives it without killing run_summary.
    const summaryOnlyChat = "summary-only";
    await threads.openThread({ chat_id: summaryOnlyChat });
    const summaryTurn = store.submitTurn({
      chat_id: summaryOnlyChat, client_msg_id: "run_summary:r1", user_text: "[run:r1 summary]", turn_kind: "run_summary",
    }).turn;
    store.updateTurnStatus(summaryTurn.turn_id, "running");

    const closeSummaryOnly = await threads.closeThread({ chat_id: summaryOnlyChat, archive: "if_empty" });
    expect(closeSummaryOnly).toEqual({ ok: true, chat_id: summaryOnlyChat, stopped: true, archived: true });
    expect(store.getTurn(summaryTurn.turn_id)?.status).toBe("running");

    // 2. Chat with both an unfinished user turn and an active run_summary turn: stopThread interrupts only user turns.
    const mixedChat = "mixed-turns";
    await threads.openThread({ chat_id: mixedChat });
    const userTurn = store.submitTurn({
      chat_id: mixedChat, client_msg_id: "u-1", user_text: "hello", turn_kind: "user",
    }).turn;
    store.updateTurnStatus(userTurn.turn_id, "running");
    const bgSummary = store.submitTurn({
      chat_id: mixedChat, client_msg_id: "run_summary:r2", user_text: "[run:r2 summary]", turn_kind: "run_summary",
    }).turn;

    await threads.stopThread({ chat_id: mixedChat });
    expect(store.getTurn(userTurn.turn_id)?.status).toBe("interrupted");
    expect(store.getTurn(bgSummary.turn_id)?.status).toBe("queued");

    // closeThread if_empty sees the user turn -> does NOT archive, and still does NOT interrupt bgSummary.
    const closeMixed = await threads.closeThread({ chat_id: mixedChat, archive: "if_empty" });
    expect(closeMixed).toEqual({ ok: true, chat_id: mixedChat, stopped: true, archived: false });
    expect(store.getTurn(bgSummary.turn_id)?.status).toBe("queued");
    expect(db.query<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM chat_events WHERE chat_id = ? AND turn_id = ? AND kind = 'turn_done'",
    ).get(mixedChat, userTurn.turn_id)?.cnt).toBe(1);
  });
});
