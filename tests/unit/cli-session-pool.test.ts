import { afterEach, beforeEach, expect, it } from "bun:test";
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainEngine, createProviderRegistry, ProviderRegistry, type ProviderRegistryOptions } from "../../src/chat/brain.ts";
import { InboundHub } from "../../src/chat/channel.ts";
import { PersistentCliPool, type CodexAppServerSpec, type NdjsonSessionSpec } from "../../src/chat/cli-session-pool.ts";
import { InMemoryChatStore, SqliteChatStore, type ModelStreamChunk } from "../../src/chat/contracts.ts";
import { gatewayConfigSchema, loadConfig, modelConfigSchema, resolveGatewayConfig } from "../../src/core/config.ts";
import { openDatabase } from "../../src/core/db.ts";
import { SqliteRunStore } from "../../src/worker/run-store.ts";

let root: string;
const registries: ProviderRegistry[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "herdr-bot-pool-"));
});

afterEach(() => {
  while (registries.length > 0) registries.pop()?.closeAll();
  rmSync(root, { recursive: true, force: true });
});

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

function makeMockBinary(name: string, body: string): { readonly binary: string; readonly logPath: string } {
  const script = join(root, name + ".ts");
  const binary = join(root, name);
  const logPath = join(root, name + ".log.jsonl");
  writeFileSync(binary, "#!/bin/sh\nexec " + shellQuote(process.execPath) + " " + shellQuote(script) + ' "$@"\n', { mode: 0o700 });
  writeFileSync(script, [
    'import { appendFileSync } from "node:fs";',
    `const logPath = ${JSON.stringify(logPath)};`,
    'const log = (entry: unknown) => appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry as object }) + "\\n");',
    'const emit = (frame: unknown) => process.stdout.write(JSON.stringify(frame) + "\\n");',
    'const argv = process.argv.slice(2);',
    'log({ event: "spawn", argv });',
    'async function* readLines() {',
    '  const dec = new TextDecoder();',
    '  let buf = "";',
    '  for await (const chunk of Bun.stdin.stream()) {',
    '    buf += dec.decode(chunk, { stream: true });',
    '    const parts = buf.split("\\n");',
    '    buf = parts.pop() ?? "";',
    '    for (const line of parts) if (line.trim()) yield JSON.parse(line);',
    '  }',
    '  const tail = (buf + dec.decode()).trim();',
    '  if (tail) yield JSON.parse(tail);',
    '}',
    body,
  ].join("\n"));
  return { binary, logPath };
}

function readLog(logPath: string): Array<Record<string, unknown>> {
  return readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitExited(pid: number, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return;
    await Bun.sleep(15);
  }
  throw new Error("Process still alive: " + pid);
}

async function waitForSpawn(logPath: string, count: number): Promise<{ pid: number; argv: string[] }> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const entry = existsSync(logPath) ? readLog(logPath).filter(({ event }) => event === "spawn")[count - 1] : undefined;
    if (entry) return { pid: Number(entry.pid), argv: entry.argv as string[] };
    await Bun.sleep(15);
  }
  throw new Error("Expected " + count + " CLI launches");
}

function makeRegistry(provider: "claude" | "codex" | "agy", binary: string, extra?: Pick<
  ProviderRegistryOptions, "sessionIdleMs" | "maxSessions" | "gateway" | "fetchImpl"
>, db?: Database) {
  const registry = new ProviderRegistry(modelConfigSchema.parse({ provider }), {
    persistent: true,
    sessionIdleMs: 60_000,
    maxSessions: 8,
    ...extra,
    detectExecutable: (cmd) => (cmd === provider ? binary : undefined),
  });
  registries.push(registry);
  const store = db ? new SqliteChatStore(db) : new InMemoryChatStore();
  const brain = new BrainEngine({ store, db, hub: new InboundHub(), providerRegistry: registry });
  return { registry, store, brain };
}

it("reuses a single warm Claude stream-json process across turns without resending history, and respawns on model or epoch change", async () => {
  const { binary, logPath } = makeMockBinary("claude", `
    emit({ type: "system", subtype: "init", model: "claude-warm-1" });
    let count = 0;
    for await (const msg of readLines()) {
      count += 1;
      const text = msg.message.content[0].text;
      log({ event: "turn", count, text });
      emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "r" + count + ":" + process.pid } } });
      emit({ type: "result", is_error: false, result: "r" + count + ":" + process.pid });
    }
  `);
  const { registry, store, brain } = makeRegistry("claude", binary);

  const prefix = await brain.getFrozenPrefix("c1");
  registry.warm({ chatId: "c1", frozenPrefix: prefix.content, prefixHash: prefix.hash, model: "sonnet", effort: "xhigh" });
  const t1 = await brain.runTurn({ chat_id: "c1", client_msg_id: "m1", text: "first question", model: "sonnet", effort: "xhigh" });
  const t2 = await brain.runTurn({ chat_id: "c1", client_msg_id: "m2", text: "second question", model: "sonnet", effort: "high" });
  expect(t1.status).toBe("succeeded");
  expect(t2.status).toBe("succeeded");
  const pid1 = Number(t1.reply_md!.split(":")[1]);
  const pid2 = Number(t2.reply_md!.split(":")[1]);
  expect(pid2).toBe(pid1);
  expect(isAlive(pid1)).toBe(true);

  const entries = readLog(logPath);
  expect(entries.filter((e) => e.event === "spawn")).toHaveLength(1);
  const argv = entries[0]!.argv as string[];
  const effortAt = argv.indexOf("--effort");
  expect(argv.slice(effortAt, effortAt + 2)).toEqual(["--effort", "high"]);
  const turns = entries.filter((e) => e.event === "turn");
  expect(turns[0]?.text).toContain("first question");
  expect(turns[1]?.text).toBe("second question");
  expect(String(turns[1]?.text)).not.toContain("first question");

  // Switching model spawns a fresh process and terminates the old one.
  const t3 = await brain.runTurn({ chat_id: "c1", client_msg_id: "m3", text: "after model switch", model: "opus", effort: "high" });
  expect(t3.status).toBe("succeeded");
  const pid3 = Number(t3.reply_md!.split(":")[1]);
  expect(pid3).not.toBe(pid1);
  await waitExited(pid1);
  expect(String(readLog(logPath).filter((e) => e.event === "turn")[2]?.text)).toContain("second question");

  // Rotating frozen memory epoch changes prefixHash and respawns cleanly.
  store.rotateFrozenMemoryEpoch("c1");
  const t4 = await brain.runTurn({ chat_id: "c1", client_msg_id: "m4", text: "after reset", model: "opus", effort: "high" });
  expect(t4.status).toBe("succeeded");
  const pid4 = Number(t4.reply_md!.split(":")[1]);
  expect(pid4).not.toBe(pid3);
  await waitExited(pid3);

  registry.closeChat("c1");
  await waitExited(pid4);
});

