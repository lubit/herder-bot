import { afterEach, describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { loadConfig } from "../../src/core/config.ts";
import { episodeScopeRecord, openDatabase } from "../../src/core/db.ts";
import { createOrcaItem } from "../../src/core/orca-board.ts";
import { canonicalRepoId } from "../../src/core/repo-id.ts";
import { distillEpisode } from "../../src/memory/distiller.ts";
import {
  IdempotencyConflictError,
  SqliteChatStore,
} from "../../src/chat/contracts.ts";
import { HerdrLocalChannelAdapter, InboundHub } from "../../src/chat/channel.ts";
import {
  BrainEngine,
  DeterministicStreamModelProvider,
  FtsMemoryRecallProvider,
} from "../../src/chat/brain.ts";
import { createMcpServer } from "../../src/memory/mcp-server.ts";
import { ControlPlane } from "../../src/worker/control-plane.ts";

const CLI_PATH = resolve(import.meta.dir, "../../bin/hc-bot.ts");
const BUN_BIN = process.execPath;

interface RpcClient {
  call(method: string, params?: Record<string, unknown>): Promise<{ readonly result: Record<string, unknown>; readonly latencyMs: number }>;
  notify(method: string, params?: Record<string, unknown>): void;
  close(): Promise<void>;
}

function createSubprocessMcpClient(env: NodeJS.ProcessEnv): RpcClient {
  const child = spawn(BUN_BIN, ["run", CLI_PATH, "mcp"], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let nextId = 1;
  let buf = "";
  const pending = new Map<number, { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void; startedAt: number }>();

  child.stdout.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      const id = typeof msg.id === "number" ? msg.id : null;
      if (id !== null) {
        const entry = pending.get(id);
        if (entry) {
          pending.delete(id);
          if (msg.error) {
            entry.reject(new Error(`JSON-RPC error: ${JSON.stringify(msg.error)}`));
          } else {
            entry.resolve((msg.result ?? {}) as Record<string, unknown>);
          }
        }
      }
    }
  });

  return {
    call(method, params = {}) {
      const id = nextId++;
      const startedAt = performance.now();
      return new Promise((resolveCall, rejectCall) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectCall(new Error(`MCP RPC timeout for ${method}`));
        }, 5000);
        pending.set(id, {
          startedAt,
          resolve: (result) => {
            clearTimeout(timer);
            resolveCall({ result, latencyMs: performance.now() - startedAt });
          },
          reject: (err) => {
            clearTimeout(timer);
            rejectCall(err);
          },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    },
    notify(method, params = {}) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    },
    async close() {
      child.stdin.end();
      await new Promise<void>((res) => {
        const timer = setTimeout(() => { child.kill("SIGKILL"); res(); }, 1000);
        child.once("exit", () => { clearTimeout(timer); res(); });
      });
    },
  };
}

