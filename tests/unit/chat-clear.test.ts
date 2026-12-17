import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainEngine } from "../../src/chat/brain.ts";
import { HerdrLocalChannelAdapter, InboundHub } from "../../src/chat/channel.ts";
import { InMemoryChatStore, SqliteChatStore, type ModelProvider, type ModelStreamRequest, type PromptFilesProvider } from "../../src/chat/contracts.ts";
import { ProviderRegistry } from "../../src/chat/model-providers.ts";
import { ChatServer } from "../../src/chat/server.ts";
import { openDatabase } from "../../src/core/db.ts";
import { BotRuntimeManager } from "../../src/daemon/bot-runtime-manager.ts";

test("clear refuses a running turn, preserves the ledger, and resets the frozen prefix and provider slot", async () => {
  const root = mkdtempSync(join(tmpdir(), "bot-clear-"));
  const db = openDatabase(":memory:");
  const store = new SqliteChatStore(db);
  const hub = new InboundHub();
  const localAdapter = new HerdrLocalChannelAdapter();
  hub.register(localAdapter);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const requests: ModelStreamRequest[] = [];
  const model: ModelProvider = {
    id: "deterministic",
    async *stream(request) {
      requests.push(request);
      if (request.userText === "old context") { started.resolve(); await release.promise; }
      yield { kind: "delta", text: request.userText === "old context" ? "old reply" : "background work complete" };
    },
  };
  const closedChats: string[] = [];
  class TrackingRegistry extends ProviderRegistry {
    override closeChat(chatId: string): void { closedChats.push(chatId); super.closeChat(chatId); }
  }
  let memory = "old frozen memory";
  const promptFiles: PromptFilesProvider = {
    async loadSoul() { return "test soul"; },
    async loadUserProfile() { return "test profile"; },
    async loadMemorySnapshot(epoch) { return { epoch, content: memory }; },
  };
  const brain = new BrainEngine({ db, store, hub, providerRegistry: new TrackingRegistry(undefined, { modelProvider: model }),
    promptFiles, memoryRecall: { async recall() {
      return Array.from({ length: 10 }, (_, n) => ({ episode_id: "episode-" + n, title: "T".repeat(800), summary: "内容".repeat(1600),
        verified_level: "verified" as const, md_path: "episodes/fixture-" + n + ".md" }));
    } } });
  const server = new ChatServer({ db, store, hub, localAdapter, brain, endpointPath: join(root, "endpoint.json") });

  try {
    const { port, token } = await server.start();
    const base = "http://127.0.0.1:" + port;
    const api = (path: string, body?: unknown) => fetch(base + path, {
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
    const submit = (id: string, text: string) => brain.enqueueTurn({ client_msg_id: id, text });
    const old = submit("old", "old context");
    await started.promise;
    const before = store.getChat("default")!;
    memory = "new frozen memory";
    const denied = await api("/v1/chat/clear", {});
    expect(denied.status).toBe(409);
    expect(await denied.json()).toEqual({ ok: false, error: "turn_in_progress" });
    expect(store.getChat("default")).toEqual(before);
    expect(closedChats).toEqual([]);
    expect((await brain.getFrozenPrefix("default")).content).toContain("old frozen memory");

    release.resolve();
    expect((await old.done).status).toBe("succeeded");
    const queued = store.submitTurn({ chat_id: "default", client_msg_id: "pending-summary",
      user_text: "internal prompt", turn_kind: "run_summary" }).turn;
    db.run(
      "INSERT INTO bot_runs(run_id, initiator_bot_id, origin_chat_id, origin_turn_id, origin_channel, objective, "
      + "delegation_depth, status, summary_turn_id, created_at, updated_at) "
      + "VALUES ('run', 'main', 'default', ?, 'herdr_local', 'finish background work', 0, 'synthesizing', ?, 1, 1)",
      old.turn.turn_id, queued.turn_id,
    );
    db.run("INSERT INTO bot_run_dispatches(dispatch_id, run_id, seq, target_kind, title, task_spec, status, created_at, updated_at) "
      + "VALUES ('dispatch','run',1,'worker','worker report','work','done',1,1)");
    const rowid = db.query<{ rowid: number }>("SELECT rowid FROM chat_turns WHERE turn_id = ?").get(queued.turn_id)!.rowid;
    const maxSeq = store.latestEventSeq("default");
    const cleared = await api("/v1/chat/clear", {});
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({ ok: true, chat_id: "default", context_epoch: 2, frozen_memory_epoch: 2,
      cleared_after_rowid: rowid, last_seq: maxSeq });
    expect(closedChats).toEqual(["default"]);
    const turnsUrl = "/v1/chat/turns?chat_id=default&limit=20";
    expect(await (await api(turnsUrl)).json()).toEqual({ ok: true, chat_id: "default", bot_id: "main", last_seq: maxSeq, turns: [] });
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(store.getTurn(old.turn.turn_id)?.reply_md).toBe("old reply");
    expect(db.query("SELECT origin_turn_id, summary_turn_id, status FROM bot_runs").get())
      .toEqual({ origin_turn_id: old.turn.turn_id, summary_turn_id: queued.turn_id, status: "synthesizing" });

    const summary = await brain.adoptQueuedTurn(queued.turn_id);
    expect(summary).toMatchObject({ status: "succeeded", turn_id: queued.turn_id });
    const sibling = store.submitTurn({ chat_id: "default", client_msg_id: "hidden-delegate", user_text: "delegate", turn_kind: "bot_delegate" }).turn;
    store.updateTurnStatus(sibling.turn_id, "succeeded", { reply_md: "delegate response" });
    expect((await submit("new", "continue after summary").done).status).toBe("succeeded");
    const latest = requests.at(-1)!;
    expect(latest.history).toEqual([{ role: "assistant", content: "[Run Summary] background work complete" }]);
    expect(latest.frozenPrefix).toContain("new frozen memory");
    expect(latest.frozenPrefix).not.toContain("old frozen memory");
    expect(latest.prefixHash).not.toBe(requests[0]!.prefixHash);
    expect(latest.contextEpoch).toBe(2);
    expect(latest.frozenMemoryEpoch).toBe(2);
    expect(latest.dynamicContext.length).toBeLessThanOrEqual(6000);
    expect(latest.dynamicContext.length).toBeGreaterThan(5900);
    expect(latest.dynamicContext).toContain("episodes/fixture-0.md");
    const snapshot = await (await api(turnsUrl)).json() as { turns: { turn_id: string }[] };
    expect(snapshot.turns.map((turn) => turn.turn_id)).toEqual([queued.turn_id, sibling.turn_id, latest.turnId]);

    store.ensureChat({ chat_id: "old-thread", scope_repo: "repo-a" });
    store.ensureChat({ chat_id: "active-thread", scope_repo: "repo-b" });
    store.ensureChat({ chat_id: "other:home", bot_id: "other" });
    db.run("UPDATE chats SET title = 'Old task', archived_at = 1 WHERE chat_id = 'old-thread'");
    const threads = async (all: number) => (await api("/v1/chat/threads?bot_id=main&include_archived=" + all)).json();
    const live = await threads(0) as { ok: boolean; bot_id: string; threads: { chat_id: string }[] };
    expect(live).toMatchObject({ ok: true, bot_id: "main", threads: [
      { chat_id: "default", is_home: true, context_epoch: 2, last_turn_preview: "continue after summary" },
      { chat_id: "active-thread", is_home: false, scope_repo: "repo-b", archived_at: null, last_turn_preview: null },
    ] });
    const all = await threads(1) as typeof live;
    expect(all.threads).toHaveLength(3);
    expect(all.threads.find((thread) => thread.chat_id === "old-thread")).toMatchObject({ title: "Old task", archived_at: 1 });
    expect((await api("/v1/chat/threads?include_archived=2")).status).toBe(400);
    expect((await fetch(base + "/v1/chat/clear", { method: "POST" })).status).toBe(401);
  } finally {
    release.resolve();
    await brain.closeAll();
    await server.stop();
    await hub.stopAll();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);

test("chat context routes validate the same IDs and resolve unregistered threads to main", async () => {
  const root = mkdtempSync(join(tmpdir(), "bot-chat-contract-"));
  const db = openDatabase(":memory:");
  const store = new SqliteChatStore(db);
  const hub = new InboundHub();
  const localAdapter = new HerdrLocalChannelAdapter();
  hub.register(localAdapter);
  const configDir = join(root, "config");
  const runtimes = new BotRuntimeManager({ db, store, hub, env: { HERDR_BOT_CONFIG_DIR: configDir,
    HERDR_BOT_STATE_DIR: join(root, "state"), HERDR_BOT_MODEL: "deterministic" } });
  mkdirSync(join(configDir, "bots", "review"));
  const server = new ChatServer({ db, store, hub, localAdapter, runtimes, endpointPath: join(root, "endpoint.json") });
  try {
    const { port, token } = await server.start();
    const api = (route: string, body?: string) => fetch("http://127.0.0.1:" + port + "/v1/chat/" + route, {
      headers: { Authorization: "Bearer " + token }, ...(body === undefined ? {} : { method: "POST", body }),
    });
    const checkError = async (response: Promise<Response>, status: number, error: string) => {
      const reply = await response;
      expect(reply.status).toBe(status);
      expect(await reply.json()).toEqual({ ok: false, error });
    };
    for (const id of ["", "a b", "a\tb", "a\u0085b", "a\u0000b", "a\u007fb", "a\u00a0b", "a".repeat(129)]) {
      const value = encodeURIComponent(id);
      await Promise.all([
        checkError(api("clear", JSON.stringify({ chat_id: id })), 400, "invalid_payload"),
        checkError(api("threads?chat_id=" + value), 400, "invalid_query"),
        checkError(api("turns?chat_id=" + value), 400, "invalid_query"),
      ]);
    }
    for (const limit of ["1e1", "01", "0", "+1", "1.0", "101", "1\n", " 1", "１", ""]) {
      await checkError(api("turns?chat_id=default&limit=" + encodeURIComponent(limit)), 400, "invalid_query");
    }
    await checkError(api("clear", '{"chat_id":3}'), 400, "invalid_payload");
    for (const body of ['{"chat_id":"a","chat_id":"b"}', '{"chat_id":null,"chat\\u005fid":"b"}']) {
      await checkError(api("clear", body), 400, "invalid_payload");
    }
    expect(store.getChat("b")).toBeNull();
    await checkError(api("turns?chat_id=default&chat_id=main"), 400, "invalid_query");
    await checkError(api("threads?include_archived=2"), 400, "invalid_query");

    const id = "review:unregistered";
    const history = await api("turns?chat_id=" + id + "&limit=100");
    expect(history.status).toBe(200);
    expect(await history.json()).toEqual({ ok: true, chat_id: id, bot_id: "main", last_seq: 0, turns: [] });
    expect(store.getChat(id)).toBeNull();
    const cleared = await api("clear", JSON.stringify({ chat_id: id, ignored: { chat_id: "nested" } }));
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ ok: true, chat_id: id, context_epoch: 2, frozen_memory_epoch: 2 });
    expect(store.getChat(id)?.bot_id).toBe("main");

    store.ensureChat({ chat_id: "orphan:home", bot_id: "orphan" });
    await checkError(api("clear", '{"chat_id":"orphan:home"}'), 404, "bot_not_found");
    const threads = await api("threads?bot_id=orphan");
    expect(threads.status).toBe(200);
    expect(await threads.json()).toMatchObject({ ok: true, bot_id: "orphan", threads: [{ chat_id: "orphan:home", is_home: true }] });
  } finally {
    await server.stop();
    await runtimes.closeAll();
    await hub.stopAll();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("both chat stores select a single canonical Home for main", () => {
  const db = openDatabase(":memory:");
  try {
    for (const store of [new InMemoryChatStore(), new SqliteChatStore(db)]) {
      store.ensureChat({ chat_id: "main" });
      expect(store.listChats("main")).toMatchObject([{ chat_id: "main", is_home: true }]);
      store.ensureChat({ chat_id: "default" });
      expect(store.listChats("main")).toMatchObject([{ chat_id: "default", is_home: true }, { chat_id: "main", is_home: false }]);
    }
  } finally { db.close(); }
});