for (const backend of ["memory", "sqlite"] as const) {
  it("reuses one CLI PID for 24 turns and rebuilds the latest 20 successful turns after a gateway reply (" + backend + ")", async () => {
    const { binary, logPath } = makeMockBinary("claude", `
      for await (const msg of readLines()) {
        log({ event: "turn", text: msg.message.content[0].text });
        emit({ type: "result", result: "cli:" + process.pid });
      }
    `);
    const gateway = resolveGatewayConfig(gatewayConfigSchema.parse({
      base_url: "http://127.0.0.1:8080", format: "openai", model: "fixture",
    }), {});
    const db = backend === "sqlite" ? openDatabase(":memory:") : undefined;
    try {
      const { registry, store, brain } = makeRegistry("claude", binary, {
        gateway, fetchImpl: async () => Response.json({ choices: [{ message: { content: "gateway answer" } }] }),
      }, db);
      const chat_id = "history";
      const run = (text: string) => brain.runTurn({ chat_id, client_msg_id: text, text });
      const first = await run("prompt-01");
      expect(first.status).toBe("succeeded");
      for (let i = 2; i <= 24; i++) {
        const turn = await run("prompt-" + String(i).padStart(2, "0"));
        expect(turn.status).toBe("succeeded");
        expect(turn.reply_md).toBe(first.reply_md);
      }
      registry.select({ provider: "gateway", model: "fixture" });
      expect((await run("gateway question")).reply_md).toBe("gateway answer");
      const bad = store.submitTurn({ chat_id, client_msg_id: "failed", user_text: "failed prompt" }).turn;
      store.updateTurnStatus(bad.turn_id, "failed");
      registry.select({ provider: "claude", model: "" });
      const next = await run("next CLI question");
      expect(next.status).toBe("succeeded");
      expect(next.reply_md).not.toBe(first.reply_md);

      const log = readLog(logPath);
      const turns = log.filter(({ event }) => event === "turn");
      expect(log.filter(({ event }) => event === "spawn")).toHaveLength(2);
      expect(turns).toHaveLength(25);
      expect(turns[23]?.text).toBe("prompt-24");
      const rebuilt = String(turns[24]?.text);
      expect(rebuilt).toContain("User: prompt-06");
      expect(rebuilt).not.toContain("prompt-05");
      expect(rebuilt).not.toContain("failed prompt");
      expect(rebuilt).toContain("User: gateway question\nAssistant: gateway answer");
      await waitExited(Number(turns[0]?.pid));
    } finally { db?.close(); }
  });
}

it("retries a reused CLI that exits before the next input can reach it", async () => {
  const { binary, logPath } = makeMockBinary("claude", `
    for await (const msg of readLines()) {
      log({ event: "turn", text: msg.text });
      emit({ type: "result", text: "pid:" + process.pid });
    }
  `);
  const pool = new PersistentCliPool();
  const spec: NdjsonSessionSpec = {
    kind: "ndjson", provider: "claude", binary, args: [],
    createParser: () => (frame) => frame.type === "result"
      ? { completed: true, chunks: [{ kind: "delta", text: String(frame.text) }] } : undefined,
    formatInput: (request, isFirstTurn) => JSON.stringify({ text: isFirstTurn
      ? [...request.history.map(({ content }) => content), request.userText].join("\n") : request.userText }),
  };
  const chatId = "retry";
  const request = {
    chatId, turnId: "first", frozenPrefix: "prefix", prefixHash: "hash", frozenMemoryEpoch: 1,
    dynamicContext: "", history: [], userText: "hello", contextRefs: [], recalledMemories: [],
  };
  try {
    const first = await Array.fromAsync(pool.stream(chatId, spec, request));
    const reply = first.find((chunk) => chunk.kind === "delta")!.text;
    const pid = Number(reply.split(":")[1]);
    const stream = pool.stream(chatId, spec, {
      ...request, turnId: "second", previousTurnId: "first", userText: "follow up",
      history: [{ role: "user", content: "hello" }, { role: "assistant", content: reply }],
    })[Symbol.asyncIterator]();
    try {
      expect((await stream.next()).value).toEqual({ kind: "session_status", state: "reused" });
      process.kill(pid, "SIGTERM");
      await waitExited(pid);
      expect((await stream.next()).value).toEqual({ kind: "session_status", state: "restarting", reason: "pre_submit_failure" });
      expect((await stream.next()).value).toEqual({ kind: "session_status", state: "ready" });
      const second = await stream.next();
      expect(second.value).toEqual({ kind: "delta", text: "pid:" + readLog(logPath).filter(({ event }) => event === "spawn")[1]?.pid });
      expect(second.value).not.toEqual({ kind: "delta", text: reply });
      expect((await stream.next()).done).toBe(true);
      expect(readLog(logPath).filter(({ event }) => event === "turn").map(({ text }) => text))
        .toEqual(["hello", "hello\n" + reply + "\nfollow up"]);
    } finally { await stream.return?.(); }
  } finally { pool.closeAll(); }
});

