import { afterEach, describe, expect, it } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EndpointFileSchema,
  InMemoryChatStore,
  SqliteChatStore,
  type ChatStore,
  type MemoryRecallProvider,
  type MemorySnippet,
  type ModelProvider,
  type ModelStreamRequest,
  type PromptFilesProvider,
} from "../../src/chat/contracts.ts";
import { HerdrLocalChannelAdapter, InboundHub } from "../../src/chat/channel.ts";
import {
  BrainEngine,
  buildClaudePromptBody,
  DeterministicStreamModelProvider,
  FtsMemoryRecallProvider,
  ProviderRegistry,
} from "../../src/chat/brain.ts";
import { ChatServer, type ChatServerOptions } from "../../src/chat/server.ts";
import { ScopedBotTokens } from "../../src/core/bot-context.ts";
import { modelConfigSchema } from "../../src/core/config.ts";
import { openDatabase, saveEpisode } from "../../src/core/db.ts";

interface WsCollector {
  readonly ws: WebSocket;
  readonly messages: Array<Record<string, unknown>>;
  readonly closed: Promise<{ code: number; reason: string }>;
  waitFor(predicate: (msg: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  sendJson(payload: Record<string, unknown>): void;
  close(): void;
}

function connectWs(url: string): Promise<WsCollector> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: Array<Record<string, unknown>> = [];
    const waiters: Array<{ predicate: (m: Record<string, unknown>) => boolean; resolve: (m: Record<string, unknown>) => void }> = [];
    let resolveClosed!: (info: { code: number; reason: string }) => void;
    const closed = new Promise<{ code: number; reason: string }>((res) => { resolveClosed = res; });

    ws.addEventListener("message", (event) => {
      const parsed = JSON.parse(typeof event.data === "string" ? event.data : String(event.data)) as Record<string, unknown>;
      messages.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (w && w.predicate(parsed)) {
          waiters.splice(i, 1);
          w.resolve(parsed);
        }
      }
    });
    ws.addEventListener("close", (ev) => resolveClosed({ code: ev.code, reason: ev.reason }));
    ws.addEventListener("error", (err) => reject(err));
    ws.addEventListener("open", () => {
      resolve({
        ws,
        messages,
        closed,
        waitFor(predicate, timeoutMs = 4000) {
          const existing = messages.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error(`Timed out waiting for WS frame (${timeoutMs}ms)`)), timeoutMs);
            waiters.push({ predicate, resolve: (m) => { clearTimeout(timer); res(m); } });
          });
        },
        sendJson(payload) { ws.send(JSON.stringify(payload)); },
        close() { ws.close(); },
      });
    });
  });
}

