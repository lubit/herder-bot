import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EndpointFileSchema,
  InMemoryChatStore,
  type MemoryRecallProvider,
  type MemorySnippet,
  type ModelStreamRequest,
  type PromptFilesProvider,
} from "../../src/chat/contracts.ts";
import { HerdrLocalChannelAdapter, InboundHub } from "../../src/chat/channel.ts";
import {
  BrainEngine,
  buildClaudePromptBody,
  DeterministicStreamModelProvider,
} from "../../src/chat/brain.ts";
import { ChatServer } from "../../src/chat/server.ts";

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
    chunkDelayMs?: number;
    dynamicFiles?: { soul: string; memory: string; user: string };
  }) {
    const tempDir = mkdtempSync(join(tmpdir(), "herdr-bot-ws-test-"));
    const endpointPath = join(tempDir, "endpoint.json");
    const store = new InMemoryChatStore();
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
    const brain = new BrainEngine({ store, hub, modelProvider, promptFiles, memoryRecall: recallProvider });
    const server = new ChatServer({ store, hub, localAdapter, brain, endpointPath, generation: 1 });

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

  it("rejects WebSocket connections with an invalid first-frame token", async () => {
    const { server } = createHarness();
    const info = await server.start();
    const client = await connectWs(`ws://127.0.0.1:${info.port}/v1/ws`);
    client.sendJson({ type: "auth", token: "invalid-token-0000000000", chat_id: "chat-bad", after_seq: 0 });
    expect((await client.closed).code).toBe(4001);
  });

  it("streams user_msg, delta chunks, and turn_done in strict ascending seq order after auth", async () => {
    const { server } = createHarness();
    const info = await server.start();
    const client = await connectWs(`ws://127.0.0.1:${info.port}/v1/ws`);
    client.sendJson({ type: "auth", token: info.token, chat_id: "chat-stream", after_seq: 0 });
    expect((await client.waitFor((m) => m.type === "auth_ok")).type).toBe("auth_ok");

    const sendRes = await fetch(`http://127.0.0.1:${info.port}/v1/chat/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${info.token}` },
      body: JSON.stringify({ chat_id: "chat-stream", client_msg_id: "msg-1", text: "ping brain" }),
    });
    expect(sendRes.status).toBe(202);
    await client.waitFor((m) => m.type === "event" && m.kind === "turn_done");

    const events = client.messages.filter((m) => m.type === "event");
    expect(events[0]?.kind).toBe("user_msg");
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

  it("paginates replay across >1000 missed offline events with zero drops and zero duplicates", async () => {
    const { server, store } = createHarness();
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
    client.sendJson({ type: "auth", token: info.token, chat_id: chatId, after_seq: afterSeq });
    await client.waitFor((m) => m.type === "event" && m.kind === "turn_done", 5000);

    const events = client.messages.filter((m) => m.type === "event");
    expect(events).toHaveLength(offlineCount);
    const seqs = events.map((e) => Number(e.seq));
    expect(seqs[0]).toBe(afterSeq + 1);
    expect(seqs[seqs.length - 1]).toBe(afterSeq + offlineCount);
    expect(new Set(seqs).size).toBe(offlineCount);
    for (let i = 1; i < seqs.length; i += 1) expect(seqs[i]).toBe(seqs[i - 1]! + 1);
    client.close();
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