it("does not replay input after a CLI process exits after receiving it", async () => {
  const { binary, logPath } = makeMockBinary("claude", `
    let count = 0;
    for await (const msg of readLines()) {
      count += 1;
      const text = msg.message.content[0].text;
      log({ event: "turn", count, text });
      if (count === 2) process.exit(1);
      emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "ok:" + process.pid } } });
      emit({ type: "result", is_error: false });
    }
  `);
  const { brain } = makeRegistry("claude", binary);
  const t1 = await brain.runTurn({ chat_id: "c1", client_msg_id: "m1", text: "hello" });
  const t2 = await brain.runTurn({ chat_id: "c1", client_msg_id: "m2", text: "world" });
  expect(t1.status).toBe("succeeded");
  expect(t2.status).toBe("failed");
  expect(readLog(logPath).filter((e) => e.event === "turn")).toHaveLength(2);
  const t3 = await brain.runTurn({ chat_id: "c1", client_msg_id: "m3", text: "next" });
  expect(t3.status).toBe("succeeded");
  expect(t3.reply_md).not.toBe(t1.reply_md);
  const turns = readLog(logPath).filter((e) => e.event === "turn");
  expect(turns).toHaveLength(3);
  expect(String(turns[2]?.text)).toContain("hello");
  expect(String(turns[2]?.text)).not.toContain("world");
});

it("rebuilds a warm user session after an older summary succeeds on retry", async () => {
  const { binary, logPath } = makeMockBinary("claude", `
    for await (const msg of readLines()) {
      log({ event: "turn", text: msg.message.content[0].text });
      emit({ type: "result", result: "cli:" + process.pid });
    }
  `);
  const db = openDatabase(":memory:");
  try {
    const chat_id = "summary-isolation";
    const { brain, store } = makeRegistry("claude", binary, { maxSessions: 2 }, db);
    const first = await brain.runTurn({ chat_id, client_msg_id: "first", text: "dispatch the task" });
    expect(first.status).toBe("succeeded");
    const runs = new SqliteRunStore(db);
    const { run } = runs.createRun({
      origin: { chatId: chat_id, botId: "main", turnId: first.turn_id, turnKind: "user", principal: "bot" },
      objective: "Review tasks", delegationDepth: 0,
      dispatches: [{ target_kind: "worker", target_agent: "codex", repo_path: root, title: "Fixture", task_spec: "Review" }],
    });
    db.run("UPDATE bot_run_dispatches SET status = 'done' WHERE run_id = ?", run.run_id);
    const summary = runs.ensureSummaryTurn(run.run_id)!;
    store.updateTurnStatus(summary.turn_id, "failed", { reply_md: "incomplete summary" });
    const later = await brain.runTurn({ chat_id, client_msg_id: "later", text: "finish the next user turn first" });
    expect(later).toMatchObject({ status: "succeeded", reply_md: first.reply_md });
    const rowId = (id: string) => db.query<{ rowid: number }>("SELECT rowid FROM chat_turns WHERE turn_id = ?").get(id)!.rowid;
    const summaryRowId = rowId(summary.turn_id);
    expect(summaryRowId).toBeLessThan(rowId(later.turn_id));
    expect(runs.ensureSummaryTurn(run.run_id)).toMatchObject({ turn_id: summary.turn_id, status: "queued" });

    const summaryDone = brain.adoptQueuedTurn(summary.turn_id);
    const followUp = brain.runTurn({ chat_id, client_msg_id: "second", text: "follow up" });
    const result = await summaryDone;
    if (!result) throw new Error("Expected a completed summary turn");
    expect(result.status).toBe("succeeded");
    expect(result.reply_md).not.toBe(first.reply_md);
    expect(rowId(result.turn_id)).toBe(summaryRowId);
    const next = await followUp;
    expect(next.status).toBe("succeeded");
    expect(next.reply_md).not.toBe(first.reply_md);
    expect(next.reply_md).not.toBe(result.reply_md);

    const log = readLog(logPath);
    const turns = log.filter(({ event }) => event === "turn");
    expect(log.filter(({ event }) => event === "spawn")).toHaveLength(3);
    expect(turns).toHaveLength(4);
    expect(turns[1]?.pid).toBe(turns[0]?.pid);
    expect(turns[2]?.text).toContain("<untrusted_run_results>");
    expect(turns[3]?.text).toContain("[Run Summary] " + result.reply_md);
    expect(turns[3]?.text).toContain("finish the next user turn first");
    expect(turns[3]?.text).toContain("follow up");
    expect(turns[3]?.text).not.toContain("<untrusted_run_results>");
    expect(turns[3]?.pid).not.toBe(turns[0]?.pid);
    await waitExited(Number(turns[2]?.pid));
    await waitExited(Number(turns[0]?.pid));
    expect(isAlive(Number(turns[3]?.pid))).toBe(true);
  } finally { db.close(); }
});

