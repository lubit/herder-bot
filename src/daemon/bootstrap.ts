import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { chmodSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HerdrLocalChannelAdapter, InboundHub } from "../chat/channel.ts";
import { SqliteChatStore } from "../chat/contracts.ts";
import { ChatServer, type StartedServerInfo } from "../chat/server.ts";
import { ScopedBotTokens } from "../core/bot-context.ts";
import { findBotDirectory, listBots } from "../core/bot-registry.ts";
import { collectRuntimeSecrets, type BotConfig } from "../core/config.ts";
import { openDatabase } from "../core/db.ts";
import { HcClient } from "../core/hc-client.ts";
import { redactText } from "../core/redact.ts";
import { reflectionContextForConfig, runReflection } from "../evolution/reflection.ts";
import { knownCanonicalRepoIds } from "../memory/context.ts";
import { commitMemoryGc, reconcileMemory } from "../memory/distiller.ts";
import { Harvester, startHookListener } from "../memory/harvester.ts";
import { DAY } from "../memory/memory-items.ts";
import { ControlPlane } from "../worker/control-plane.ts";
import { WorkerDispatcher } from "../worker/dispatcher.ts";
import { pollWorkerReplies } from "../worker/reply.ts";
import { homeChatIdForBot, SqliteRunStore } from "../worker/run-store.ts";
import { RunSupervisor } from "../worker/run-supervisor.ts";
import { ThreadManager } from "../worker/thread-manager.ts";
import { BotRuntimeManager, resolveBotIdForChat } from "./bot-runtime-manager.ts";

export interface DaemonService {
  readonly name: string;
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
  tick?(): void | Promise<void>;
}

interface DaemonOptions {
  readonly config: BotConfig;
  readonly onReady: (info: Pick<StartedServerInfo, "pid" | "port" | "endpointPath">) => void;
  readonly onError: (message: string) => void;
}

class DaemonServiceRegistry {
  private readonly started: DaemonService[] = [];
  private readonly inFlight = new Map<DaemonService, Promise<void>>();

  constructor(
    private readonly services: readonly DaemonService[],
    private readonly reportError: (service: string, error: unknown) => void,
  ) {}

  async start(signal: AbortSignal): Promise<void> {
    for (const service of this.services) {
      if (signal.aborted) return;
      this.started.push(service);
      await service.start();
    }
  }

  tick(): void {
    for (const service of this.started) {
      if (!service.tick || this.inFlight.has(service)) continue;
      const task = Promise.resolve().then(() => service.tick?.())
        .catch((error: unknown) => this.reportError(service.name, error))
        .finally(() => this.inFlight.delete(service));
      this.inFlight.set(service, task.then(() => undefined));
    }
  }

  async stop(): Promise<void> {
    // Close ingress first, then drain work that may still use the database and channels.
    for (const service of this.started) {
      const outcomes = await Promise.allSettled([
        Promise.resolve().then(() => service.stop()),
        this.inFlight.get(service),
      ]);
      for (const outcome of outcomes) {
        if (outcome.status === "rejected") this.reportError(service.name, outcome.reason);
      }
    }
  }
}

