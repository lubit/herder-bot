import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HerdrLocalChannelAdapter, InboundHub } from "../../src/chat/channel.ts";
import {
  SqliteChatStore,
  type ChatEventRecord,
  type ModelProvider,
  type ModelStreamRequest,
} from "../../src/chat/contracts.ts";
import { ChatServer } from "../../src/chat/server.ts";
import { ScopedBotTokens } from "../../src/core/bot-context.ts";
import { loadConfig, resolveGatewayConfig } from "../../src/core/config.ts";
import { openDatabase } from "../../src/core/db.ts";
import { resolveEffectiveEffort } from "../../src/core/model-effort.ts";
import { redactText } from "../../src/core/redact.ts";
import { BotRuntimeManager, resolveBotIdForChat } from "../../src/daemon/bot-runtime-manager.ts";
import { SqliteRunStore } from "../../src/worker/run-store.ts";

interface WsCollector {
  readonly messages: Array<Record<string, unknown>>;
  waitFor(predicate: (msg: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  sendJson(payload: Record<string, unknown>): void;
  close(): void;
}

function connectWs(url: string): Promise<WsCollector> {
  return new Promise((resolveConn, rejectConn) => {
    const ws = new WebSocket(url);
    const messages: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      predicate: (m: Record<string, unknown>) => boolean;
      resolve: (m: Record<string, unknown>) => void;
    }> = [];
    ws.addEventListener("message", (event) => {
      const parsed = JSON.parse(typeof event.data === "string" ? event.data : String(event.data)) as Record<string, unknown>;
      messages.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const waiter = waiters[i];
        if (waiter && waiter.predicate(parsed)) {
          waiters.splice(i, 1);
          waiter.resolve(parsed);
        }
      }
    });
    ws.addEventListener("error", (err) => rejectConn(err));
    ws.addEventListener("open", () => {
      resolveConn({
        messages,
        waitFor(predicate, timeoutMs = 4_000) {
          const hit = messages.find(predicate);
          if (hit) return Promise.resolve(hit);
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

function createWorkspace() {
  const root = mkdtempSync(join(tmpdir(), "herdr-bot-isolation-"));
  const configDir = join(root, "config");
  const stateDir = join(root, "state");
  const baseEnv: NodeJS.ProcessEnv = {
    HOME: root,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HERDR_BOT_CONFIG_DIR: configDir,
    HERDR_BOT_STATE_DIR: stateDir,
  };
  const mainConfig = loadConfig(baseEnv, "main");
  return { root, configDir, stateDir, baseEnv, mainConfig };
}

function seedBot(
  configDir: string,
  botId: string,
  files: { readonly toml: string; readonly soul: string; readonly memory: string },
): string {
  const botDir = join(configDir, "bots", botId);
  mkdirSync(botDir, { recursive: true });
  writeFileSync(join(botDir, "bot.toml"), files.toml);
  writeFileSync(join(botDir, "SOUL.md"), files.soul);
  writeFileSync(join(botDir, "MEMORY.md"), files.memory);
  return botDir;
}

describe("Track 1C BotRuntimeManager isolation, auth matrix, summary adoption & redaction", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("isolates SOUL, MEMORY, home, and credentials per bot and blocks non-main bots from inheriting global env keys", async () => {
    const { root, configDir, baseEnv, mainConfig } = createWorkspace();
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    writeFileSync(join(mainConfig.memoryDir, "USER.md"), "# User\nShared readonly user preferences.\n");
    seedBot(configDir, "main", {
      toml: '[model]\nprovider = "gateway"\nmodel = "shared-model"\n',
      soul: "# Main Bot\nMain persona rules.\n",
      memory: "# Main Memory\nMain-only memory fact.\n",
    });
    const alphaDir = seedBot(configDir, "alpha", {
      toml: [
        'home = "./alpha-home"',
        '[model]',
        'provider = "gateway"',
        'model = "shared-model"',
        '[gateway]',
        'base_url = "https://alpha-gateway.example/v1"',
        'format = "anthropic"',
        'api_key = "sk-alpha-own-secret-1234567890"',
        '[dlp]',
        'secrets = ["alpha-private-token"]',
        '',
      ].join("\n"),
      soul: "# Alpha Bot\nAlpha persona rules.\n",
      memory: "# Alpha Memory\nAlpha-only memory fact.\n",
    });
    const betaDir = seedBot(configDir, "beta", {
      toml: [
        'home = "./beta-home"',
        '[model]',
        'provider = "gateway"',
        'model = "shared-model"',
        '[dlp]',
        'secrets = ["beta-private-token"]',
        '',
      ].join("\n"),
      soul: "# Beta Bot\nBeta persona rules.\n",
      memory: "# Beta Memory\nBeta-only memory fact.\n",
    });

    const envWithGlobalKeys: NodeJS.ProcessEnv = {
      ...baseEnv,
      HERDR_BOT_MODEL: "codex",
      HERDR_BOT_GATEWAY_URL: "https://global-main.example/v1",
      HERDR_BOT_GATEWAY_API_KEY: "sk-global-main-secret-9999999999",
      ANTHROPIC_BASE_URL: "https://global-anth.example/v1",
      ANTHROPIC_API_KEY: "sk-ant-global-secret-88888888888888",
      OPENAI_BASE_URL: "https://global-openai.example/v1",
      OPENAI_API_KEY: "sk-openai-global-secret-7777777777",
    };

    const db = openDatabase(mainConfig.dbPath);
    cleanups.push(() => db.close());
    const store = new SqliteChatStore(db);
    const hub = new InboundHub();
    hub.register(new HerdrLocalChannelAdapter());

    const seenRequests = new Map<string, ModelStreamRequest>();
    const runtimes = new BotRuntimeManager({
      db,
      store,
      hub,
      env: envWithGlobalKeys,
      baseConfig: mainConfig,
      createModelProvider: (botId) => ({
        id: "deterministic",
        async *stream(req) {
          seenRequests.set(botId, req);
          yield { kind: "delta", text: `reply-from-${botId}` };
        },
      }),
    });
    cleanups.push(() => runtimes.closeAll());

    const mainRt = runtimes.get("main");
    const alphaRt = runtimes.get("alpha");
    const betaRt = runtimes.get("beta");

    // Independent home directories.
    expect(alphaRt.config.home).toBe(resolve(alphaDir, "./alpha-home"));
    expect(betaRt.config.home).toBe(resolve(betaDir, "./beta-home"));
    expect(mainRt.config.home).not.toBe(alphaRt.config.home);
    expect(alphaRt.config.home).not.toBe(betaRt.config.home);

    // Same model configured in bot.toml, independent credential resolution (verify via fresh manager without injected modelProvider).
    const cfgRuntimes = new BotRuntimeManager({ db, store, hub, env: envWithGlobalKeys, baseConfig: mainConfig });
    cleanups.push(() => cfgRuntimes.closeAll());
    expect(cfgRuntimes.get("alpha").providers.catalog().active).toEqual({ provider: "gateway", model: "shared-model", effort: "" });
    expect(cfgRuntimes.get("beta").providers.catalog().active).toEqual({ provider: "gateway", model: "shared-model", effort: "" });
    // main inherits global HERDR_BOT_MODEL=codex and global gateway credentials; non-main bots do NOT.
    expect(cfgRuntimes.get("main").providers.catalog().active.provider).toBe("codex");
    expect(mainRt.providers.catalog().providers.find((p) => p.id === "gateway")?.installed).toBe(true);
    expect(alphaRt.providers.catalog().providers.find((p) => p.id === "gateway")?.installed).toBe(true);
    expect(betaRt.providers.catalog().providers.find((p) => p.id === "gateway")?.installed).toBe(false);
    expect(resolveGatewayConfig(betaRt.config.bot.gateway, envWithGlobalKeys, "beta")).toBeNull();
    expect(resolveGatewayConfig(mainRt.config.bot.gateway, envWithGlobalKeys, "main")?.apiKey)
      .toBe("sk-global-main-secret-9999999999");

    // Secrets are isolated per bot (no cross-bot or global leakage into non-main).
    expect(alphaRt.secrets).toContain("sk-alpha-own-secret-1234567890");
    expect(alphaRt.secrets).not.toContain("sk-global-main-secret-9999999999");
    expect(alphaRt.secrets).not.toContain("beta-private-token");
    expect(betaRt.secrets).toContain("beta-private-token");
    expect(betaRt.secrets).not.toContain("sk-global-main-secret-9999999999");
    expect(betaRt.secrets).not.toContain("sk-alpha-own-secret-1234567890");

    // Independent SOUL/MEMORY with shared readonly USER.md; chats.bot_id is authoritative (not chat_id prefix).
    store.ensureChat({ chat_id: "alpha:actually-beta", bot_id: "beta" });
    expect(resolveBotIdForChat(db, "alpha:actually-beta")).toBe("beta");
    expect(runtimes.forChat("alpha:actually-beta").botId).toBe("beta");

    store.ensureChat({ chat_id: "c-alpha", bot_id: "alpha" });
    store.ensureChat({ chat_id: "c-beta", bot_id: "beta" });
    const alphaPrefix = await alphaRt.brain.getFrozenPrefix("c-alpha");
    const betaPrefix = await betaRt.brain.getFrozenPrefix("c-beta");

    expect(alphaPrefix.content).toContain("Alpha persona rules.");
    expect(alphaPrefix.content).toContain("Alpha-only memory fact.");
    expect(alphaPrefix.content).toContain("Shared readonly user preferences.");
    expect(alphaPrefix.content).not.toContain("Beta persona rules.");
    expect(betaPrefix.content).toContain("Beta persona rules.");
    expect(betaPrefix.content).toContain("Beta-only memory fact.");
    expect(betaPrefix.content).toContain("Shared readonly user preferences.");
    expect(betaPrefix.content).not.toContain("Alpha persona rules.");
    expect(alphaPrefix.hash).not.toBe(betaPrefix.hash);

    // Executing turns routes to each bot's own brain & provider.
    await alphaRt.brain.runTurn({ chat_id: "c-alpha", client_msg_id: "m-a", text: "hi alpha", provider: "deterministic" });
    await betaRt.brain.runTurn({ chat_id: "c-beta", client_msg_id: "m-b", text: "hi beta", provider: "deterministic" });
    expect(seenRequests.get("alpha")?.frozenPrefix).toContain("Alpha persona rules.");
    expect(seenRequests.get("beta")?.frozenPrefix).toContain("Beta persona rules.");
  });

  it("scopes model switching per bot without affecting another bot's bot.toml, thread sessions, or notices", async () => {
    const { root, configDir, stateDir, baseEnv, mainConfig } = createWorkspace();
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const alphaDir = seedBot(configDir, "alpha", {
      toml: '[model]\nprovider = "codex"\nmodel = "alpha-v1"\neffort = "low"\n',
      soul: "# Alpha\n",
      memory: "# Alpha Mem\n",
    });
    const betaDir = seedBot(configDir, "beta", {
      toml: '[model]\nprovider = "codex"\nmodel = "beta-v1"\neffort = "medium"\n',
      soul: "# Beta\n",
      memory: "# Beta Mem\n",
    });

    const db = openDatabase(mainConfig.dbPath);
    cleanups.push(() => db.close());
    const store = new SqliteChatStore(db);
    const hub = new InboundHub();
    const localAdapter = new HerdrLocalChannelAdapter();
    hub.register(localAdapter);
    const runtimes = new BotRuntimeManager({ db, store, hub, env: baseEnv, baseConfig: mainConfig });
    const runStore = new SqliteRunStore(db);
    const server = new ChatServer({
      store, hub, localAdapter, runtimes, runStore, db,
      botDir: mainConfig.botDir, configDir, memoryDir: mainConfig.memoryDir,
      endpointPath: join(stateDir, "endpoint.json"),
    });
    cleanups.push(async () => {
      await server.stop();
      await runtimes.closeAll();
      await hub.stopAll();
    });
    const started = await server.start();
    const base = `http://127.0.0.1:${started.port}`;
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${started.token}` };

    store.ensureChat({ chat_id: "alpha-src", bot_id: "alpha" });
    store.ensureChat({ chat_id: "alpha-peer", bot_id: "alpha" });
    store.ensureChat({ chat_id: "beta-active", bot_id: "beta" });
    db.run(
      "INSERT INTO bot_thread_sessions (chat_id, bot_id, provider, model, effort, native_session_id, status, created_at, updated_at)"
      + " VALUES ('alpha-peer', 'alpha', 'codex', 'alpha-v1', 'low', 's-a', 'running', 1, 1),"
      + " ('beta-active', 'beta', 'codex', 'beta-v1', 'medium', 's-b', 'running', 1, 1)",
    );

    const wsAlpha = await connectWs(`ws://127.0.0.1:${started.port}/v1/ws`);
    const wsBeta = await connectWs(`ws://127.0.0.1:${started.port}/v1/ws`);
    cleanups.push(() => { wsAlpha.close(); wsBeta.close(); });
    wsAlpha.sendJson({ type: "auth", token: started.token, chat_id: "alpha-peer" });
    wsBeta.sendJson({ type: "auth", token: started.token, chat_id: "beta-active" });
    const authAlpha = await wsAlpha.waitFor((m) => m.type === "auth_ok");
    const authBeta = await wsBeta.waitFor((m) => m.type === "auth_ok");
    expect(authAlpha.active_model).toEqual({ provider: "codex", model: "alpha-v1", effort: "low" });
    expect(authBeta.active_model).toEqual({ provider: "codex", model: "beta-v1", effort: "medium" });

    // Mismatched bot_id vs source_chat_id owner must be rejected with 409.
    const mismatch = await fetch(`${base}/v1/models/select`, {
      method: "POST", headers,
      body: JSON.stringify({ provider: "claude", model: "bad", source_chat_id: "alpha-src", bot_id: "beta" }),
    });
    expect(mismatch.status).toBe(409);

    // Switch Alpha's model via source_chat_id (resolved via chats.bot_id='alpha').
    const res = await fetch(`${base}/v1/models/select`, {
      method: "POST", headers,
      body: JSON.stringify({ provider: "claude", model: "claude-alpha-2", effort: "xhigh", source_chat_id: "alpha-src" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      bot_id: "alpha",
      active: { provider: "claude", model: "claude-alpha-2", effort: "xhigh" },
      effective_effort: resolveEffectiveEffort("claude", "xhigh"),
    });

    // Alpha peer receives system_notice with bot_id='alpha'; Beta receives NOTHING.
    const alphaNotice = await wsAlpha.waitFor((m) => m.kind === "system_notice");
    expect(alphaNotice.payload).toEqual({
      text: "已切换引擎为 claude · claude-alpha-2 · xhigh",
      provider: "claude",
      model: "claude-alpha-2",
      effort: "xhigh",
      bot_id: "alpha",
    });
    await Bun.sleep(40);
    expect(wsBeta.messages.filter((m) => m.kind === "system_notice")).toEqual([]);
    expect(store.listEventsAfter("beta-active", 0)).toEqual([]);
    expect(store.listEventsAfter("alpha-src", 0)).toEqual([]);

    // bot.toml and bot_thread_sessions are isolated per bot.
    expect(Bun.TOML.parse(readFileSync(join(alphaDir, "bot.toml"), "utf8"))).toEqual({
      model: { provider: "claude", model: "claude-alpha-2", effort: "xhigh", by_agent: { codex: "alpha-v1", claude: "claude-alpha-2" } },
    });
    expect(Bun.TOML.parse(readFileSync(join(betaDir, "bot.toml"), "utf8"))).toEqual({
      model: { provider: "codex", model: "beta-v1", effort: "medium" },
    });
    expect(db.query("SELECT chat_id, bot_id, provider, model, effort FROM bot_thread_sessions ORDER BY chat_id").all()).toEqual([
      { chat_id: "alpha-peer", bot_id: "alpha", provider: "claude", model: "claude-alpha-2", effort: "xhigh" },
      { chat_id: "beta-active", bot_id: "beta", provider: "codex", model: "beta-v1", effort: "medium" },
    ]);

    // GET /v1/models?bot_id= returns each bot's own active model.
    const alphaCatalog = await (await fetch(`${base}/v1/models?bot_id=alpha`, { headers })).json() as Record<string, unknown>;
    const betaCatalog = await (await fetch(`${base}/v1/models?bot_id=beta`, { headers })).json() as Record<string, unknown>;
    expect(alphaCatalog.bot_id).toBe("alpha");
    expect(alphaCatalog.active).toEqual({ provider: "claude", model: "claude-alpha-2", effort: "xhigh" });
    expect(betaCatalog.bot_id).toBe("beta");
    expect(betaCatalog.active).toEqual({ provider: "codex", model: "beta-v1", effort: "medium" });
  });

  it("enforces EndpointAuthorizationMatrix: rejects ScopedBotTokens with 403 on human-only endpoints", async () => {
    const { root, configDir, stateDir, baseEnv, mainConfig } = createWorkspace();
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    seedBot(configDir, "alpha", { toml: '[model]\nprovider = "deterministic"\n', soul: "# Alpha\n", memory: "" });
    seedBot(configDir, "beta", { toml: '[model]\nprovider = "deterministic"\n', soul: "# Beta\n", memory: "" });

    const db = openDatabase(mainConfig.dbPath);
    cleanups.push(() => db.close());
    const store = new SqliteChatStore(db);
    const hub = new InboundHub();
    const localAdapter = new HerdrLocalChannelAdapter();
    hub.register(localAdapter);
    const runtimes = new BotRuntimeManager({ db, store, hub, env: baseEnv, baseConfig: mainConfig });
    const runStore = new SqliteRunStore(db);
    const botTokens = new ScopedBotTokens();
    const server = new ChatServer({
      store, hub, localAdapter, runtimes, runStore, botTokens, db,
      botDir: mainConfig.botDir, configDir, memoryDir: mainConfig.memoryDir,
      endpointPath: join(stateDir, "endpoint.json"),
    });
    cleanups.push(async () => {
      await server.stop();
      await runtimes.closeAll();
      await hub.stopAll();
    });
    const started = await server.start();
    const base = `http://127.0.0.1:${started.port}`;

    // Seed one run for alpha and one for beta.
    store.ensureChat({ chat_id: "alpha:home", bot_id: "alpha" });
    store.ensureChat({ chat_id: "beta:home", bot_id: "beta" });
    const alphaTurn = store.submitTurn({ chat_id: "alpha:home", client_msg_id: "cm-a-1", user_text: "run A" }).turn;
    const betaTurn = store.submitTurn({ chat_id: "beta:home", client_msg_id: "cm-b-1", user_text: "run B" }).turn;
    runStore.createRun({
      origin: { botId: "alpha", chatId: "alpha:home", turnId: alphaTurn.turn_id, turnKind: "user", principal: "bot" },
      objective: "Alpha run",
      delegationDepth: 0,
      dispatches: [{ target_kind: "worker", target_agent: "codex", repo_path: root, title: "A", task_spec: "do A" }],
    });
    runStore.createRun({
      origin: { botId: "beta", chatId: "beta:home", turnId: betaTurn.turn_id, turnKind: "user", principal: "bot" },
      objective: "Beta run",
      delegationDepth: 0,
      dispatches: [{ target_kind: "worker", target_agent: "codex", repo_path: root, title: "B", task_spec: "do B" }],
    });

    const alphaToken = botTokens.issue({ botId: "alpha", chatId: "alpha:home", turnId: "turn-1", turnKind: "user" });
    const botHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${alphaToken}` };
    const badHeaders = { "Content-Type": "application/json", Authorization: "Bearer sb1.invalid.0000000000000000000000000000000000000000000" };

    // Invalid bot token -> 401.
    expect((await fetch(`${base}/v1/orca/runs`, { headers: badHeaders })).status).toBe(401);

    // Human-only mutation endpoints -> 403 for ScopedBotTokens.
    expect((await fetch(`${base}/v1/models/select`, {
      method: "POST", headers: botHeaders, body: JSON.stringify({ provider: "codex", model: "x", bot_id: "alpha" }),
    })).status).toBe(403);
    expect((await fetch(`${base}/v1/orca/runs/answer`, {
      method: "POST", headers: botHeaders, body: JSON.stringify({ question_id: "q1", version: 1, text: "yes" }),
    })).status).toBe(403);
    expect((await fetch(`${base}/v1/orca/runs/cancel`, {
      method: "POST", headers: botHeaders, body: JSON.stringify({ run_id: "r1" }),
    })).status).toBe(403);
    expect((await fetch(`${base}/v1/orca/items/action`, {
      method: "POST", headers: botHeaders, body: JSON.stringify({ item_id: "i1", action: "approve" }),
    })).status).toBe(403);

    // Bot-allowed GET /v1/orca/runs -> 200, strictly clamped to principal.botId='alpha' even when requesting bot_id=beta.
    const runsRes = await fetch(`${base}/v1/orca/runs?bot_id=beta`, { headers: botHeaders });
    expect(runsRes.status).toBe(200);
    const runsBody = await runsRes.json() as { ok: boolean; runs: Array<{ run: { initiator_bot_id: string } }> };
    expect(runsBody.ok).toBe(true);
    expect(runsBody.runs).toHaveLength(1);
    expect(runsBody.runs[0]?.run.initiator_bot_id).toBe("alpha");
  });

  it("executes run_summary via adoptQueuedTurn and protects it from abortChat and cancelTurn", async () => {
    const { root, configDir, baseEnv, mainConfig } = createWorkspace();
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    seedBot(configDir, "alpha", { toml: '[model]\nprovider = "deterministic"\n', soul: "# Alpha\n", memory: "" });

    const db = openDatabase(mainConfig.dbPath);
    cleanups.push(() => db.close());
    const store = new SqliteChatStore(db);
    const hub = new InboundHub();
    const localAdapter = new HerdrLocalChannelAdapter();
    hub.register(localAdapter);
    const emitted: ChatEventRecord[] = [];
    cleanups.push(localAdapter.subscribe(({ event }) => { emitted.push(event); }));

    const summaryStarted = Promise.withResolvers<void>();
    const releaseSummary = Promise.withResolvers<void>();
    const gatedProvider: ModelProvider = {
      id: "deterministic",
      async *stream(req) {
        if (req.userText.includes("<untrusted_run_results>")) {
          summaryStarted.resolve();
          await releaseSummary.promise;
          yield { kind: "delta", text: "Consolidated run summary: all tasks passed." };
          return;
        }
        yield { kind: "delta", text: "normal user reply" };
      },
    };

    const runtimes = new BotRuntimeManager({
      db, store, hub, env: baseEnv, baseConfig: mainConfig, modelProvider: gatedProvider,
    });
    cleanups.push(() => runtimes.closeAll());

    const runStore = new SqliteRunStore(db);
    store.ensureChat({ chat_id: "alpha-summary-chat", bot_id: "alpha" });
    const originTurn = store.submitTurn({ chat_id: "alpha-summary-chat", client_msg_id: "cm-sum-1", user_text: "verify" }).turn;
    const created = runStore.createRun({
      origin: { botId: "alpha", chatId: "alpha-summary-chat", turnId: originTurn.turn_id, turnKind: "user", principal: "bot" },
      objective: "Verify summary protection",
      delegationDepth: 0,
      dispatches: [{ target_kind: "worker", target_agent: "codex", repo_path: root, title: "Task 1", task_spec: "Run tests" }],
    });
    const dispatch = created.dispatches[0]!;
    const attemptId = dispatch.current_attempt_id!;
    runStore.claimDispatch(dispatch.dispatch_id, attemptId);
    db.run(
      "INSERT INTO bot_work (work_id, source, external_id, generation, run_id, attempt_id, host_id, terminal_id, current, created_at)"
      + " VALUES ('w-sum-1', 'run', ?, 1, 'r-sum', ?, 'local', 't-sum-1', 1, ?)",
      dispatch.dispatch_id, attemptId, Date.now(),
    );
    expect(runStore.bindWorker(dispatch.dispatch_id, attemptId, "w-sum-1")).not.toBeNull();
    const outcome = runStore.applyWorkerEvent(dispatch.dispatch_id, attemptId, {
      protocol_version: 1, event_id: "ev_done_0001", seq: 1, kind: "done", text: "Task 1 complete",
    });
    expect(outcome).toBe("applied");

    const updatedRun = runStore.getRun(created.run.run_id)!;
    const summaryTurnId = updatedRun.run.summary_turn_id!;
    expect(summaryTurnId).toBeTruthy();
    expect(updatedRun.run.status).toBe("synthesizing");

    // Start run_summary via adoptQueuedTurn and attempt to cancel/abort mid-flight.
    const summaryPromise = runtimes.adoptQueuedTurn("alpha", summaryTurnId);
    await summaryStarted.promise;

    expect(runtimes.cancelTurn("alpha-summary-chat", summaryTurnId)).toBeNull();
    expect(runtimes.cancelTurn("alpha-summary-chat")).toBeNull();
    await runtimes.get("alpha").brain.abortChat("alpha-summary-chat");

    // Turn must still be running, not interrupted.
    expect(store.getTurn(summaryTurnId)?.status).toBe("running");

    releaseSummary.resolve();
    const completed = await summaryPromise;
    expect(completed?.status).toBe("succeeded");
    expect(completed?.turn_kind).toBe("run_summary");
    expect(completed?.reply_md).toContain("Consolidated run summary: all tasks passed.");
    expect(runStore.getRun(created.run.run_id)?.run.status).toBe("completed");
    expect(emitted.some((ev) => ev.kind === "turn_done" && ev.turn_id === summaryTurnId && ev.payload.turn_kind === "run_summary")).toBe(true);
  });

  it("recovers orphaned queued user turns once on daemon restart and leaves queued summaries for the supervisor", async () => {
    const { root, configDir, baseEnv, mainConfig } = createWorkspace();
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    seedBot(configDir, "alpha", { toml: '[model]\nprovider = "deterministic"\n', soul: "# Alpha\n", memory: "" });
    const seed = openDatabase(mainConfig.dbPath);
    const initial = new SqliteChatStore(seed);
    const chat_id = "alpha:restart";
    initial.ensureChat({ chat_id, bot_id: "alpha" });
    const user = initial.submitTurn({ chat_id, client_msg_id: "orphan", user_text: "queued before the restart" }).turn;
    const summary = initial.submitTurn({ chat_id, client_msg_id: "summary", user_text: "queued summary", turn_kind: "run_summary" }).turn;
    const lastSeq = initial.appendEvent({ chat_id, turn_id: user.turn_id, kind: "user_msg", payload: { text: user.user_text } }).seq;
    seed.close();

    const db = openDatabase(mainConfig.dbPath);
    cleanups.push(() => db.close());
    const store = new SqliteChatStore(db);
    const hub = new InboundHub();
    const runtimes = new BotRuntimeManager({ db, store, hub, env: baseEnv, baseConfig: mainConfig });
    cleanups.push(() => runtimes.closeAll());
    expect(runtimes.recoverInterruptedTurns()).toBe(1);
    expect(runtimes.recoverInterruptedTurns()).toBe(0);
    expect(store.getTurn(user.turn_id)).toMatchObject({ status: "interrupted", started_at: null });
    expect(store.getTurn(user.turn_id)?.completed_at).toBeGreaterThan(0);
    expect(store.getTurn(summary.turn_id)?.status).toBe("queued");
    const replay = store.listEventsAfter(chat_id, lastSeq);
    expect(replay).toHaveLength(1);
    expect(replay[0]).toMatchObject({ turn_id: user.turn_id, kind: "turn_done", payload: { status: "interrupted", turn_kind: "user" } });
  });

  it("redacts a 64 KiB continuous lowercase string in under 100ms without catastrophic backtracking", () => {
    const bulk = "a".repeat(65_536);
    const start = performance.now();
    const output = redactText(bulk, ["top-secret-token"]);
    const elapsedMs = performance.now() - start;
    expect(output).toBe(bulk);
    expect(elapsedMs).toBeLessThan(100);

    const withSecret = `${bulk} token=supersecret123456 top-secret-token`;
    const start2 = performance.now();
    const redacted = redactText(withSecret, ["top-secret-token"]);
    const elapsedMs2 = performance.now() - start2;
    expect(redacted).not.toContain("supersecret123456");
    expect(redacted).not.toContain("top-secret-token");
    expect(elapsedMs2).toBeLessThan(100);
  });
});