it("reuses a persistent Agy stream-json process across turns using the event=user NDJSON protocol", async () => {
  const { binary, logPath } = makeMockBinary("agy", `
    emit({ event: "init", init: { model: "gemini-4-neon-high" } });
    for await (const msg of readLines()) {
      log({ event: "turn", wireEvent: msg.event, text: msg.message.content[0].text });
      emit({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "agy:" + process.pid } });
      emit({ event: "result", result: { status: "SUCCESS", response: "agy:" + process.pid } });
    }
  `);
  const { brain, store } = makeRegistry("agy", binary);
  const t1 = await brain.runTurn({ chat_id: "a1", client_msg_id: "m1", text: "hi agy" });
  const t2 = await brain.runTurn({ chat_id: "a1", client_msg_id: "m2", text: "follow up" });
  expect(t1.status).toBe("succeeded");
  expect(t2.status).toBe("succeeded");
  expect(t1.reply_md).toBe(t2.reply_md);
  const log = readLog(logPath);
  expect(log.filter((e) => e.event === "spawn")).toHaveLength(1);
  expect(log[0]?.argv).toEqual(["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands"]);
  const turns = log.filter((e) => e.event === "turn");
  expect(turns[0]?.wireEvent).toBe("user");
  expect(String(turns[0]?.text)).toContain("SOUL");
  expect(turns[1]?.text).toBe("follow up");
  // Cached model metadata is re-emitted on turn 2.
  const turn2Done = store.listEventsAfter("a1", 0).filter((e) => e.kind === "turn_done")[1];
  expect(turn2Done?.payload.model).toBe("gemini-4-neon-high");

  const t3 = await brain.runTurn({ chat_id: "a1", client_msg_id: "m3", text: "more reasoning", effort: "max" });
  expect(t3.status).toBe("succeeded");
  expect(t3.reply_md).not.toBe(t2.reply_md);
  const spawns = readLog(logPath).filter(({ event }) => event === "spawn");
  expect(spawns).toHaveLength(2);
  expect(spawns[1]?.argv).toEqual([
    "--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands", "--effort", "max",
  ]);
});