describe("Stage 1 WS Stream & Brain Integration", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  function createHarness(options?: {
    memorySnippets?: readonly MemorySnippet[];
    memoryRecall?: MemoryRecallProvider;
    modelProvider?: ModelProvider;
    store?: ChatStore;
    db?: Database;
    timeoutMs?: number;
    chunkDelayMs?: number;
    dynamicFiles?: { soul: string; memory: string; user: string };
  } & Pick<ChatServerOptions, "botTokens" | "controlPlane" | "secrets">) {
    const tempDir = mkdtempSync(join(tmpdir(), "herdr-bot-ws-test-"));
    const endpointPath = join(tempDir, "endpoint.json");
    const store = options?.store ?? (options?.db ? new SqliteChatStore(options.db) : new InMemoryChatStore());
    const hub = new InboundHub();
    const localAdapter = new HerdrLocalChannelAdapter();
    hub.register(localAdapter);

    const files = options?.dynamicFiles ?? {
      soul: "# SOUL\nYou are Herdr Bot.",
      memory: "# MEMORY\n- Use strict Zod validation.",
      user: "# USER\nPrefer concise TypeScript.",
    };
    const promptFiles: PromptFilesProvider = {
      async loadSoul() { return files.soul; },
      async loadMemorySnapshot(epoch: number) { return { epoch, content: files.memory }; },
      async loadUserProfile() { return files.user; },
    };
    const recallProvider: MemoryRecallProvider = {
      async recall() { return options?.memorySnippets ?? []; },
    };
    const modelProvider = new DeterministicStreamModelProvider({
      chunkDelayMs: options?.chunkDelayMs ?? 5,
      responseBuilder: (req: ModelStreamRequest) => [
        `Echo: ${req.userText} `,
        `(refs=${req.contextRefs.length}, `,
        `memories=${req.recalledMemories.length})`,
      ],
    });
    const providerRegistry = new ProviderRegistry(modelConfigSchema.parse({ timeout_ms: options?.timeoutMs }), {
      modelProvider: options?.modelProvider ?? modelProvider,
    });
    const brain = new BrainEngine({
      store, hub, providerRegistry, promptFiles, memoryRecall: options?.memoryRecall ?? recallProvider,
    });
    const server = new ChatServer({
      store, hub, localAdapter, brain, db: options?.db, botDir: tempDir, memoryDir: tempDir, endpointPath, generation: 1,
      botTokens: options?.botTokens, controlPlane: options?.controlPlane, secrets: options?.secrets,
    });

    cleanups.push(async () => {
      await server.stop();
      await hub.stopAll();
      rmSync(tempDir, { recursive: true, force: true });
    });

    return { tempDir, endpointPath, store, hub, localAdapter, brain, server, modelProvider, files };
  }

  it("writes endpoint.json atomically with 0600 permissions and serves /v1/health", async () => {
    const { server, endpointPath } = createHarness();
    const info = await server.start();

    expect(statSync(endpointPath).mode & 0o777).toBe(0o600);
    const parsed = EndpointFileSchema.parse(JSON.parse(readFileSync(endpointPath, "utf8")));
    expect(parsed).toEqual({ port: info.port, token: info.token, pid: process.pid, generation: 1 });

    const res = await fetch(`http://127.0.0.1:${info.port}/v1/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.pid).toBe(process.pid);
  });

  it("rejects WebSocket connections that send a business frame before auth", async () => {
    const { server } = createHarness();
    const info = await server.start();
    const client = await connectWs(`ws://127.0.0.1:${info.port}/v1/ws`);
    client.sendJson({ type: "chat_send", chat_id: "chat-unauth", client_msg_id: "m-1", text: "no auth" });
    expect((await client.closed).code).toBe(4001);
  });

  it("requires human auth on the four native TUI routes", async () => {
    const botTokens = new ScopedBotTokens();
    const { server } = createHarness({ botTokens });
    const { port } = await server.start();
    const botToken = botTokens.issue({ botId: "main", chatId: "default", turnKind: "user" });
    const routes = [
      ["GET", "/v1/chat/turns?chat_id=default"], ["POST", "/v1/chat/ensure"],
      ["GET", "/v1/memory/recall?repo_slug=fixture"], ["POST", "/v1/worker/dispatch"],
    ];
    for (const [method, path] of routes) {
      const url = "http://127.0.0.1:" + port + path;
      expect((await fetch(url, { method })).status).toBe(401);
      expect((await fetch(url, { method, headers: { Authorization: "Bearer " + botToken } })).status).toBe(403);
    }
  });

  it("ensures chat ownership and returns the recent SQLite turn snapshot with its chat cursor", async () => {
    const db = openDatabase(":memory:");
    cleanups.push(() => db.close());
    const { server, store, brain } = createHarness({ db });
    const { port, token } = await server.start();
    const base = "http://127.0.0.1:" + port;
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    const ensure = (body: object) => fetch(base + "/v1/chat/ensure", { method: "POST", body: JSON.stringify(body), headers });
    const chat_id = "native-tui";
    const turnsUrl = base + "/v1/chat/turns?chat_id=" + chat_id;
    const initial = { ok: true, chat_id, bot_id: "main", last_seq: 0 };
    const create = await ensure({ chat_id, scope_repo: "fixture" });
    expect(create.status).toBe(200);
    expect(await create.json()).toEqual(initial);
    const created = store.getChat(chat_id);
    expect(created).toMatchObject({ bot_id: "main", scope_repo: "fixture" });
    expect(await (await ensure({ chat_id })).json()).toEqual(initial);
    expect(store.getChat(chat_id)).toEqual(created);
    expect((await ensure({ chat_id, bot_id: "other" })).status).toBe(409);
    expect((await ensure({ chat_id: "unknown", bot_id: "other" })).status).toBe(404);
    expect(store.getChat("unknown")).toBeNull();
    expect(await (await fetch(turnsUrl, { headers })).json()).toEqual({ ...initial, turns: [] });

    const turns = [];
    for (let n = 1; n <= 7; n++) {
      turns.push(await brain.runTurn({ chat_id, client_msg_id: "message-" + n, text: "Turn " + n }));
    }
    const lastSeq = store.listEventsAfter(chat_id, 0).at(-1)!.seq;
    const unrelated = store.appendEvent({ chat_id: "another-chat", kind: "system_notice", payload: { text: "unrelated" } });
    expect(unrelated.seq).toBeGreaterThan(lastSeq);
    const result = await fetch(turnsUrl, { headers });
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ ...initial, last_seq: lastSeq, turns: turns.slice(-6).map(({ client_msg_id: _, ...turn }) => turn) });
    expect(await (await ensure({ chat_id, bot_id: "main" })).json()).toEqual({ ...initial, last_seq: lastSeq });
    expect((await fetch(turnsUrl + "&limit=0", { headers })).status).toBe(400);
  });

  it("returns repo pitfalls and redacted memory search results and forwards worker dispatch to the control plane", async () => {
    const db = openDatabase(":memory:");
    cleanups.push(() => db.close());
    const secret = "fixture-secret-value";
    const dispatches: unknown[] = [];
    const worker = { work_id: "work-fixture", terminal_id: "t-fixture", branch: "bot/fixture", worktree_path: "/tmp/fixture" };
    const { server, tempDir } = createHarness({ db, secrets: [secret], controlPlane: {
      async dispatchWorker(input) { dispatches.push(input); return worker; },
    } });
    for (const repo_slug of ["fixture", "unrelated"]) {
      saveEpisode(db, {
        episode_id: repo_slug, host_id: "local", space_id: "space", repo_slug, harness: "claude",
        title: "SQLite WAL " + secret, goal: "", summary_md: "Enable WAL " + secret, pitfalls_md: "Avoid locks " + secret,
        verified_level: "pitfall", user_corrections_json: JSON.stringify(["Use WAL " + secret]), git_commits_json: null,
        md_path: "episodes/wal.md", deleted_at: null, created_at: Date.now(),
      });
    }
    const { port, token } = await server.start();
    const base = "http://127.0.0.1:" + port;
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    const recall = await fetch(base + "/v1/memory/recall?repo_slug=fixture&query=SQLite&limit=8", { headers });
    expect(recall.status).toBe(200);
    const text = await recall.text();
    expect(text).not.toContain(secret);
    const data = JSON.parse(text);
    expect(data).toMatchObject({ ok: true, repo_slug: "fixture", user_corrections: ["Use WAL [REDACTED]"] });
    expect(data.pitfalls).toHaveLength(1);
    expect(data.pitfalls[0]).toMatchObject({ episode_id: "fixture", pitfalls_md: "Avoid locks [REDACTED]" });
    expect(data.episodes.map(({ episode_id, summary_md }: { episode_id: string; summary_md: string }) => [episode_id, summary_md]).sort())
      .toEqual([["fixture", "Enable WAL [REDACTED]"], ["unrelated", "Enable WAL [REDACTED]"]]);
    expect((await fetch(base + "/v1/memory/recall?repo_slug=fixture&bot_id=other", { headers })).status).toBe(404);

    const task = { chat_id: "native-tui", repo_path: tempDir, task_spec: "Inspect fixture", title: "Fixture" };
    const dispatch = (body: object) => fetch(base + "/v1/worker/dispatch", { method: "POST", body: JSON.stringify(body), headers });
    const result = await dispatch(task);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ ok: true, ...worker });
    expect((await dispatch({ ...task, repo_path: "relative" })).status).toBe(400);
    expect((await dispatch({ repo_path: tempDir, task_spec: "missing chat" })).status).toBe(400);
    expect(dispatches).toEqual([{ ...task, agent: "codex" }]);
  });

  it("closes on a dropped send without advancing lastSentSeq and replays from the consumed cursor", async () => {
    const { server, store } = createHarness();
    const { port, token } = await server.start();
    const chat_id = "send-failure";
    const events = ["first", "dropped", "next"].map((text) =>
      store.appendEvent({ chat_id, kind: "system_notice", payload: { text } }));
    const wire: Array<Record<string, unknown>> = [];
    const closes: Array<{ code?: number; reason?: string }> = [];
    const ws = {
      data: { authenticated: false, lastSentSeq: 0, authTimer: null },
      readyState: 1,
      send(data: string) {
        const frame = JSON.parse(data);
        if (frame.seq === events[1]!.seq) return 0;
        wire.push(frame);
        return 1;
      },
      close(code?: number, reason?: string) { closes.push({ code, reason }); },
    };
    server["handleWsOpen"](ws);
    await server["handleWsMessage"](ws, JSON.stringify({ type: "auth", token, chat_id, after_seq: 0 }));
    const consumed = events[0]!.seq;
    expect(ws.data.lastSentSeq).toBe(consumed);
    expect(wire.map(({ type, seq }) => [type, seq])).toEqual([["auth_ok", undefined], ["event", consumed]]);
    expect(closes).toEqual([{ code: 1011, reason: "send_failed" }]);

    const replacement = await connectWs("ws://127.0.0.1:" + port + "/v1/ws");
    cleanups.push(() => replacement.close());
    replacement.sendJson({ type: "auth", token, chat_id, after_seq: consumed });
    await replacement.waitFor((msg) => msg.seq === events[2]!.seq);
    expect(replacement.messages.filter(({ type }) => type === "event").map(({ seq }) => seq))
      .toEqual(events.slice(1).map(({ seq }) => seq));
  });

  it("rejects WebSocket connections with an invalid first-frame token", async () => {
    const { server } = createHarness();
    const info = await server.start();
    const client = await connectWs(`ws://127.0.0.1:${info.port}/v1/ws`);
    client.sendJson({ type: "auth", token: "invalid-token-0000000000", chat_id: "chat-bad", after_seq: 0 });
    expect((await client.closed).code).toBe(4001);
  });

  it("streams user_msg, delta chunks, and turn_done in strict ascending seq order after auth", async () => {
    const { server, modelProvider } = createHarness();
    const info = await server.start();
    const client = await connectWs(`ws://127.0.0.1:${info.port}/v1/ws`);
    client.sendJson({ type: "auth", token: info.token, chat_id: "chat-stream", after_seq: 0 });
    expect((await client.waitFor((m) => m.type === "auth_ok")).type).toBe("auth_ok");

    const sendRes = await fetch(`http://127.0.0.1:${info.port}/v1/chat/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${info.token}` },
      body: JSON.stringify({ chat_id: "chat-stream", client_msg_id: "msg-1", text: "ping brain",
        provider: "deterministic", model: "http-model", effort: "medium" }),
    });
    expect(sendRes.status).toBe(202);
    await client.waitFor((m) => m.type === "event" && m.kind === "turn_done");

    const events = client.messages.filter((m) => m.type === "event");
    expect(events[0]?.kind).toBe("user_msg");
    expect(events[0]?.payload).toEqual({
      client_msg_id: "msg-1", text: "ping brain", context_refs: [], requested_provider: "deterministic", requested_model: "http-model",
      requested_effort: "medium",
    });
    expect(modelProvider.capturedRequests[0]?.model).toBe("http-model");
    expect(modelProvider.capturedRequests[0]?.effort).toBe("medium");
    expect(events[1]?.payload).toEqual({ status: "running", phase: "recalling", provider: "deterministic", model: "http-model" });
    expect(events.filter((e) => e.kind === "delta").length).toBeGreaterThanOrEqual(2);
    expect(events[events.length - 1]?.kind).toBe("turn_done");

    const seqs = events.map((e) => Number(e.seq));
    for (let i = 1; i < seqs.length; i += 1) expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
    const combined = events
      .filter((e) => e.kind === "delta")
      .map((e) => String((e.payload as Record<string, unknown>).text))
      .join("");
    expect(combined).toContain("Echo: ping brain");
    client.close();
  });

  it("streams and replays redacted thinking batches with phase and recall metadata", async () => {
    const db = openDatabase(":memory:");
    cleanups.push(() => db.close());
    const releaseReply = Promise.withResolvers<void>();
    const { server, brain, store } = createHarness({
      store: new SqliteChatStore(db, { secrets: ["fixture-secret"] }),
      memorySnippets: [{ episode_id: "ep-1", title: "Cached note", summary: "A note", verified_level: "verified", md_path: "episodes/ep-1.md" }],
      modelProvider: {
        id: "deterministic",
        async *stream() {
          yield { kind: "meta", provider: "deterministic", model: "runtime-initial" };
          yield { kind: "meta", provider: "deterministic", model: "runtime-initial" };
          yield { kind: "delta", text: "" };
          yield { kind: "thinking_delta", text: "核对 fixture-" };
          yield { kind: "thinking_delta", text: "secret" };
          await releaseReply.promise;
          yield { kind: "meta", provider: "deterministic", model: "runtime-final" };
          yield { kind: "thinking_delta", text: " 完成" };
          yield { kind: "delta", text: "正文" };
        },
      },
    });
    const chatId = "chat-thinking";
    const info = await server.start();
    const wsUrl = `ws://127.0.0.1:${info.port}/v1/ws`;
    const client = await connectWs(wsUrl);
    cleanups.push(() => client.close());
    client.sendJson({ type: "auth", token: info.token, chat_id: chatId });
    await client.waitFor((m) => m.type === "auth_ok");

    const queued = brain.enqueueTurn({ chat_id: chatId, client_msg_id: "think", text: "think first", model: "requested" });
    try {
      // The model is still blocked here. The timer must publish the merged batch independently.
      const firstBatch = await client.waitFor((m) => m.kind === "thinking_delta");
      expect(firstBatch.payload).toEqual({ text: "核对 [REDACTED]", index: 0 });
      releaseReply.resolve();
      const done = await client.waitFor((m) => m.kind === "turn_done");
      const donePayload = done.payload as Record<string, unknown>;
      expect(typeof donePayload.thinking_ms).toBe("number");
      expect(Number(donePayload.thinking_ms)).toBeGreaterThanOrEqual(0);
      expect(donePayload.status).toBe("succeeded");
      expect(donePayload.provider).toBe("deterministic");
      expect(donePayload.model).toBe("runtime-final");
      expect(donePayload.recalled_count).toBe(1);
      expect(donePayload.thinking_md).toBe("核对 [REDACTED] 完成");
      expect(donePayload.reply_md).toBe("正文");
      expect((await queued.done).reply_md).toBe("正文");

      const events = client.messages.filter((m) => m.type === "event");
      expect(events.map(({ kind }) => kind)).toEqual([
        "user_msg", "turn_status", "turn_status", "turn_status", "turn_status", "thinking_delta",
        "turn_status", "thinking_delta", "turn_status", "delta", "turn_done",
      ]);
      const running = { status: "running", provider: "deterministic" };
      const stateless = { ...running, session_state: "stateless", session_reused: false, recalled_count: 1 };
      expect(events.filter(({ kind }) => kind === "turn_status").map(({ payload }) => payload)).toEqual([
        { ...running, phase: "recalling", model: "requested" },
        { ...stateless, phase: "starting", model: "requested" },
        { ...stateless, phase: "starting", model: "runtime-initial" },
        { ...stateless, phase: "thinking", model: "runtime-initial" },
        { ...stateless, phase: "thinking", model: "runtime-final" },
        { ...stateless, phase: "streaming", model: "runtime-final", thinking_ms: donePayload.thinking_ms },
      ]);
      expect(events[7]?.payload).toEqual({ text: " 完成", index: 1 });
      expect(events[9]?.payload).toEqual({ text: "正文", index: 0 });
      expect(JSON.stringify(store.listEventsAfter(chatId, 0))).not.toContain("fixture-secret");

      client.close();
      await client.closed;
      const resumed = await connectWs(wsUrl);
      cleanups.push(() => resumed.close());
      const afterSeq = Number(firstBatch.seq);
      resumed.sendJson({ type: "auth", token: info.token, chat_id: chatId, after_seq: afterSeq });
      await resumed.waitFor((m) => m.kind === "turn_done");
      expect(resumed.messages.filter((m) => m.type === "event")).toEqual(events.filter((m) => Number(m.seq) > afterSeq));
    } finally {
      releaseReply.resolve();
      brain.cancelTurn(chatId, queued.turn.turn_id);
      await queued.done;
    }
  });

  it("replays exact missed events with zero duplicates and zero gaps after reconnect using after_seq", async () => {
    const { server, brain } = createHarness();
    const info = await server.start();

    const client1 = await connectWs(`ws://127.0.0.1:${info.port}/v1/ws`);
    client1.sendJson({ type: "auth", token: info.token, chat_id: "chat-resume", after_seq: 0 });
    await client1.waitFor((m) => m.type === "auth_ok");

    await brain.runTurn({ chat_id: "chat-resume", client_msg_id: "turn-1", text: "first turn" });
    await client1.waitFor((m) => m.type === "event" && m.kind === "turn_done");
    const firstBatch = client1.messages.filter((m) => m.type === "event");
    const lastSeenSeq = Number(firstBatch[firstBatch.length - 1]!.seq);
    client1.close();
    await client1.closed;

    await brain.runTurn({ chat_id: "chat-resume", client_msg_id: "turn-2", text: "offline turn" });

    const client2 = await connectWs(`ws://127.0.0.1:${info.port}/v1/ws`);
    client2.sendJson({ type: "auth", token: info.token, chat_id: "chat-resume", after_seq: lastSeenSeq });
    await client2.waitFor((m) => m.type === "auth_ok");
    await client2.waitFor((m) => m.type === "event" && m.kind === "turn_done");

    const replayedSeqs = client2.messages.filter((m) => m.type === "event").map((e) => Number(e.seq));
    expect(replayedSeqs[0]).toBe(lastSeenSeq + 1);
    expect(new Set(replayedSeqs).size).toBe(replayedSeqs.length);
    for (let i = 1; i < replayedSeqs.length; i += 1) expect(replayedSeqs[i]).toBe(replayedSeqs[i - 1]! + 1);

    const afterReplaySeq = replayedSeqs[replayedSeqs.length - 1]!;
    await brain.runTurn({ chat_id: "chat-resume", client_msg_id: "turn-3", text: "live after resume" });
    await client2.waitFor((m) => m.type === "event" && m.kind === "turn_done" && Number(m.seq) > afterReplaySeq);

    const allSeqs = client2.messages.filter((m) => m.type === "event").map((e) => Number(e.seq));
    expect(new Set(allSeqs).size).toBe(allSeqs.length);
    for (let i = 1; i < allSeqs.length; i += 1) expect(allSeqs[i]).toBe(allSeqs[i - 1]! + 1);
    client2.close();
  });

  it("returns to thinking after streamed text and waits for all running tools before resuming thinking", async () => {
    const waiting = Promise.withResolvers<void>();
    const { server, brain } = createHarness({ modelProvider: {
      id: "deterministic",
      async *stream() {
        yield { kind: "delta", text: "先检查。" };
        yield { kind: "thinking_delta", text: "准备" };
        yield { kind: "tool_event", payload: { tool: "Read", state: "running" } };
        yield { kind: "tool_event", payload: { tool: "Read", state: "running" } };
        yield { kind: "tool_event", payload: { id: "grep", tool: "Grep", state: "running" } };
        yield { kind: "tool_event", payload: { id: "grep", tool: "Grep", state: "error" } };
        yield { kind: "tool_event", payload: { tool: "Read", state: "done" } };
        yield { kind: "tool_event", payload: { tool: "Read", state: "done" } };
        await waiting.promise;
        yield { kind: "delta", text: "已完成。" };
        yield { kind: "thinking_delta", text: "收尾" };
      },
    } });
    const { port, token } = await server.start();
    const client = await connectWs("ws://127.0.0.1:" + port + "/v1/ws");
    cleanups.push(() => client.close());
    const chatId = "interleaved";
    client.sendJson({ type: "auth", token, chat_id: chatId });
    await client.waitFor((frame) => frame.type === "auth_ok");
    const queued = brain.enqueueTurn({ chat_id: chatId, client_msg_id: "first", text: "Check tools" });
    const phase = (m: Record<string, unknown>) => (m.payload as Record<string, unknown> | undefined)?.phase;
    try {
      const interleaved = await client.waitFor((m) => m.kind === "turn_status" && phase(m) === "thinking");
      await client.waitFor((m) => m.kind === "turn_status" && phase(m) === "thinking" && Number(m.seq) > Number(interleaved.seq));
      const events = client.messages.filter((m) => m.type === "event");
      expect(events.map((m) => m.kind === "turn_status" ? phase(m) : m.kind)).toEqual([
        "user_msg", "recalling", "starting", "streaming", "delta", "thinking", "thinking_delta", "tool",
        "tool_event", "tool_event", "tool_event", "tool_event", "tool_event", "tool_event", "thinking",
      ]);
      const completion = events.at(-2)?.payload as Record<string, unknown>;
      expect(completion).toEqual({ tool: "Read", state: "done" });
      waiting.resolve();
      const done = await client.waitFor((m) => m.kind === "turn_done");
      const donePayload = done.payload as Record<string, unknown>;
      expect(donePayload.reply_md).toBe("先检查。已完成。");
      expect(donePayload.thinking_md).toBe("准备收尾");
      expect(client.messages.slice(-5).map((m) => m.kind === "turn_status" ? phase(m) : m.kind))
        .toEqual(["streaming", "delta", "thinking", "thinking_delta", "turn_done"]);
      const timings = client.messages.filter((m) => m.kind === "turn_status")
        .flatMap((m) => (m.payload as Record<string, unknown>).thinking_ms ?? []);
      expect(timings).toEqual([donePayload.thinking_ms]);
    } finally {
      waiting.resolve();
      await queued.done;
    }
  });

  it("syncs the saved model on subscribe and broadcasts its selection once per chat except the source", async () => {
    const db = openDatabase(":memory:");
    cleanups.push(() => db.close());
    const { server, store, tempDir } = createHarness({ db });
    const { port, token } = await server.start();
    const wsUrl = "ws://127.0.0.1:" + port + "/v1/ws";
    for (const chatId of ["source", "both", "running-only"]) {
      store.ensureChat({ chat_id: chatId });
      db.run("INSERT INTO bot_thread_sessions (chat_id, provider, model, native_session_id, status, created_at, updated_at)"
        + " VALUES (?, 'claude', '', ?, 'running', 1, 1)", chatId, chatId);
    }
    const ids = ["source", "both", "both", "ws-only"];
    const clients = await Promise.all(ids.map(() => connectWs(wsUrl)));
    const [source, primary, duplicate, wsOnly] = clients;
    for (const [index, client] of clients.entries()) {
      cleanups.push(() => client.close());
      client.sendJson({ type: "auth", token, chat_id: ids[index] });
    }
    await Promise.all(clients.map((client) => client.waitFor((m) => m.type === "auth_ok")));
    const active = { provider: "gateway", model: "saved", effort: "medium" };
    const saved = await fetch("http://127.0.0.1:" + port + "/v1/models/select", {
      method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ ...active, source_chat_id: "source" }),
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({
      ok: true, bot_id: "main", active,
      effective_effort: { requested: "medium", applied: "medium", supported: true, note: null },
    });
    const [first, second, other] = await Promise.all([primary!, duplicate!, wsOnly!].map((client) =>
      client.waitFor((m) => m.kind === "system_notice")));
    const payload = { text: "已切换引擎为 gateway · saved · medium", ...active };
    expect(first?.payload).toEqual(payload);
    expect(second).toEqual(first!);
    expect(other?.payload).toEqual(payload);
    expect(source!.messages.filter((m) => m.kind === "system_notice")).toEqual([]);
    for (const chatId of ["both", "running-only", "ws-only"]) {
      expect(store.listEventsAfter(chatId, 0).map((event) => event.payload)).toEqual([payload]);
    }
    expect(store.listEventsAfter("source", 0)).toEqual([]);
    expect(Bun.TOML.parse(readFileSync(join(tempDir, "bot.toml"), "utf8"))).toEqual({
      model: { ...active, by_agent: { auto: "", gateway: "saved" } },
    });

    const reconnected = await connectWs(wsUrl);
    cleanups.push(() => reconnected.close());
    reconnected.sendJson({ type: "auth", token, chat_id: "source" });
    expect(await reconnected.waitFor((m) => m.type === "auth_ok")).toEqual({
      type: "auth_ok", chat_id: "source", after_seq: 0, active_model: active,
    });
    reconnected.sendJson({ type: "subscribe", chat_id: "both", after_seq: first?.seq });
    expect(await reconnected.waitFor((m) => m.type === "subscribed")).toEqual({
      type: "subscribed", chat_id: "both", after_seq: first?.seq, active_model: active,
    });
  });

  it("switches chat on the same WebSocket and paginates >1000 missed events without gaps", async () => {
    const { server, store, brain } = createHarness();
    const info = await server.start();
    const chatId = "chat-large-replay";
    store.ensureChat({ chat_id: chatId });

    // Seed 5 initial events already seen by client, then 1,150 offline events (>1000 single-page cap)
    for (let i = 0; i < 5; i += 1) {
      store.appendEvent({ chat_id: chatId, turn_id: "t0", kind: "delta", payload: { text: `pre-${i}`, index: i } });
    }
    const afterSeq = 5;
    const offlineCount = 1150;
    for (let i = 0; i < offlineCount; i += 1) {
      store.appendEvent({
        chat_id: chatId,
        turn_id: "t-big",
        kind: i === offlineCount - 1 ? "turn_done" : "delta",
        payload: i === offlineCount - 1 ? { status: "succeeded", reply_md: "done" } : { text: `d-${i}`, index: i },
      });
    }

    const client = await connectWs(`ws://127.0.0.1:${info.port}/v1/ws`);
    client.sendJson({ type: "auth", token: info.token, chat_id: "previous-chat" });
    await client.waitFor((m) => m.type === "auth_ok");
    client.sendJson({ type: "subscribe", chat_id: chatId, after_seq: afterSeq });
    expect(await client.waitFor((m) => m.type === "subscribed")).toEqual({
      type: "subscribed", chat_id: chatId, after_seq: afterSeq, active_model: { provider: "deterministic", model: "", effort: "" },
    });
    await client.waitFor((m) => m.type === "event" && m.turn_id === "t-big" && m.kind === "turn_done");

    const events = client.messages.filter((m) => m.type === "event");
    expect(events).toHaveLength(offlineCount);
    const seqs = events.map((e) => Number(e.seq));
    expect(seqs[0]).toBe(afterSeq + 1);
    expect(seqs[seqs.length - 1]).toBe(afterSeq + offlineCount);
    expect(new Set(seqs).size).toBe(offlineCount);
    for (let i = 1; i < seqs.length; i += 1) expect(seqs[i]).toBe(seqs[i - 1]! + 1);
    await brain.runTurn({ chat_id: "previous-chat", client_msg_id: "filtered", text: "old subscription" });
    const live = await brain.runTurn({ chat_id: chatId, client_msg_id: "live", text: "new subscription" });
    await client.waitFor((m) => m.type === "event" && m.turn_id === live.turn_id && m.kind === "turn_done");
    expect(client.messages.filter((m) => m.type === "event").every((m) => m.chat_id === chatId)).toBe(true);
    expect(client.ws.readyState).toBe(WebSocket.OPEN);
    client.close();
  });

  it("delivers echo and result for chat_send targeting a different chat than the current subscription", async () => {
    const { server, modelProvider } = createHarness();
    const info = await server.start();
    const client = await connectWs(`ws://127.0.0.1:${info.port}/v1/ws`);
    client.sendJson({ type: "auth", token: info.token, chat_id: "previous-chat" });
    await client.waitFor((m) => m.type === "auth_ok");
    client.sendJson({ type: "chat_send", chat_id: "other-chat", client_msg_id: "other", text: "new chat",
      provider: "deterministic", model: "ws-model", effort: "xhigh" });
    const ack = await client.waitFor((m) => m.type === "ack");
    expect(ack.duplicate).toBe(false);
    const echo = await client.waitFor((m) => m.kind === "user_msg" && m.turn_id === ack.turn_id);
    expect(echo.chat_id).toBe("other-chat");
    expect(echo.payload).toEqual({
      client_msg_id: "other", text: "new chat", context_refs: [], requested_provider: "deterministic", requested_model: "ws-model",
      requested_effort: "xhigh",
    });
    const done = await client.waitFor((m) => m.kind === "turn_done" && m.turn_id === ack.turn_id);
    expect((done.payload as Record<string, unknown>).status).toBe("succeeded");
    expect(modelProvider.capturedRequests[0]?.model).toBe("ws-model");
    expect(modelProvider.capturedRequests[0]?.effort).toBe("xhigh");
    client.close();
  });

  it("echoes queued messages immediately and releases the queue when WS cancels a turn stuck in recall", async () => {
    const recallGate = Promise.withResolvers<readonly MemorySnippet[]>();
    let recalls = 0;
    const db = openDatabase(":memory:");
    cleanups.push(() => db.close());
    const { server, store, brain, modelProvider } = createHarness({
      store: new SqliteChatStore(db),
      memoryRecall: { async recall() { recalls += 1; return recalls === 1 ? recallGate.promise : []; } },
    });
    const info = await server.start();
    const chatId = "chat-queue";
    const client = await connectWs(`ws://127.0.0.1:${info.port}/v1/ws`);
    client.sendJson({ type: "auth", token: info.token, chat_id: chatId });
    await client.waitFor((m) => m.type === "auth_ok");
    const first = brain.enqueueTurn({ chat_id: chatId, client_msg_id: "first", text: "blocked recall" });
    try {
      const nextInput = { chat_id: chatId, client_msg_id: "next", text: "queued message" };
      const next = brain.enqueueTurn(nextInput);
      expect(brain.enqueueTurn(nextInput).duplicate).toBe(true);
      expect(store.listEventsAfter(chatId, 0).map(({ kind, turn_id }) => [kind, turn_id])).toEqual([
        ["user_msg", first.turn.turn_id], ["user_msg", next.turn.turn_id],
      ]);
      await client.waitFor((m) => m.kind === "user_msg" && m.turn_id === next.turn.turn_id);
      await client.waitFor((m) => m.kind === "turn_status" && m.turn_id === first.turn.turn_id);
      expect(recalls).toBe(1);
      expect(store.getTurn(next.turn.turn_id)?.status).toBe("queued");

      client.sendJson({ type: "chat_cancel", turn_id: first.turn.turn_id });
      expect(await client.waitFor((m) => m.type === "chat_cancel_ok")).toEqual({
        type: "chat_cancel_ok", chat_id: chatId, turn_id: first.turn.turn_id, cancelled: true,
      });
      expect((await first.done).status).toBe("interrupted");
      expect((await next.done).status).toBe("succeeded");
      const terminal = await client.waitFor((m) => m.kind === "turn_done" && m.turn_id === first.turn.turn_id);
      const payload = terminal.payload as Record<string, unknown>;
      expect(payload.status).toBe("interrupted");
      expect(payload.error).toBe("Turn cancelled");
      expect(payload.provider).toBe("deterministic");
      expect(payload.model).toBe("");
      expect(Number(payload.duration_ms)).toBeGreaterThanOrEqual(0);
      expect(modelProvider.capturedRequests.map(({ userText }) => userText)).toEqual([nextInput.text]);
      expect(store.listEventsAfter(chatId, 0).filter(({ kind }) => kind === "user_msg")).toHaveLength(2);
    } finally {
      recallGate.resolve([]);
      client.close();
    }
  });

  it("requires Bearer auth to cancel a queued turn over HTTP and binds cancellation to its chat", async () => {
    const recallGate = Promise.withResolvers<readonly MemorySnippet[]>();
    const { server, brain, store } = createHarness({ memoryRecall: { async recall() { return recallGate.promise; } } });
    const info = await server.start();
    const first = brain.enqueueTurn({ chat_id: "cancel-chat", client_msg_id: "first", text: "first" });
    const queued = brain.enqueueTurn({ chat_id: "cancel-chat", client_msg_id: "queued", text: "queued" });
    const cancel = (chatId: string, auth: Record<string, string>, turnId?: string) => fetch(
      `http://127.0.0.1:${info.port}/v1/chat/cancel`, {
        method: "POST", headers: { "Content-Type": "application/json", ...auth },
        body: JSON.stringify({ chat_id: chatId, turn_id: turnId }),
      },
    );
    try {
      const turnId = queued.turn.turn_id;
      const bearer = { Authorization: "Bearer " + info.token };
      expect((await cancel("cancel-chat", { "x-bot-token": info.token }, turnId)).status).toBe(401);
      const absent = { ok: true, cancelled: false, turn_id: null };
      expect(await (await cancel("wrong-chat", bearer, turnId)).json()).toEqual(absent);
      expect(await (await cancel("cancel-chat", bearer, turnId)).json()).toEqual({ ok: true, cancelled: true, turn_id: turnId });
      expect((await queued.done).status).toBe("interrupted");
      expect(await (await cancel("cancel-chat", bearer, turnId)).json()).toEqual(absent);
      expect(store.listEventsAfter("cancel-chat", 0).filter((event) => event.turn_id === turnId).map(({ kind }) => kind))
        .toEqual(["user_msg", "turn_done"]);
      expect(await (await cancel("cancel-chat", bearer)).json()).toEqual({ ok: true, cancelled: true, turn_id: first.turn.turn_id });
      expect((await first.done).status).toBe("interrupted");
    } finally {
      recallGate.resolve([]);
      await Promise.all([first.done, queued.done]);
    }
  });

  it("fails a hung turn at the configured timeout and runs the next turn despite a recall error", async () => {
    const recallGate = Promise.withResolvers<readonly MemorySnippet[]>();
    let recalls = 0;
    const { brain, store, modelProvider } = createHarness({
      timeoutMs: 80,
      chunkDelayMs: 0,
      memoryRecall: { async recall() {
        recalls += 1;
        if (recalls === 1) return recallGate.promise;
        throw new Error("memory temporarily unavailable");
      } },
    });
    const chatId = "timeout-chat";
    const first = brain.enqueueTurn({ chat_id: chatId, client_msg_id: "first", text: "blocked" });
    const next = brain.enqueueTurn({ chat_id: chatId, client_msg_id: "next", text: "continue" });
    brain.providers.select({ provider: "deterministic", model: "new-default" });
    try {
      expect((await first.done).status).toBe("failed");
      expect((await next.done).status).toBe("succeeded");
      const terminalEvents = store.listEventsAfter(chatId, 0).filter(({ kind }) => kind === "turn_done");
      expect(terminalEvents.map(({ turn_id }) => turn_id)).toEqual([first.turn.turn_id, next.turn.turn_id]);
      expect(terminalEvents[0]?.payload.error).toBe("Turn timed out after 80 ms");
      expect(terminalEvents[0]?.payload.model).toBe("");
      expect(terminalEvents[1]?.payload.model).toBe("");
      expect(modelProvider.capturedRequests[0]?.recalledMemories).toEqual([]);
      await brain.runTurn({ chat_id: chatId, client_msg_id: "later", text: "new default" });
      expect(modelProvider.capturedRequests[1]?.model).toBe("new-default");
      recallGate.resolve([]);
      await Bun.sleep(0);
      expect(store.listEventsAfter(chatId, 0).filter((event) => event.turn_id === first.turn.turn_id).map(({ kind }) => kind))
        .toEqual(["user_msg", "turn_status", "turn_done"]);
    } finally { recallGate.resolve([]); }
  });

  for (const { id, timeoutMs } of [{ id: "deterministic", timeoutMs: 0 }, { id: "claude", timeoutMs: 50 }]) {
    it("streams a slow " + id + " turn with timeout_ms=" + timeoutMs, async () => {
      const modelProvider: ModelProvider = { id, async *stream() {
        await Bun.sleep(150);
        yield { kind: "delta", text: "slow reply" };
      } };
      const { server } = createHarness({ timeoutMs, modelProvider });
      const { port, token } = await server.start();
      const client = await connectWs("ws://127.0.0.1:" + port + "/v1/ws");
      try {
        const chat_id = "slow-turn";
        client.sendJson({ type: "auth", token, chat_id });
        await client.waitFor((frame) => frame.type === "auth_ok");
        client.sendJson({ type: "chat_send", chat_id, client_msg_id: "slow", text: "wait for the reply" });
        const { turn_id } = await client.waitFor((frame) => frame.type === "ack");
        const { payload } = await client.waitFor((frame) => frame.kind === "turn_done" && frame.turn_id === turn_id);
        expect(payload).toMatchObject({ status: "succeeded", provider: id, reply_md: "slow reply" });
        expect((payload as { duration_ms: number }).duration_ms).toBeGreaterThan(120);
      } finally { client.close(); }
    });
  }

  it("recalls FTS results with a long input while passing the whole message to the model", async () => {
    const db = openDatabase(":memory:");
    cleanups.push(() => db.close());
    saveEpisode(db, {
      episode_id: "wal-memory", host_id: "local", space_id: "space", repo_slug: "herdr-bot", harness: "claude",
      title: "SQLite WAL", goal: "", summary_md: "Enable WAL for concurrent readers.", pitfalls_md: null,
      verified_level: "verified", user_corrections_json: null, git_commits_json: null,
      md_path: "episodes/wal.md", deleted_at: null, created_at: Date.now(),
    });
    const { brain, modelProvider } = createHarness({ store: new SqliteChatStore(db), memoryRecall: new FtsMemoryRecallProvider(db) });
    const text = "SQLite " + "长输入 ".repeat(900) + "尾部信息";
    const turn = await brain.runTurn({ chat_id: "long-input", client_msg_id: "long", text });
    expect(turn.status).toBe("succeeded");
    expect(modelProvider.capturedRequests[0]?.userText).toBe(text);
    expect(modelProvider.capturedRequests[0]?.recalledMemories.map(({ episode_id }) => episode_id)).toEqual(["wal-memory"]);
  });

  it("keeps frozen prefix byte-identical across multi-turn follow-ups and includes history in Claude prompt body", async () => {
    const { brain, modelProvider, files } = createHarness({
      memorySnippets: [{
        episode_id: "ep-1", title: "SQLite WAL pitfall", summary: "Always set journal_mode=WAL.",
        verified_level: "verified", md_path: "episodes/2026-12/ep-1.md", repo_slug: "herdr-bot",
      }],
    });

    await brain.runTurn({ chat_id: "chat-cache", client_msg_id: "t1", text: "Initial question in @space:herdr-bot" });
    files.memory = "# MEMORY\n- MUTATED MID-SESSION SHOULD NOT BREAK CACHE";
    files.soul = "# SOUL\nMUTATED SOUL";
    files.user = "# USER\nMUTATED USER";
    await brain.runTurn({ chat_id: "chat-cache", client_msg_id: "t2", text: "Follow-up checking @agent:claude-1 and @space:herdr-bot" });

    expect(modelProvider.capturedRequests).toHaveLength(2);
    const req1 = modelProvider.capturedRequests[0]!;
    const req2 = modelProvider.capturedRequests[1]!;

    expect(req2.frozenPrefix).toBe(req1.frozenPrefix);
    expect(req2.prefixHash).toBe(req1.prefixHash);
    expect(req2.frozenPrefix).not.toContain("MUTATED");
    expect(req2.contextRefs.some((r) => r.kind === "agent" && r.id === "claude-1")).toBe(true);
    expect(req2.contextRefs.some((r) => r.kind === "space" && r.id === "herdr-bot")).toBe(true);
    expect(req2.recalledMemories).toHaveLength(1);

    // Verify multi-turn history is preserved and formatted for ClaudeStreamJsonModelProvider
    expect(req1.history).toHaveLength(0);
    expect(req2.history).toHaveLength(2);
    expect(req2.history[0]).toEqual({ role: "user", content: "Initial question in @space:herdr-bot" });
    expect(req2.history[1]?.role).toBe("assistant");
    expect(req2.history[1]?.content).toContain("Echo: Initial question in @space:herdr-bot");

    const claudeBody = buildClaudePromptBody(req2);
    expect(claudeBody).toContain("### Conversation History");
    expect(claudeBody).toContain("User: Initial question in @space:herdr-bot");
    expect(claudeBody).toContain("Assistant: Echo: Initial question in @space:herdr-bot");
    expect(claudeBody).toContain("### Current Message\nFollow-up checking @agent:claude-1 and @space:herdr-bot");
  });

  it("enforces idempotency, serial per-chat execution, and authenticated /v1/worker/keep + /v1/corrections", async () => {
    const { server, store } = createHarness({ chunkDelayMs: 15 });
    const info = await server.start();
    const authHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${info.token}` };

    const r1 = await fetch(`http://127.0.0.1:${info.port}/v1/chat/send`, {
      method: "POST", headers: authHeaders,
      body: JSON.stringify({ chat_id: "chat-idem", client_msg_id: "same-key", text: "idempotent payload" }),
    });
    expect(r1.status).toBe(202);
    const b1 = (await r1.json()) as Record<string, unknown>;

    const r2 = await fetch(`http://127.0.0.1:${info.port}/v1/chat/send`, {
      method: "POST", headers: authHeaders,
      body: JSON.stringify({ chat_id: "chat-idem", client_msg_id: "same-key", text: "idempotent payload" }),
    });
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as Record<string, unknown>;
    expect(b2.turn_id).toBe(b1.turn_id);
    expect(b2.duplicate).toBe(true);

    const r3 = await fetch(`http://127.0.0.1:${info.port}/v1/chat/send`, {
      method: "POST", headers: authHeaders,
      body: JSON.stringify({ chat_id: "chat-idem", client_msg_id: "same-key", text: "conflict payload" }),
    });
    expect(r3.status).toBe(409);

    const keepUnauth = await fetch(`http://127.0.0.1:${info.port}/v1/worker/keep`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ terminal_id: "t7" }),
    });
    expect(keepUnauth.status).toBe(401);

    const keepOk = await fetch(`http://127.0.0.1:${info.port}/v1/worker/keep`, {
      method: "POST", headers: authHeaders, body: JSON.stringify({ terminal_id: "t7" }),
    });
    expect(keepOk.status).toBe(200);
    const keepBody = (await keepOk.json()) as Record<string, unknown>;
    expect(keepBody.human_kept).toBe(1);
    expect(keepBody.terminal_id).toBe("t7");

    const corrRes = await fetch(`http://127.0.0.1:${info.port}/v1/corrections`, {
      method: "POST", headers: authHeaders,
      body: JSON.stringify({ chat_id: "chat-idem", quoted_text: "wrong conclusion", note: "Use WAL" }),
    });
    expect(corrRes.status).toBe(201);
    expect(store.listCorrections("chat-idem")).toHaveLength(1);
  });
});