describe("Wave 2: DLP ChatStore, FTS Recall, Stdio MCP & hc-bot CLI", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  function createIsolatedEnv() {
    const root = mkdtempSync(join(tmpdir(), "herdr-bot-wave2-"));
    const configDir = join(root, "config");
    const stateDir = join(root, "state");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HERDR_BOT_CONFIG_DIR: configDir,
      HERDR_BOT_STATE_DIR: stateDir,
      HERDR_BOT_MODEL: "deterministic",
    };
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    return { root, configDir, stateDir, env };
  }

  it("redacts secrets in SqliteChatStore before persisting to openDatabase SQLite", () => {
    const { env } = createIsolatedEnv();
    const cfg = loadConfig(env);
    const db = openDatabase(cfg.dbPath);
    cleanups.push(() => db.close());

    const customSecret = "CUSTOM_INTERNAL_TOKEN_987654321";
    const apiKey = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
    const ghPat = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
    const store = new SqliteChatStore(db, { secrets: [customSecret] });

    const { turn } = store.submitTurn({
      chat_id: "c-dlp",
      client_msg_id: "m-1",
      user_text: `Email dev@example.com with key ${apiKey} and ${customSecret}`,
    });
    expect(turn.user_text).not.toContain(apiKey);
    expect(turn.user_text).not.toContain(customSecret);
    expect(turn.user_text).toContain("dev@example.com");
    expect(turn.user_text).toContain("[REDACTED]");

    // Same client_msg_id with a different secret must still raise IdempotencyConflictError
    let conflictErr: unknown;
    try {
      store.submitTurn({
        chat_id: "c-dlp",
        client_msg_id: "m-1",
        user_text: `Email dev@example.com with key sk-proj-zzzzzzzzzzzzzzzzzzzzzzzzzz123456 and ${customSecret}`,
      });
    } catch (err) {
      conflictErr = err;
    }
    expect(conflictErr instanceof IdempotencyConflictError).toBe(true);

    const updated = store.updateTurnStatus(turn.turn_id, "succeeded", {
      reply_md: `Done. Token ${ghPat} stripped, docs at https://docs.example.com/guide`,
      completed_at: Date.now(),
    });
    expect(updated.reply_md).not.toContain(ghPat);
    expect(updated.reply_md).toContain("https://docs.example.com/guide");

    store.appendEvent({
      chat_id: "c-dlp",
      turn_id: turn.turn_id,
      kind: "delta",
      payload: { text: `leaked ${apiKey}`, api_key: "should-be-masked" },
    });
    store.saveCorrection({
      chat_id: "c-dlp",
      turn_id: turn.turn_id,
      quoted_text: `wrong ${customSecret}`,
      note: `never use ${ghPat}`,
    });

    const rawTurn = db.query<{ user_text: string; reply_md: string }>("SELECT user_text, reply_md FROM chat_turns WHERE turn_id = ?").get(turn.turn_id);
    const rawEvent = db.query<{ payload_json: string }>("SELECT payload_json FROM chat_events WHERE chat_id = ?").get("c-dlp");
    const rawCorr = db.query<{ quoted_text: string; note: string }>("SELECT quoted_text, note FROM chat_corrections WHERE chat_id = ?").get("c-dlp");

    const allStored = [rawTurn?.user_text, rawTurn?.reply_md, rawEvent?.payload_json, rawCorr?.quoted_text, rawCorr?.note].join("\n");
    expect(allStored).not.toContain(apiKey);
    expect(allStored).not.toContain(ghPat);
    expect(allStored).not.toContain(customSecret);
    expect(allStored).not.toContain("should-be-masked");
  });

  it("recalls verified episodes with md_path and verified_at date via FtsMemoryRecallProvider", async () => {
    const { env } = createIsolatedEnv();
    const cfg = loadConfig(env);
    const db = openDatabase(cfg.dbPath);
    cleanups.push(() => db.close());

    distillEpisode(
      { db, memoryDir: cfg.memoryDir },
      {
        episodeId: "ep-wal-lock",
        hostId: "local",
        repoSlug: "herdr-bot",
        harness: "claude",
        title: "Fix SQLite BUSY lock under WAL",
        goal: "Prevent SQLITE_BUSY during concurrent reads",
        summaryMd: "Enable PRAGMA busy_timeout=5000 and journal_mode=WAL.",
        pitfallsMd: "Do not omit busy_timeout on reader connections.",
        verifiedLevel: "verified",
        createdAt: Date.UTC(2026, 11, 10, 8, 0, 0),
      },
    );

    const store = new SqliteChatStore(db);
    const hub = new InboundHub();
    hub.register(new HerdrLocalChannelAdapter());
    const modelProvider = new DeterministicStreamModelProvider();
    const brain = new BrainEngine({
      store,
      hub,
      modelProvider,
      memoryRecall: new FtsMemoryRecallProvider(db),
    });

    await brain.runTurn({
      chat_id: "c-recall",
      client_msg_id: "m-recall-1",
      scope_repo: "herdr-bot",
      text: "How did we fix SQLite BUSY lock?",
    });

    const req = modelProvider.capturedRequests[0]!;
    expect(req.recalledMemories.length).toBeGreaterThanOrEqual(1);
    const hit = req.recalledMemories[0]!;
    expect(hit.md_path).toBe("episodes/2026-12/ep-wal-lock.md");
    expect(hit.verified_at).toBe("2026-12-10");
    expect(req.dynamicContext).toContain("episodes/2026-12/ep-wal-lock.md");
    expect(req.dynamicContext).toContain("2026-12-10");
  });

  it("serves stdio MCP initialize, tools/list, record_lesson, memory_search & repo_pitfalls in <100ms", async () => {
    const { env } = createIsolatedEnv();
    const cfg = loadConfig(env);
    const seedDb = openDatabase(cfg.dbPath);
    distillEpisode(
      { db: seedDb, memoryDir: cfg.memoryDir },
      {
        episodeId: "ep-pitfall-redis",
        hostId: "local",
        repoSlug: "payment-svc",
        harness: "codex",
        title: "Redis HTTP-503 circuit breaker pitfall",
        goal: "Stabilize payment retries",
        summaryMd: "Use exponential backoff on HTTP-503 responses.",
        pitfallsMd: "Never retry non-idempotent charge calls blindly.",
        userCorrections: ["Always attach idempotency key before retrying"],
        verifiedLevel: "pitfall",
        createdAt: Date.UTC(2026, 11, 9, 10, 0, 0),
      },
    );
    seedDb.close();

    const client = createSubprocessMcpClient(env);
    cleanups.push(() => client.close());

    const init = await client.call("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    expect(init.result.protocolVersion).toBe("2024-11-05");
    client.notify("notifications/initialized");

    const ping = await client.call("ping");
    expect(ping.result).toEqual({});

    const listed = await client.call("tools/list");
    const tools = listed.result.tools as Array<{ name: string }>;
    expect(tools.map((t) => t.name).sort()).toEqual([
      "board_upsert_item", "memory_search", "record_lesson", "repo_pitfalls",
      "run_cancel", "run_dispatch", "run_status", "worker_dispatch", "worker_status", "worker_stop",
    ]);

    // record_lesson with embedded secret -> must redact and persist
    const secret = "sk-ant-secretvalue12345678901234567890";
    const recorded = await client.call("tools/call", {
      name: "record_lesson",
      arguments: {
        title: "Bun serve WebSocket stop timeout",
        goal: "Avoid test teardown hang",
        summary_md: `Race server.stop(true) with 50ms timeout; ignore ${secret}`,
        pitfalls_md: "Awaiting server.stop(true) directly hangs after WS upgrade.",
        verified_level: "verified",
        repo_slug: "herdr-bot",
        user_corrections: ["Always race Bun server.stop(true)"],
      },
    });
    const recPayload = JSON.parse(((recorded.result.content as Array<{ text: string }>)[0]!).text) as Record<string, unknown>;
    expect(typeof recPayload.episode_id).toBe("string");
    expect(String(recPayload.md_path)).toContain("episodes/");
    const writtenMd = readFileSync(join(cfg.memoryDir, String(recPayload.md_path)), "utf8");
    expect(writtenMd).not.toContain(secret);
    expect(writtenMd).toContain("[REDACTED]");

    // memory_search latency < 100ms
    const searchCall = await client.call("tools/call", {
      name: "memory_search",
      arguments: { query: "HTTP-503 Redis", repo_slug: "payment-svc", limit: 5 },
    });
    expect(searchCall.latencyMs).toBeLessThan(100);
    const searchData = JSON.parse(((searchCall.result.content as Array<{ text: string }>)[0]!).text) as {
      episodes: Array<Record<string, unknown>>;
      user_preferences: string;
    };
    expect(searchData.episodes.length).toBeGreaterThanOrEqual(1);
    expect(searchData.episodes[0]?.episode_id).toBe("ep-pitfall-redis");
    expect(searchData.episodes[0]?.md_path).toBe("episodes/2026-12/ep-pitfall-redis.md");
    expect(searchData.episodes[0]?.verified_at).toBe("2026-12-09");
    expect(searchData.user_preferences).toContain("Always attach idempotency key");

    // repo_pitfalls latency < 100ms
    const pitfallsCall = await client.call("tools/call", {
      name: "repo_pitfalls",
      arguments: { repo_slug: "payment-svc" },
    });
    expect(pitfallsCall.latencyMs).toBeLessThan(100);
    const pitfallsData = JSON.parse(((pitfallsCall.result.content as Array<{ text: string }>)[0]!).text) as {
      repo_slug: string;
      pitfalls: Array<Record<string, unknown>>;
      user_corrections: string[];
      knowledge_md: string;
    };
    expect(pitfallsData.repo_slug).toBe("payment-svc");
    expect(pitfallsData.pitfalls.length).toBeGreaterThanOrEqual(1);
    expect(pitfallsData.user_corrections).toContain("Always attach idempotency key before retrying");
    expect(pitfallsData.knowledge_md).toContain("Redis HTTP-503");
  });

  it("applies the current DLP policy to existing episode, correction and Markdown data on recall", async () => {
    const { env } = createIsolatedEnv();
    const cfg = loadConfig(env);
    const secret = "fixture-legacy-lilac";
    const db = openDatabase(cfg.dbPath);
    try {
      distillEpisode({ db, memoryDir: cfg.memoryDir }, {
        episodeId: "legacy-recall", hostId: "local", repoSlug: "app", harness: "codex", verifiedLevel: "pitfall",
        title: "Legacy retry " + secret, goal: "Retry safely", summaryMd: "Historical summary " + secret,
        pitfallsMd: "Historical pitfall " + secret, userCorrections: ["Historical correction " + secret], createdAt: Date.now(),
      });
      expect(db.query("SELECT title FROM episodes").get()).toEqual({ title: "Legacy retry " + secret });
    } finally { db.close(); }
    writeFileSync(join(cfg.botDir, "bot.toml"), '[dlp]\nsecrets = [' + JSON.stringify(secret) + ']\n');
    const client = createSubprocessMcpClient(env);
    cleanups.push(() => client.close());
    const call = async (name: string, args: Record<string, unknown>) => (await client.call("tools/call", { name, arguments: args })).result;
    const [search, pitfalls] = await Promise.all([
      call("memory_search", { query: "historical", repo_slug: "app" }), call("repo_pitfalls", { repo_slug: "app" }),
    ]);
    expect(search.structuredContent).toMatchObject({ episodes: [{ title: "Legacy retry [REDACTED]",
      summary_md: "Historical summary [REDACTED]", pitfalls_md: "Historical pitfall [REDACTED]" }] });
    expect(pitfalls.structuredContent).toMatchObject({ user_corrections: ["Historical correction [REDACTED]"] });
    const reply = JSON.stringify([search, pitfalls]);
    expect(reply).not.toContain(secret);
    expect(reply).toContain("Historical correction [REDACTED]");
  });

  it("supports Content-Length framed JSON-RPC over duplex streams", async () => {
    const { env } = createIsolatedEnv();
    const cfg = loadConfig(env);
    const db = openDatabase(cfg.dbPath);
    cleanups.push(() => db.close());

    const input = new PassThrough();
    const output = new PassThrough();
    const server = createMcpServer({ db, memoryDir: cfg.memoryDir, input, output });
    server.start();
    cleanups.push(() => server.stop());

    const body = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping", params: {} });
    const responsePromise = new Promise<string>((resolveOut) => {
      let acc = "";
      output.on("data", (chunk: Buffer) => {
        acc += chunk.toString("utf8");
        if (acc.includes('"id":7')) resolveOut(acc);
      });
    });

    input.write(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`);
    const frame = await responsePromise;
    expect(frame).toContain("Content-Length:");
    expect(frame).toContain('"id":7');

    // Oversized Content-Length frame (> 4 MiB) must be rejected immediately with -32600
    const oversizedPromise = new Promise<string>((resolveOut) => {
      let acc = "";
      const onData = (chunk: Buffer) => {
        acc += chunk.toString("utf8");
        if (acc.includes("-32600")) {
          output.off("data", onData);
          resolveOut(acc);
        }
      };
      output.on("data", onData);
    });
    input.write(`Content-Length: ${5 * 1024 * 1024}\r\n\r\n{"jsonrpc":"2.0"}`);
    const errFrame = await oversizedPromise;
    expect(errFrame).toContain("-32600");
    expect(errFrame).toContain("Content-Length:");

    // Server remains healthy and handles subsequent valid frames after rejecting oversized frame
    const followUp = JSON.stringify({ jsonrpc: "2.0", id: 8, method: "ping", params: {} });
    const followUpPromise = new Promise<string>((resolveOut) => {
      let acc = "";
      const onData = (chunk: Buffer) => {
        acc += chunk.toString("utf8");
        if (acc.includes('"id":8')) {
          output.off("data", onData);
          resolveOut(acc);
        }
      };
      output.on("data", onData);
    });
    input.write(`Content-Length: ${Buffer.byteLength(followUp, "utf8")}\r\n\r\n${followUp}`);
    expect(await followUpPromise).toContain('"id":8');
  });

  it("manages bin/hc-bot.ts daemon start/status/stop, chat, recall, and atomic reply", () => {
    const { root, stateDir, env } = createIsolatedEnv();
    const runCli = (args: string[], extra?: { input?: string; env?: NodeJS.ProcessEnv }) =>
      spawnSync(BUN_BIN, ["run", CLI_PATH, ...args], {
        env: extra?.env ?? env,
        input: extra?.input,
        encoding: "utf8",
        timeout: 15_000,
      });

    cleanups.push(() => {
      runCli(["daemon", "stop"]);
    });

    const started = runCli(["daemon", "start"]);
    expect(started.status).toBe(0);
    const startJson = JSON.parse(started.stdout) as Record<string, unknown>;
    expect(startJson.ok).toBe(true);
    expect(Number(startJson.port)).toBeGreaterThan(0);

    const endpointPath = join(stateDir, "endpoint.json");
    expect(existsSync(endpointPath)).toBe(true);
    expect(statSync(endpointPath).mode & 0o777).toBe(0o600);

    const statusUp = runCli(["daemon", "status"]);
    expect(statusUp.status).toBe(0);
    const statusUpJson = JSON.parse(statusUp.stdout) as Record<string, unknown>;
    expect(statusUpJson.running).toBe(true);

    const chatOut = runCli(["chat", "hello from cli", "--chat", "cli-smoke"]);
    expect(chatOut.status).toBe(0);
    expect(chatOut.stdout).toContain("Understood: hello from cli");

    const requestedRepo = join(root, "first", "app");
    const otherRepo = join(root, "second", "app");
    const cfg = loadConfig(env);
    const db = openDatabase(cfg.dbPath, { recoverRunning: false });
    try {
      for (const [id, path] of [["requested", requestedRepo], ["unrelated", otherRepo]] as const) {
        mkdirSync(path, { recursive: true });
        distillEpisode({ db, memoryDir: cfg.memoryDir }, { episodeId: id, hostId: "local", repoSlug: "app", harness: "codex",
          title: "Hello CLI fixture", goal: "Read matching repository memory", summaryMd: "Hello from " + id,
          pitfallsMd: "Hello fixture pitfall", verifiedLevel: "pitfall", createdAt: Date.now(),
          gitCommits: [episodeScopeRecord({ bot_id: "main", scope: "repo_shared", canonical_repo_id: canonicalRepoId(path), source: "transcript" })] });
      }
    } finally { db.close(); }

    const recallOut = runCli(["recall", "--cwd", requestedRepo, "--query", "hello"]);
    expect(recallOut.status).toBe(0);
    const recallJson = JSON.parse(recallOut.stdout) as { episodes: { episode_id: string }[]; pitfalls: { episode_id: string }[]; user_preferences: unknown };
    expect(recallJson.episodes.map(({ episode_id }) => episode_id)).toEqual(["requested"]);
    expect(recallJson.pitfalls.map(({ episode_id }) => episode_id)).toEqual(["requested"]);
    expect(typeof recallJson.user_preferences).toBe("string");

    const stopped = runCli(["daemon", "stop"]);
    expect(stopped.status).toBe(0);
    const stopJson = JSON.parse(stopped.stdout) as Record<string, unknown>;
    expect(stopJson.stopped).toBe(true);

    const statusDown = runCli(["daemon", "status"]);
    expect(statusDown.status).toBe(0);
    const statusDownJson = JSON.parse(statusDown.stdout) as Record<string, unknown>;
    expect(statusDownJson.running).toBe(false);

    // hc-bot stats & skill list
    const statsRes = runCli(["stats"]);
    expect(statsRes.status).toBe(0);
    expect((JSON.parse(statsRes.stdout) as { totalRuns: number }).totalRuns).toBe(0);

    const skillListRes = runCli(["skill", "list"]);
    expect(skillListRes.status).toBe(0);
    expect(Array.isArray((JSON.parse(skillListRes.stdout) as { skills: unknown[] }).skills)).toBe(true);

    const workerKeepRes = runCli(["worker", "keep", "work-missing", "t9"]);
    expect(workerKeepRes.status).toBe(0);
    expect((JSON.parse(workerKeepRes.stdout) as { ok: boolean; kept: boolean }).ok).toBe(true);

    // hc-bot reply atomic write via stageWorkerReply inside 0700 HC_BOT_ATTEMPT_DIR
    const attemptDir = join(root, "attempt-1");
    const replyRes = runCli(
      ["reply", "--text-file", "-", "--choice", "合并", "--choice", "暂缓", "--diff-summary", "2 files changed"],
      {
        input: "All tests pass.",
        env: { ...env, HC_BOT_ATTEMPT_DIR: attemptDir },
      },
    );
    expect(replyRes.status).toBe(0);
    const replyPath = join(attemptDir, "reply.json");
    expect(statSync(attemptDir).mode & 0o777).toBe(0o700);
    expect(statSync(replyPath).mode & 0o777).toBe(0o600);
    const replyJson = JSON.parse(readFileSync(replyPath, "utf8")) as Record<string, unknown>;
    expect(replyJson.text).toBe("All tests pass.");
    expect(replyJson.choices).toEqual(["合并", "暂缓"]);
    expect(replyJson.diff_summary).toBe("2 files changed");
  });

  it("derives trusted BotContext from HERDR_BOT_ID/HERDR_BOT_CHAT_ID, scopes memory by allowedRepos, overrides forged chat_id, and blocks dispatch during run_summary", async () => {
    const { root, configDir, env } = createIsolatedEnv();
    const cfg = loadConfig(env);
    const allowedRepo = join(root, "allowed-repo");
    const secretRepo = join(root, "secret-repo");
    mkdirSync(allowedRepo, { recursive: true });
    mkdirSync(secretRepo, { recursive: true });
    const qaDir = join(configDir, "bots", "qa");
    mkdirSync(qaDir, { recursive: true });
    writeFileSync(
      join(qaDir, "bot.toml"),
      [
        'allowed_repos = [' + JSON.stringify(realpathSync(allowedRepo)) + ']',
        'allowed_tools = ["memory_search", "repo_pitfalls", "board_upsert_item", "run_dispatch", "run_status", "run_cancel"]',
        '[model]',
        'provider = "deterministic"',
        '',
      ].join("\n"),
    );

    const db = openDatabase(cfg.dbPath);
    cleanups.push(() => db.close());
    const store = new SqliteChatStore(db);
    store.ensureChat({ chat_id: "qa:trusted", bot_id: "qa" });

    distillEpisode(
      { db, memoryDir: cfg.memoryDir },
      {
        episodeId: "ep-allowed-1", hostId: "local", repoSlug: "allowed-repo", harness: "codex",
        title: "Allowed repo WAL note", goal: "g", summaryMd: "Use WAL in allowed repo",
        pitfallsMd: "Allowed pitfall", verifiedLevel: "pitfall", createdAt: Date.now(),
        gitCommits: [episodeScopeRecord({ bot_id: "main", scope: "repo_shared", canonical_repo_id: canonicalRepoId(allowedRepo), source: "transcript" })],
      },
    );
    distillEpisode(
      { db, memoryDir: cfg.memoryDir },
      {
        episodeId: "ep-secret-1", hostId: "local", repoSlug: "secret-repo", harness: "codex",
        title: "Secret repo WAL note", goal: "g", summaryMd: "Secret repo data must never leak",
        pitfallsMd: "Secret pitfall", verifiedLevel: "pitfall", createdAt: Date.now(),
        gitCommits: [episodeScopeRecord({ bot_id: "main", scope: "repo_shared", canonical_repo_id: canonicalRepoId(secretRepo), source: "transcript" })],
      },
    );

    const input = new PassThrough();
    const output = new PassThrough();
    const responses: Array<Record<string, unknown>> = [];
    let outBuf = "";
    output.on("data", (chunk: Buffer) => {
      outBuf += chunk.toString("utf8");
      const lines = outBuf.split("\n");
      outBuf = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) responses.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const server = createMcpServer({
      db,
      memoryDir: cfg.memoryDir,
      controls: new ControlPlane(db),
      input,
      output,
      configDir,
      env: { ...env, HERDR_BOT_ID: "qa", HERDR_BOT_CHAT_ID: "qa:trusted" },
    });
    server.start();
    cleanups.push(() => server.stop());

    const callRpc = async (id: number, name: string, args: Record<string, unknown>) => {
      input.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n");
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        const hit = responses.find((r) => r.id === id);
        if (hit) return hit;
        await Bun.sleep(5);
      }
      throw new Error(`Timed out waiting for MCP response id=${id}`);
    };

    // 1) memory_search & repo_pitfalls filter strictly by allowedRepos.
    const memRes = await callRpc(1, "memory_search", { query: "WAL" });
    const memContent = (memRes.result as { structuredContent: { episodes: Array<{ repo_slug: string }> } }).structuredContent;
    expect(memContent.episodes.map((e) => e.repo_slug)).toEqual(["allowed-repo"]);

    const secretPitfalls = await callRpc(2, "repo_pitfalls", { repo_slug: "secret-repo" });
    const secretContent = (secretPitfalls.result as { structuredContent: { pitfalls: unknown[] } }).structuredContent;
    expect(secretContent.pitfalls).toEqual([]);

    // 2) Forged chat_id on board_upsert_item is overwritten by trusted HERDR_BOT_CHAT_ID.
    const boardRes = await callRpc(3, "board_upsert_item", {
      chat_id: "victim-chat", kind: "task", status: "working", title: "Scoped MCP Item",
    });
    expect(boardRes.error).toBeUndefined();
    expect(db.query("SELECT chat_id, title FROM bot_items").get()).toEqual({ chat_id: "qa:trusted", title: "Scoped MCP Item" });
    const proposal = createOrcaItem(db, { chatId: "qa:trusted", kind: "skill_proposal", status: "needs_you", title: "Reviewed workflow" });
    for (const [id, args] of [[7, { kind: "skill_proposal", status: "done", title: "Fake proposal" }],
      [8, { item_id: proposal.itemId, kind: "task", status: "done", title: "Bypass review" }]] as const) {
      expect((await callRpc(id, "board_upsert_item", args)).error)
        .toEqual({ code: -32602, message: "Permission denied for tool: board_upsert_item" });
    }
    expect(db.query("SELECT kind, status, version FROM bot_items WHERE item_id = ?").get(proposal.itemId))
      .toEqual({ kind: "skill_proposal", status: "needs_you", version: proposal.version });
    expect(db.query("SELECT COUNT(*) AS count FROM bot_items").get()).toEqual({ count: 2 });

    // 3) run_dispatch succeeds during a normal user turn and uses trusted chat_id.
    const runOk = await callRpc(4, "run_dispatch", {
      chat_id: "victim-chat",
      objective: "Parallel check",
      dispatches: [{ repo_path: realpathSync(allowedRepo), title: "T1", task_spec: "check" }],
    });
    expect(runOk.error).toBeUndefined();
    const runData = (runOk.result as { structuredContent: { ok: boolean; run_id: string } }).structuredContent;
    expect(runData.ok).toBe(true);
    expect(db.query("SELECT initiator_bot_id, origin_chat_id FROM bot_runs WHERE run_id = ?").get(runData.run_id)).toEqual({
      initiator_bot_id: "qa", origin_chat_id: "qa:trusted",
    });

    // 4) Once a run_summary turn is running on qa:trusted, MCP rejects run_dispatch!
    db.run(
      "INSERT INTO chat_turns (turn_id, chat_id, client_msg_id, user_text, turn_kind, status)"
      + " VALUES ('turn-sum-running', 'qa:trusted', 'run_summary:r-lock', '[run:r-lock summary]', 'run_summary', 'running')",
    );
    const blocked = await callRpc(5, "run_dispatch", {
      objective: "Should be blocked during summary",
      dispatches: [{ repo_path: realpathSync(allowedRepo), title: "Loop", task_spec: "no" }],
    });
    expect(blocked.error).toBeDefined();
    expect((blocked.error as { message: string }).message).toContain("Permission denied for tool: run_dispatch");

    // 5) run_status still works during run_summary.
    const statusRes = await callRpc(6, "run_status", { run_id: runData.run_id });
    expect(statusRes.error).toBeUndefined();
  });
});