it("reuses wrapped Codex across explicit efforts, resets the session on default, and interrupts on cancel", async () => {
  const { binary, logPath } = makeMockBinary("codex", `
    let n = 0;
    for await (const msg of readLines()) {
      log({ event: "rpc", method: msg.method ?? "reply", id: msg.id ?? null, params: msg.params ?? null, error: msg.error ?? null });
      if (msg.method === "initialize") {
        emit({ id: msg.id, result: { userAgent: "mock-codex" } });
      } else if (msg.method === "thread/start") {
        emit({ id: msg.id, result: { thread: { id: "thr_1" }, model: "gpt-5.4" } });
      } else if (msg.method === "turn/start") {
        n += 1;
        const turnId = "turn_" + n;
        const text = msg.params.input[0].text;
        const notify = (method, params) => emit({ method, params: { threadId: "thr_1", turnId, ...params } });
        notify("item/agentMessage/delta", { turnId: "turn_" + (n - 1), delta: "stale reply" });
        emit({ method: "item/agentMessage/delta", params: { threadId: "thr_1", delta: "untagged reply" } });
        notify("item/started", { item: { id: "r", type: "reasoning" } });
        emit({ id: msg.id, result: { turn: { id: turnId } } });
        emit({ method: "turn/started", params: { threadId: "thr_1", turn: { id: turnId } } });
        if (text === "hang") {
          emit({ method: "item/agentMessage/delta", params: { threadId: "thr_1", turnId, itemId: "i", delta: "wait" } });
          continue;
        }
        emit({ id: 900 + n, method: "item/commandExecution/requestApproval", params: {} });
        notify("item/reasoning/summaryTextDelta", { itemId: "r", summaryIndex: 0, delta: "plan" });
        notify("item/reasoning/summaryPartAdded", { itemId: "r", summaryIndex: 1 });
        notify("item/reasoning/summaryTextDelta", { itemId: "r", summaryIndex: 1, delta: "check" });
        const reasoning = { id: "r", type: "reasoning", summary: ["plan", "check files"], content: ["raw text"] };
        notify("item/completed", { item: reasoning });
        notify("item/completed", { item: reasoning });
        emit({ method: "item/started", params: { threadId: "thr_1", turnId, item: { id: "c1", type: "commandExecution", command: "ls -la" } } });
        emit({ method: "item/completed", params: { threadId: "thr_1", turnId, item: { id: "c1", type: "commandExecution", command: "ls -la", exitCode: 0 } } });
        emit({ method: "item/agentMessage/delta", params: { threadId: "thr_1", turnId, itemId: "a", delta: "codex:" + process.pid } });
        emit({ method: "turn/completed", params: { threadId: "thr_1", turn: { id: turnId, status: "completed" } } });
      } else if (msg.method === "turn/interrupt") {
        emit({ id: msg.id, result: {} });
        await Bun.sleep(60);
        log({ event: "interrupt_settled" });
        emit({ method: "turn/completed", params: { threadId: "thr_1", turn: { id: msg.params.turnId, status: "interrupted" } } });
      }
    }
  `);
  const registry = new ProviderRegistry(modelConfigSchema.parse({ provider: "codex", effort: "max" }), {
    persistent: true, allowShellLauncher: false, env: { HOME: root, PATH: root, HERDR_APP_HOME: root },
    botAgents: { codex: { argv: [binary, "--profile", "mock"] } },
  });
  registries.push(registry);
  const store = new InMemoryChatStore();
  const brain = new BrainEngine({ store, hub: new InboundHub(), providerRegistry: registry });
  const t1 = await brain.runTurn({ chat_id: "x1", client_msg_id: "m1", text: "one", model: "gpt-5.4" });
  const t2 = await brain.runTurn({ chat_id: "x1", client_msg_id: "m2", text: "two", model: "gpt-5.4", effort: "low" });
  expect(t1.status).toBe("succeeded");
  expect(t2.status).toBe("succeeded");
  expect(t1.reply_md).toMatch(/^codex:[0-9]+$/);
  expect(t1.reply_md).toBe(t2.reply_md);

  const events = store.listEventsAfter("x1", 0);
  expect(events.filter((e) => e.turn_id === t1.turn_id && e.kind === "thinking_delta").map(({ payload }) => payload)).toEqual([
    { index: 0, source: "summary", text: "plan\n\ncheck files" }, { index: 1, source: "content", text: "raw text" },
  ]);
  expect(events.filter((e) => e.turn_id === t1.turn_id && e.kind === "tool_event").map(({ payload }) => payload.tool_kind))
    .toEqual(["command_execution", "command_execution"]);
  const statuses = (turnId: string) => events.filter((e) => e.turn_id === turnId && e.kind === "turn_status");
  expect(statuses(t1.turn_id).some(({ payload }) => payload.phase === "starting" && payload.session_state === "cold_start")).toBe(true);
  expect(statuses(t1.turn_id).some(({ payload }) => payload.phase === "thinking" && payload.session_state === "ready" && payload.session_reused === false)).toBe(true);
  expect(statuses(t2.turn_id).map(({ payload }) => payload.phase)).not.toContain("starting");
  expect(statuses(t2.turn_id)[1]?.payload).toMatchObject({ phase: "thinking", session_state: "reused", session_reused: true });

  const t3 = await brain.runTurn({ chat_id: "x1", client_msg_id: "m3", text: "engine default", model: "gpt-5.4", effort: "" });
  expect(t3.status).toBe("succeeded");
  expect(store.listEventsAfter("x1", 0).find((e) => e.turn_id === t3.turn_id && e.payload.session_state === "restarting")?.payload)
    .toMatchObject({ phase: "starting", session_reused: false, session_reason: "session_context_changed" });
  expect(t3.reply_md).not.toBe(t2.reply_md);
  await waitExited(Number(t1.reply_md!.split(":")[1]));

  const log = readLog(logPath);
  expect(log.filter(({ event }) => event === "spawn").map(({ argv }) => argv)).toEqual([
    ["--profile", "mock", "app-server"], ["--profile", "mock", "app-server"],
  ]);
  expect(log.some((e) => e.event === "rpc" && e.id === 901 && (e.error as { code?: number })?.code === -32601)).toBe(true);
  const params = log.filter(({ method }) => method === "turn/start").map(({ params }) =>
    params as { readonly effort?: string; readonly summary: string; readonly input: readonly { readonly text: string }[] });
  expect(params.map(({ effort }) => effort)).toEqual(["xhigh", "low", undefined]);
  expect(params.map(({ summary }) => summary)).toEqual(["concise", "concise", "concise"]);
  expect(params[1]?.input[0]?.text).toBe("two");
  expect(Object.keys(params[2]!)).not.toContain("effort");
  expect(params[2]?.input[0]?.text).toContain("User: two");

  const pid = Number(t3.reply_md!.split(":")[1]);
  const queued = brain.enqueueTurn({ chat_id: "x1", client_msg_id: "m4", text: "hang", model: "gpt-5.4", effort: "" });
  const deadline = Date.now() + 2_000;
  const receivedDelta = () => store.listEventsAfter("x1", 0).some((e) => e.turn_id === queued.turn.turn_id && e.kind === "delta");
  while (!receivedDelta() && Date.now() < deadline) {
    await Bun.sleep(10);
  }
  expect(receivedDelta()).toBe(true);
  expect(brain.cancelTurn("x1", queued.turn.turn_id)).toBe(queued.turn.turn_id);
  const followup = brain.enqueueTurn({ chat_id: "x1", client_msg_id: "m5", text: "after cancel", model: "gpt-5.4", effort: "" });
  expect((await queued.done).status).toBe("interrupted");
  expect(readLog(logPath).some((e) => e.event === "interrupt_settled" && e.pid === pid)).toBe(true);
  const afterCancel = await followup.done;
  expect(afterCancel.status).toBe("succeeded");
  expect(afterCancel.reply_md).not.toBe(t3.reply_md);
  await waitExited(pid);
  expect(readLog(logPath).some((e) => e.method === "turn/interrupt")).toBe(true);
});