function createChatRuntime(
  db: Database,
  config: BotConfig,
  secrets: readonly string[],
  signal: AbortSignal,
  reportError: (service: string, error: unknown) => void,
) {
  const store = new SqliteChatStore(db, { secrets });
  const hub = new InboundHub();
  const localAdapter = new HerdrLocalChannelAdapter();
  hub.register(localAdapter);

  const hc = new HcClient();
  const botTokens = new ScopedBotTokens();
  const runStore = new SqliteRunStore(db, {
    secrets,
    onChatEvent: (chatId, event) => {
      void hub.deliver({ channel: localAdapter.id, chat_id: chatId, event }).catch(() => undefined);
    },
  });
  const dispatcher = new WorkerDispatcher(db, hc, { stateDir: config.stateDir, configDir: config.configDir, secrets });
  const controlPlane = new ControlPlane(db, dispatcher, secrets, runStore);
  const runtimes = new BotRuntimeManager({
    db,
    store,
    hub,
    baseConfig: config,
    env: process.env,
    controlPlane,
    persistent: true,
  });
  const supervisor = new RunSupervisor({
    db,
    store: runStore,
    dispatcher,
    secrets,
    wakeSummaryTurn: (botId, turnId) => {
      void runtimes.adoptQueuedTurn(botId, turnId).catch((error) => reportError("Run summary", error));
    },
    onError: (error) => reportError("Run supervisor", error),
  });

  const pendingWarmups = new Map<string, symbol>();
  const threads = new ThreadManager(db, store, hc, {
    botDir: config.botDir,
    stateDir: config.stateDir,
    secrets,
    defaultModel: (_chatId, botId) => findBotDirectory(config.configDir, botId)
      ? runtimes.get(botId).providers.catalog().active
      : { provider: "auto", model: "", effort: "" },
    onSelectModel: (selection, chatId) => { server.selectModel(selection, chatId, resolveBotIdForChat(db, chatId)); },
    publishNotice: (chatId, message, meta) => {
      const botId = resolveBotIdForChat(db, chatId);
      const event = store.appendEvent({
        chat_id: chatId,
        kind: "system_notice",
        payload: {
          text: message,
          bot_id: botId,
          ...(meta ? { ...meta, effort: meta.effort ?? "" } : {}),
        },
      });
      void hub.deliver({ channel: localAdapter.id, chat_id: chatId, event }).catch(() => undefined);
    },
    onOpenSession: ({ chatId, reset, provider, model, effort }) => {
      if (signal.aborted) return;
      const runtime = runtimes.forChat(chatId);
      if (reset) runtime.providers.closeChat(chatId);
      const warmup = Symbol();
      pendingWarmups.set(chatId, warmup);
      void runtime.brain.getFrozenPrefix(chatId)
        .then((prefix) => {
          if (!signal.aborted && pendingWarmups.get(chatId) === warmup) {
            runtime.brain.warmChatPrefix(chatId, prefix, { provider, model, effort });
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (pendingWarmups.get(chatId) === warmup) pendingWarmups.delete(chatId);
        });
    },
    onBeforeStopSession: (chatId) => runtimes.forChat(chatId).brain.abortChat(chatId),
    onStopSession: (chatId) => {
      pendingWarmups.delete(chatId);
      const botId = resolveBotIdForChat(db, chatId);
      if (runtimes.has(botId)) runtimes.get(botId).providers.closeChat(chatId);
    },
  });

  const server = new ChatServer({
    store,
    hub,
    localAdapter,
    runtimes,
    runStore,
    botTokens,
    db,
    threads,
    botDir: config.botDir,
    configDir: config.configDir,
    memoryDir: config.memoryDir,
    reflectionRepositories: (botId) => reflectionContextForConfig(db, config, secrets, process.env).repositories(botId),
    secrets,
    controlPlane,
    deliverPendingAnswers: () => supervisor.deliverPendingAnswers(),
    stopWorker: (workId) => dispatcher.control(workId, { kind: "kill" }),
    endpointPath: join(config.stateDir, "endpoint.json"),
    host: "127.0.0.1",
    port: 0,
  });
  return { runtimes, supervisor, dispatcher, hub, server, threads, store, localAdapter };
}

function writePidFile(path: string): void {
  const temporary = path + ".tmp." + process.pid + "." + randomBytes(6).toString("hex");
  writeFileSync(temporary, String(process.pid) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
  try {
    chmodSync(temporary, 0o600);
    renameSync(temporary, path);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
}

function removePidFile(path: string): void {
  try {
    if (readFileSync(path, "utf8").trim() === String(process.pid)) unlinkSync(path);
  } catch { /* The PID file may already have been removed. */ }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function serveDaemon(db: Database, secrets: readonly string[], options: DaemonOptions): Promise<void> {
  const { config, onReady, onError } = options;
  reconcileMemory({ db, memoryDir: config.memoryDir, secrets });
  const stopping = new AbortController();
  const { promise: stopped, resolve: resolveStopped } = Promise.withResolvers<void>();
  const requestStop = () => { stopping.abort(); resolveStopped(); };
  const reportError = (service: string, error: unknown) => onError(service + ": " + redactText(describeError(error), secrets));
  const { runtimes, supervisor, dispatcher, hub, server, threads, store, localAdapter } = createChatRuntime(db, config, secrets, stopping.signal, reportError);
  const harvester = new Harvester(db, { memoryDir: config.memoryDir, spaces: config.bot.spaces, secrets, botId: config.botId,
    allowedCanonicalRepoIds: (botId) => knownCanonicalRepoIds(reflectionContextForConfig(db, config, secrets, process.env).repositories(botId)) });
  let hookListener: Awaited<ReturnType<typeof startHookListener>> | undefined;
  let endpoint: StartedServerInfo | undefined;
  let nextReflectionAt = 0;
  let nextGcAt = Date.now() + DAY;

  const notice = (chat_id: string, text: string) => store.appendEvent({ chat_id, kind: "system_notice", payload: { text } });
  const reflectionBriefs = () => db.transaction(() => {
    const pending = db.query<{ chat_id: string; item_id: string; rowid: number }>(
      "SELECT chat_id, item_id, rowid FROM bot_items WHERE kind = 'skill_proposal' AND status = 'needs_you' AND mail_state = 'owed' "
      + "AND chat_id IS NOT NULL AND json_extract(payload_json, '$.source') = 'reflection' ORDER BY rowid LIMIT 20").all();
    const byChat = new Map<string, number[]>();
    for (const item of pending) {
      byChat.set(item.chat_id, [...byChat.get(item.chat_id) ?? [], item.rowid]);
      db.run("UPDATE bot_items SET mail_state = 'sent' WHERE item_id = ?", item.item_id);
    }
    return Array.from(byChat, ([chatId, ids]) => notice(chatId, "记忆反思提案 " + ids.map((id) => "#" + id).join("、") + "，可在 /board 查看。"));
  }).immediate();

  const services = new DaemonServiceRegistry([
    {
      name: "Hook listener",
      async start() {
        hookListener = await startHookListener(config.stateDir, (event) => harvester.handleHook(event),
          (error) => onError("hook error: " + describeError(error)));
      },
      async stop() { await hookListener?.close().catch(() => undefined); },
    },
    {
      name: "Chat server",
      async start() {
        runtimes.recoverInterruptedTurns();
        endpoint = await server.start();
      },
      async stop() { await server.stop().catch(() => undefined); },
    },
    supervisor,
    {
      name: "Worker reply",
      start() {},
      stop: () => threads.drain(),
      tick: () => pollWorkerReplies(db, dispatcher, {
        secrets, notify: (chatId, message) => threads.notify(chatId, message),
        onError: (error) => reportError("Worker reply", error),
      }),
    },
    {
      name: "Memory reflection",
      start() {},
      stop() {},
      async tick() {
        const now = Date.now();
        if (now < nextReflectionAt || db.query("SELECT 1 FROM chat_turns WHERE status = 'running' LIMIT 1").get()) return;
        nextReflectionAt = now + 60_000;
        const context = reflectionContextForConfig(db, config, secrets, process.env);
        const result = runReflection(context, { now });
        const briefs = reflectionBriefs();
        if (result.commit) {
          for (const { bot_id, count } of result.memory_changes_by_bot) {
            const chat_id = homeChatIdForBot(bot_id);
            store.ensureChat({ chat_id, bot_id, channel: localAdapter.id });
            briefs.push(notice(chat_id, "记忆反思已写入 " + count + " 条变更（" + result.commit.slice(0, 12) + "）。"));
          }
        }
        await Promise.all(briefs.map((event) => hub.deliver({ channel: localAdapter.id, chat_id: event.chat_id, event })));
        if (now >= nextGcAt) {
          nextGcAt = now + DAY;
          const repositories = listBots(config.configDir).flatMap(({ botId }) => [...context.repositories(botId)?.directories() ?? []]);
          commitMemoryGc(context, new Map(repositories));
        }
      },
    },
  ], reportError);

  const pidPath = join(config.stateDir, "botd.pid");
  let timer: ReturnType<typeof setInterval> | undefined;
  process.on("SIGINT", requestStop);
  process.on("SIGTERM", requestStop);
  try {
    await services.start(stopping.signal);
    if (stopping.signal.aborted) return;
    if (!endpoint) throw new Error("Chat server did not start");
    writePidFile(pidPath);
    timer = setInterval(() => services.tick(), 3_000);
    onReady({ pid: endpoint.pid, port: endpoint.port, endpointPath: endpoint.endpointPath });
    await stopped;
  } finally {
    stopping.abort();
    clearInterval(timer);
    try {
      await services.stop();
    } finally {
      await runtimes.closeAll().catch(() => undefined);
      await hub.stopAll().catch(() => undefined);
      removePidFile(pidPath);
      process.off("SIGINT", requestStop);
      process.off("SIGTERM", requestStop);
    }
  }
}

export async function runDaemon(options: DaemonOptions): Promise<void> {
  const secrets = collectRuntimeSecrets(options.config, process.env);
  const db = openDatabase(options.config.dbPath);
  try {
    await serveDaemon(db, secrets, options);
  } finally {
    db.close();
  }
}