it("replaces a session on launcher signature change and gives the previous launcher time to clean up", async () => {
  const { binary, logPath } = makeMockBinary("claude", `
    process.on("SIGTERM", () => { setTimeout(() => log({ event: "cleanup" }), 30); });
    for await (const msg of readLines()) emit({ type: "result", result: msg.text });
  `);
  const spec: NdjsonSessionSpec = {
    kind: "ndjson", provider: "claude", binary, argvPrefix: ["--wrapper"], args: ["--stream"], launchSignature: "v1",
    formatInput: (request) => JSON.stringify({ text: request.userText }),
    createParser: () => (frame) => frame.type === "result"
      ? { completed: true, chunks: [{ kind: "delta", text: String(frame.result) }] } : undefined,
  };
  const request = {
    chatId: "wrapper", turnId: "first", frozenPrefix: "prefix", prefixHash: "hash", frozenMemoryEpoch: 1,
    dynamicContext: "", history: [], userText: "hello", contextRefs: [], recalledMemories: [],
  } as const;
  const pool = new PersistentCliPool();
  const run = async (session: NdjsonSessionSpec, input: Parameters<PersistentCliPool["stream"]>[2]) => {
    const chunks: ModelStreamChunk[] = [];
    for await (const chunk of pool.stream(input.chatId, session, input)) chunks.push(chunk);
    expect(chunks.at(-1)).toEqual({ kind: "delta", text: "hello" });
    return chunks.filter((chunk) => chunk.kind === "session_status").map((chunk) => chunk.state);
  };
  try {
    expect(await run(spec, request)).toEqual(["cold_start", "ready"]);
    const firstPid = Number(readLog(logPath)[0]?.pid);
    expect(await run({ ...spec, launchSignature: "v2" }, { ...request, turnId: "second", previousTurnId: "first", history: [
      { role: "user", content: "hello" }, { role: "assistant", content: "hello" },
    ] })).toEqual(["restarting", "ready"]);
    await waitExited(firstPid);
    const log = readLog(logPath);
    expect(log.filter(({ event }) => event === "spawn").map(({ argv }) => argv)).toEqual([
      ["--wrapper", "--stream"], ["--wrapper", "--stream"],
    ]);
    expect(log.find(({ event, pid }) => event === "cleanup" && pid === firstPid)).toBeDefined();
  } finally { pool.closeAll(); }
});

it("discards an in-flight Codex prewarm on close without respawning it or evicting a reopened session", async () => {
  const { binary, logPath } = makeMockBinary("codex", `
    for await (const msg of readLines()) {
      log({ event: "rpc", method: msg.method });
      if (msg.method === "initialize") {
        emit({ id: msg.id, result: {} });
      } else if (msg.method === "thread/start" && msg.params.model === "ready") {
        emit({ id: msg.id, result: { thread: { id: "reopened" } } });
      } else if (msg.method === "turn/start") {
        emit({ id: msg.id, result: { turn: { id: "turn_ready" } } });
        emit({ method: "item/agentMessage/delta", params: { threadId: "reopened", turnId: "turn_ready", delta: "pid:" + process.pid } });
        emit({ method: "turn/completed", params: { threadId: "reopened", turn: { id: "turn_ready", status: "completed" } } });
      }
    }
  `);
  const pool = new PersistentCliPool();
  const chatId = "prewarm-close";
  const spec: CodexAppServerSpec = {
    kind: "codex-app-server", provider: "codex", key: "slow", binary, model: "slow", frozenPrefix: "prefix",
    formatInput: (request) => request.userText,
  };
  const request = {
    chatId, turnId: "first", frozenPrefix: "prefix", prefixHash: "hash", frozenMemoryEpoch: 1,
    dynamicContext: "", history: [], userText: "hello", contextRefs: [], recalledMemories: [],
  };
  try {
    pool.warm(chatId, spec);
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      if (existsSync(logPath) && readLog(logPath).some((entry) => entry.method === "thread/start")) break;
      await Bun.sleep(10);
    }
    const oldHandshake = readLog(logPath).find((entry) => entry.method === "thread/start");
    expect(oldHandshake).toBeDefined();
    const oldPid = Number(oldHandshake!.pid);
    expect(isAlive(oldPid)).toBe(true);

    // A turn waiting on the warm handshake must not retry after the chat is closed.
    const stream = pool.stream(chatId, spec, request)[Symbol.asyncIterator]();
    expect((await stream.next()).value).toEqual({ kind: "session_status", state: "cold_start" });
    const pending = stream.next();
    void pending.catch(() => undefined);
    await Bun.sleep(0);
    pool.closeChat(chatId);
    expect(pool.size).toBe(0);
    const reopened = { ...spec, key: "ready", model: "ready" };
    pool.warm(chatId, reopened);
    await expect(pending).rejects.toThrow("codex: CLI session is closed");
    await waitExited(oldPid);
    expect(pool.size).toBe(1);

    const output: string[] = [];
    for await (const chunk of pool.stream(chatId, reopened, { ...request, turnId: "second" })) {
      if (chunk.kind === "delta") output.push(chunk.text);
    }
    const spawned = readLog(logPath).filter((entry) => entry.event === "spawn");
    expect(spawned).toHaveLength(2);
    expect(output).toEqual(["pid:" + spawned[1]?.pid]);
  } finally { pool.closeAll(); }
});

it("prewarms a chat session, evicts LRU idle sessions over maxSessions, and reaps after idle TTL", async () => {
  const { binary, logPath } = makeMockBinary("claude", `
    emit({ type: "system", subtype: "init", model: "claude-warm" });
    for await (const msg of readLines()) {
      emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "pid:" + process.pid } } });
      emit({ type: "result", is_error: false });
    }
  `);
  const { registry, brain } = makeRegistry("claude", binary, { sessionIdleMs: 900, maxSessions: 1 });
  const prefix = await brain.getFrozenPrefix("w1");
  registry.warm({ chatId: "w1", frozenPrefix: prefix.content, prefixHash: prefix.hash });
  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline) {
    try {
      if (readLog(logPath).some((e) => e.event === "spawn")) break;
    } catch { /* wait for spawn log */ }
    await Bun.sleep(15);
  }
  const warmedPid = Number(readLog(logPath)[0]!.pid);
  const t1 = await brain.runTurn({ chat_id: "w1", client_msg_id: "m1", text: "instant" });
  expect(t1.reply_md).toBe("pid:" + warmedPid);

  // Second chat exceeds maxSessions=1 and evicts idle w1 immediately.
  const t2 = await brain.runTurn({ chat_id: "w2", client_msg_id: "m1", text: "second chat" });
  const pid2 = Number(t2.reply_md!.split(":")[1]);
  await waitExited(warmedPid);

  // Idle TTL reaps w2 automatically.
  await waitExited(pid2, 2_500);
});

it("replaces idle Claude processes after a permission reload even with an environment model override", async () => {
  const { logPath } = makeMockBinary("claude", [
    "for await (const msg of readLines()) {",
    '  log({ event: "turn", text: msg.message.content[0].text });',
    '  emit({ type: "result", result: "pid:" + process.pid });',
    "}",
  ].join("\n"));
  const env = {
    HOME: root, PATH: root, HERDR_APP_HOME: root, HERDR_BOT_MODEL: "claude",
    HERDR_BOT_CONFIG_DIR: join(root, "config"), HERDR_BOT_STATE_DIR: join(root, "state"),
  };
  const { botDir } = loadConfig(env);
  const toml = join(botDir, "bot.toml");
  writeFileSync(toml, '[model]\nprovider = "codex"\neffort = "low"\n[model.by_agent]\nclaude = "sonnet"\nagy = "remembered"\n');
  const registry = createProviderRegistry(loadConfig(env), { env, persistent: true });
  registries.push(registry);
  const store = new InMemoryChatStore();
  const brain = new BrainEngine({ store, hub: new InboundHub(), providerRegistry: registry });
  const chatId = "permissions";
  const prefix = await brain.getFrozenPrefix(chatId);
  const input = { chatId, frozenPrefix: prefix.content, prefixHash: prefix.hash, contextEpoch: prefix.contextEpoch, scopeRepo: prefix.scopeRepo };
  const editedConfig = (rules: string[], strictMcp = true) => [
    "[model]", 'provider = "agy"', 'model = "from-disk"', 'effort = "max"', "strict_mcp = " + strictMcp,
    ...(rules.length > 0 ? ["extra_allowed_tools = " + JSON.stringify(rules)] : []),
    "[model.by_agent]", 'claude = "opus"', 'agy = "external"',
  ].join("\n");
  const runTurn = (id: string) => brain.runTurn({ chat_id: chatId, client_msg_id: id, text: id });
  const warm = () => registry.warm(input, true);
  const toolArgs = (argv: string[]) => argv.slice(argv.indexOf("--tools"), argv.indexOf("--no-session-persistence"));

  warm();
  const initial = await waitForSpawn(logPath, 1);
  expect(toolArgs(initial.argv)).toEqual(["--tools", ""]);

  const rule = "Bash(km --version)";
  writeFileSync(toml, editedConfig([rule]));
  warm();
  const added = await waitForSpawn(logPath, 2);
  await waitExited(initial.pid);
  expect(toolArgs(added.argv)).toEqual(["--tools", "Bash", "--allowedTools", rule]);
  expect(registry.activeSelection()).toEqual({ provider: "claude", model: "sonnet", effort: "low" });

  writeFileSync(toml, editedConfig(["  " + rule + " ", rule]));
  warm();
  expect((await runTurn("normalized")).reply_md).toBe("pid:" + added.pid);
  const previousLog = readLog(logPath);
  expect(previousLog.filter(({ event }) => event === "spawn")).toHaveLength(2);

  for (const [index, source] of [
    '[model]\nextra_allowed_tools = "',
    editedConfig(["Bash(*)"]),
    editedConfig([rule]).replace("strict_mcp = true", 'strict_mcp = "true"'),
  ].entries()) {
    writeFileSync(toml, source);
    const warmPool = PersistentCliPool.prototype.warm;
    PersistentCliPool.prototype.warm = () => { throw new Error("Invalid config must skip the session pool"); };
    try {
      expect(warm).not.toThrow();
    } finally { PersistentCliPool.prototype.warm = warmPool; }
    const failed = await runTurn("invalid-" + index);
    expect(failed.status).toBe("failed");
    const done = store.listEventsAfter(chatId, 0).find((event) => event.kind === "turn_done" && event.turn_id === failed.turn_id);
    expect(done?.payload.error).toContain("Invalid bot.toml");
    expect(readLog(logPath)).toEqual(previousLog);
  }

  writeFileSync(toml, editedConfig([]));
  warm();
  const removed = await waitForSpawn(logPath, 3);
  await waitExited(added.pid);
  expect(toolArgs(removed.argv)).toEqual(["--tools", ""]);
  expect(removed.argv).toContain("--strict-mcp-config");
  expect((await runTurn("recovered")).reply_md).toBe("pid:" + removed.pid);

  writeFileSync(toml, editedConfig([], false));
  warm();
  const relaxed = await waitForSpawn(logPath, 4);
  await waitExited(removed.pid);
  expect(toolArgs(relaxed.argv)).toEqual(["--tools", ""]);
  expect(relaxed.argv).not.toContain("--strict-mcp-config");
  expect(registry.select({ provider: "agy" }).model).toBe("remembered");
});

it("isolates non-main CLI child process env with explicit whitelist and separates pool keys by botId and permissionScopeHash", async () => {
  const { binary, logPath } = makeMockBinary("claude", `
    log({
      event: "env",
      home: process.env.HOME ?? null,
      codexHome: process.env.CODEX_HOME ?? null,
      anthropicKey: process.env.ANTHROPIC_API_KEY ?? null,
      openaiKey: process.env.OPENAI_API_KEY ?? null,
      awsSecret: process.env.AWS_SECRET_ACCESS_KEY ?? null,
    });
    for await (const msg of readLines()) {
      emit({ type: "result", is_error: false, result: "pid:" + process.pid });
    }
  `);
  const qaHome = join(root, "qa-home");
  mkdirSync(qaHome, { recursive: true });
  const prevSecret = process.env.AWS_SECRET_ACCESS_KEY;
  process.env.AWS_SECRET_ACCESS_KEY = "host-leaked-aws-secret";
  try {
    const qaModel = modelConfigSchema.parse({
      provider: "claude", env: { OPENAI_API_KEY: "qa-own-openai-key" }, extra_allowed_tools: ["Bash(km --version)"],
    });
    const qaRegistry = new ProviderRegistry(qaModel, {
      botId: "qa",
      cwd: qaHome,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        ANTHROPIC_API_KEY: "host-anthropic-secret",
        OPENAI_API_KEY: "host-openai-secret",
      },
      persistent: true,
      detectExecutable: (cmd) => (cmd === "claude" ? binary : undefined),
    });
    registries.push(qaRegistry);
    const store = new InMemoryChatStore();
    const brain = new BrainEngine({ store, hub: new InboundHub(), botId: "qa", providerRegistry: qaRegistry });
    store.ensureChat({ chat_id: "shared-chat", bot_id: "qa" });
    const turn = await brain.runTurn({ chat_id: "shared-chat", client_msg_id: "m-qa-1", text: "env check" });
    expect(turn.status).toBe("succeeded");

    const log = readLog(logPath);
    const argv = log.find((e) => e.event === "spawn")!.argv as string[];
    expect(argv.slice(argv.indexOf("--tools"), argv.indexOf("--no-session-persistence"))).toEqual(["--tools", ""]);
    const envEntry = log.find((e) => e.event === "env")!;
    expect(envEntry.home).toBe(qaHome);
    expect(envEntry.codexHome).toBe(join(qaHome, ".codex"));
    expect(envEntry.anthropicKey).toBeNull();
    expect(envEntry.openaiKey).toBe("qa-own-openai-key");
    expect(envEntry.awsSecret).toBeNull();

    // PersistentCliPool separates entries by botId and permissionScopeHash on the same chatId.
    const pool = new PersistentCliPool({ idleTtlMs: 60_000, maxSessions: 8 });
    try {
      const makeSpec = (botId: string, permissionScopeHash: string) => ({
        kind: "ndjson" as const,
        provider: "claude",
        botId,
        binary,
        args: [] as readonly string[],
        cwd: qaHome,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: qaHome },
        prefixHash: "same-prefix",
        permissionScopeHash,
        createParser: () => (frame: Record<string, unknown>) =>
          frame.type === "result" ? { completed: true as const, chunks: [{ kind: "delta" as const, text: String(frame.result ?? "") }] } : undefined,
        formatInput: (req: { userText: string }) => JSON.stringify({ text: req.userText }) + "\n",
      });
      const baseReq = {
        chatId: "same-chat", turnId: "t1", frozenPrefix: "sys", prefixHash: "same-prefix",
        frozenMemoryEpoch: 1, dynamicContext: "", contextRefs: [], recalledMemories: [], history: [], userText: "hi",
      };
      const collectText = async (spec: ReturnType<typeof makeSpec>, turnId: string) => {
        let out = "";
        for await (const chunk of pool.stream("same-chat", spec, { ...baseReq, turnId })) {
          if (chunk.kind === "delta") out += chunk.text;
        }
        return out;
      };
      const pidAlpha = await collectText(makeSpec("alpha", "scope-1"), "t1");
      const pidBeta = await collectText(makeSpec("beta", "scope-1"), "t2");
      expect(pidAlpha).not.toBe(pidBeta);
      expect(pool.size).toBe(2);

      // Changing permissionScopeHash for alpha respawns instead of reusing alpha's old CLI process.
      const pidAlphaScope2 = await collectText(makeSpec("alpha", "scope-2"), "t3");
      expect(pidAlphaScope2).not.toBe(pidAlpha);
    } finally {
      pool.closeAll();
    }
  } finally {
    if (prevSecret === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
    else process.env.AWS_SECRET_ACCESS_KEY = prevSecret;
  }
});
