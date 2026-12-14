#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { collectRuntimeSecrets, ensurePrivateDirectory, loadConfig } from "../src/core/config.ts";
import { openDatabase } from "../src/core/db.ts";
import { HcClient } from "../src/core/hc-client.ts";
import { syncHerdrIntegration } from "../src/core/herdr-integration.ts";
import { redactText } from "../src/core/redact.ts";
import {
  BrainEngine, createProviderRegistry, FileSystemPromptFilesProvider, FtsMemoryRecallProvider,
} from "../src/chat/brain.ts";
import { HerdrLocalChannelAdapter, InboundHub } from "../src/chat/channel.ts";
import { EndpointFileSchema, SqliteChatStore, type ChatEventRecord, type EndpointFile } from "../src/chat/contracts.ts";
import { ChatServer } from "../src/chat/server.ts";
import { runBotTui } from "../src/chat/tui.ts";
import { adoptCandidate, approvePromotion, type AutonomyGrantRow } from "../src/evolution/autonomy.ts";
import { evaluateCandidate } from "../src/evolution/evaluator.ts";
import { executeDomainTask } from "../src/evolution/l4-runner.ts";
import { proposeCandidatesFromEpisodes, type SkillRegistryRow } from "../src/evolution/proposer.ts";
import { computeEvolutionStats } from "../src/evolution/stats.ts";
import { backfill } from "../src/memory/backfill.ts";
import { forgetEpisode, undoLastMemoryCommit } from "../src/memory/distiller.ts";
import { Harvester, startHookListener } from "../src/memory/harvester.ts";
import { MemoryMcpService, startStdioMcpServer } from "../src/memory/mcp-server.ts";
import { searchMemory } from "../src/memory/search.ts";
import { ControlPlane } from "../src/worker/control-plane.ts";
import { markHumanKept, WorkerDispatcher } from "../src/worker/dispatcher.ts";
import { consumeWorkerReply, pollWorkerReplies, stageWorkerReply } from "../src/worker/reply.ts";
import { ThreadManager } from "../src/worker/thread-manager.ts";

function writeOut(data: unknown): void {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}
function writeErr(message: string): void {
  process.stderr.write(message.endsWith("\n") ? message : `${message}\n`);
}
function readEndpoint(stateDir: string): EndpointFile | null {
  const endpointPath = join(stateDir, "endpoint.json");
  if (!existsSync(endpointPath)) return null;
  try {
    const parsed = EndpointFileSchema.safeParse(JSON.parse(readFileSync(endpointPath, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}
function readPidFile(stateDir: string): number | null {
  const pidPath = join(stateDir, "botd.pid");
  if (!existsSync(pidPath)) return null;
  const num = Number.parseInt(readFileSync(pidPath, "utf8").trim(), 10);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}
function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function probeHealth(endpoint: EndpointFile): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${endpoint.port}/v1/health`, { signal: AbortSignal.timeout(800) });
    return res.ok ? ((await res.json()) as Record<string, unknown>) : null;
  } catch { return null; }
}
function atomicWritePrivate(filePath: string, content: string): void {
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
  chmodSync(filePath, 0o600);
}

async function runDaemonForeground(): Promise<void> {
  const config = loadConfig(process.env);
  const secrets = collectRuntimeSecrets(config, process.env);
  const db = openDatabase(config.dbPath);
  const store = new SqliteChatStore(db, { secrets });
  const hub = new InboundHub();
  const localAdapter = new HerdrLocalChannelAdapter();
  hub.register(localAdapter);

  const hc = new HcClient();
  const memoryService = new MemoryMcpService({ db, memoryDir: config.memoryDir, secrets });
  const dispatcher = new WorkerDispatcher(db, hc, { stateDir: config.stateDir, secrets });
  const controlPlane = new ControlPlane(db, dispatcher, secrets);
  const brain = new BrainEngine({
    store, hub,
    providerRegistry: createProviderRegistry(config, {
      cwd: config.botDir, env: process.env, memoryService, controlPlane, persistent: true,
    }),
    promptFiles: new FileSystemPromptFilesProvider({
      soulPath: join(config.botDir, "SOUL.md"),
      memoryPath: join(config.botDir, "MEMORY.md"),
      userPath: join(config.memoryDir, "USER.md"),
    }),
    memoryRecall: new FtsMemoryRecallProvider(db),
  });
  const pendingWarmups = new Map<string, symbol>();
  let stopping = false;
  const threads = new ThreadManager(db, store, hc, {
    botDir: config.botDir, stateDir: config.stateDir, secrets,
    defaultModel: () => brain.providers.forTurn({}),
    onSelectModel: (selection, chatId) => {
      server.selectModel(selection, chatId);
    },
    publishNotice: (chatId, message, meta) => {
      const event = store.appendEvent({
        chat_id: chatId,
        kind: "system_notice",
        payload: { text: message, ...(meta ? { provider: meta.provider, model: meta.model } : {}) },
      });
      void hub.deliver({ channel: localAdapter.id, chat_id: chatId, event }).catch(() => undefined);
    },
    onOpenSession: ({ chatId, reset }) => {
      if (stopping) return;
      if (reset) brain.providers.closeChat(chatId);
      const warmup = Symbol();
      pendingWarmups.set(chatId, warmup);
      void brain.getFrozenPrefix(chatId)
        .then((prefix) => {
          if (pendingWarmups.get(chatId) === warmup) brain.providers.warm({ chatId, frozenPrefix: prefix.content, prefixHash: prefix.hash });
        })
        .catch(() => undefined)
        .finally(() => {
          if (pendingWarmups.get(chatId) === warmup) pendingWarmups.delete(chatId);
        });
    },
    onBeforeStopSession: (chatId) => brain.abortChat(chatId),
    onStopSession: (chatId) => {
      pendingWarmups.delete(chatId);
      brain.providers.closeChat(chatId);
    },
  });
  const server = new ChatServer({
    store, hub, localAdapter, brain, db, threads,
    botDir: config.botDir, memoryDir: config.memoryDir, secrets,
    workerActions: {
      async markHumanKept(input) {
        const directUpdated = input.work_id
          ? (markHumanKept(db, { workId: input.work_id, terminalId: input.terminal_id }) ? 1 : 0)
          : 0;
        const fallback = store.markWorkerHumanKept(input.terminal_id, input.work_id);
        return {
          terminal_id: input.terminal_id,
          work_id: input.work_id ?? null,
          human_kept: 1,
          updated: Math.max(directUpdated, fallback.updated),
        };
      },
    },
    endpointPath: join(config.stateDir, "endpoint.json"), host: "127.0.0.1", port: 0,
  });
  const harvester = new Harvester(db, {
    memoryDir: config.memoryDir, spaces: config.bot.spaces, secrets,
  });
  const hookListener = await startHookListener(
    config.stateDir, (ev) => harvester.handleHook(ev),
    (err) => writeErr(`hook error: ${err instanceof Error ? err.message : String(err)}`),
  );

  const started = await server.start();
  const pidPath = join(config.stateDir, "botd.pid");
  atomicWritePrivate(pidPath, `${process.pid}\n`);

  let replyPoll: Promise<void> | undefined;
  const poll = () => {
    if (stopping || replyPoll) return;
    const onError = (error: unknown) => writeErr("Worker reply: " + redactText(error instanceof Error ? error.message : String(error), secrets));
    replyPoll = pollWorkerReplies(db, dispatcher, {
      secrets, notify: (chatId, message) => threads.notify(chatId, message), onError,
    }).catch(onError).finally(() => { replyPoll = undefined; });
  };
  const replyTimer = setInterval(poll, 3_000);
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    pendingWarmups.clear();
    clearInterval(replyTimer);
    await hookListener.close().catch(() => undefined);
    await server.stop().catch(() => undefined);
    brain.providers.closeAll();
    await Promise.all([replyPoll, threads.drain()]);
    await hub.stopAll().catch(() => undefined);
    try { if (readPidFile(config.stateDir) === process.pid) unlinkSync(pidPath); } catch { /* ignore */ }
    db.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());

  writeOut({ ok: true, pid: started.pid, port: started.port, endpoint_path: started.endpointPath });
  await new Promise(() => undefined);
}

async function startDaemonBackground(): Promise<void> {
  const config = loadConfig(process.env);
  const existing = readEndpoint(config.stateDir);
  if (existing && isProcessAlive(existing.pid) && (await probeHealth(existing))?.ok === true) {
    writeOut({ ok: true, already_running: true, pid: existing.pid, port: existing.port });
    return;
  }
  const child = spawn(process.execPath, ["run", fileURLToPath(import.meta.url), "daemon", "run"], {
    env: process.env, detached: true, stdio: "ignore",
  });
  child.unref();

  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const ep = readEndpoint(config.stateDir);
    if (ep && isProcessAlive(ep.pid) && (await probeHealth(ep))?.ok === true) {
      writeOut({ ok: true, pid: ep.pid, port: ep.port, endpoint_path: join(config.stateDir, "endpoint.json") });
      return;
    }
    await Bun.sleep(50);
  }
  writeErr("Timed out waiting for herdr-botd to become healthy");
  process.exit(1);
}

async function daemonStatus(): Promise<void> {
  const config = loadConfig(process.env);
  const ep = readEndpoint(config.stateDir);
  const pid = ep?.pid ?? readPidFile(config.stateDir);
  const alive = pid !== null && isProcessAlive(pid);
  const health = ep && alive ? await probeHealth(ep) : null;
  writeOut({ running: Boolean(alive && health?.ok === true), pid: alive ? pid : null, port: ep?.port ?? null, health });
}

async function stopDaemon(): Promise<void> {
  const config = loadConfig(process.env);
  const pid = readPidFile(config.stateDir) ?? readEndpoint(config.stateDir)?.pid ?? null;
  if (!pid || !isProcessAlive(pid)) {
    for (const f of ["botd.pid", "endpoint.json", "botd.sock"]) {
      const full = join(config.stateDir, f);
      if (existsSync(full)) unlinkSync(full);
    }
    writeOut({ ok: true, stopped: false, pid: null });
    return;
  }
  try { process.kill(pid, "SIGTERM"); } catch { /* ignore */ }
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline && isProcessAlive(pid)) await Bun.sleep(40);
  if (isProcessAlive(pid)) { try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ } }
  for (const f of ["botd.pid", "endpoint.json", "botd.sock"]) {
    const full = join(config.stateDir, f);
    if (existsSync(full)) { try { unlinkSync(full); } catch { /* ignore */ } }
  }
  writeOut({ ok: true, stopped: true, pid });
}

function parseFlags(args: readonly string[]): { readonly positional: string[]; readonly flags: Map<string, string[]> } {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) { positional.push(arg); continue; }
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      const key = arg.slice(2, eq);
      flags.set(key, [...(flags.get(key) ?? []), arg.slice(eq + 1)]);
    } else {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) { flags.set(key, [...(flags.get(key) ?? []), next]); i += 1; }
      else flags.set(key, [...(flags.get(key) ?? []), "true"]);
    }
  }
  return { positional, flags };
}

function writeChatResult({ status, reply_md, error }: ChatEventRecord["payload"]): void {
  if (status === "succeeded") {
    writeOut(typeof reply_md === "string" ? reply_md : "");
    return;
  }
  writeErr(typeof error === "string" ? error : "Chat turn " + String(status ?? "failed"));
  process.exitCode = 1;
}

async function runChatCommand(args: readonly string[]): Promise<void> {
  const { positional, flags } = parseFlags(args);
  const message = positional.join(" ").trim();
  if (!message) { writeErr('Usage: hc-bot chat "<message>" [--chat <id>] [--repo <slug>]'); process.exit(1); }
  const chatId = flags.get("chat")?.[0] ?? "cli";
  const repoSlug = flags.get("repo")?.[0];
  const config = loadConfig(process.env);
  const ep = readEndpoint(config.stateDir);

  if (ep && isProcessAlive(ep.pid) && (await probeHealth(ep))?.ok === true) {
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${ep.token}` };
    const before = (await (await fetch(`http://127.0.0.1:${ep.port}/v1/chat/events?chat_id=${encodeURIComponent(chatId)}&after_seq=0`, { headers })).json()) as { last_seq?: number };
    let cursor = before.last_seq ?? 0;
    const sendRes = await fetch(`http://127.0.0.1:${ep.port}/v1/chat/send`, {
      method: "POST", headers,
      body: JSON.stringify({ chat_id: chatId, client_msg_id: `cli-${randomUUID()}`, text: message, channel: "cli", scope_repo: repoSlug }),
    });
    const sendBody = (await sendRes.json()) as { turn_id?: string };
    if (!sendRes.ok || !sendBody.turn_id) { writeErr(`Chat send failed: ${JSON.stringify(sendBody)}`); process.exit(1); }

    const deadline = Date.now() + config.bot.model.timeout_ms + 5_000;
    while (Date.now() < deadline) {
      const evData = (await (await fetch(`http://127.0.0.1:${ep.port}/v1/chat/events?chat_id=${encodeURIComponent(chatId)}&after_seq=${cursor}`, { headers })).json()) as {
        events?: readonly ChatEventRecord[];
      };
      for (const ev of evData.events ?? []) {
        cursor = Math.max(cursor, ev.seq);
        if (ev.turn_id === sendBody.turn_id && ev.kind === "turn_done") {
          writeChatResult(ev.payload);
          return;
        }
      }
      await Bun.sleep(30);
    }
    writeErr("Timed out waiting for chat reply");
    process.exit(1);
  }

  const db = openDatabase(config.dbPath, { recoverRunning: false });
  try {
    const secrets = collectRuntimeSecrets(config, process.env);
    const store = new SqliteChatStore(db, { secrets });
    const hub = new InboundHub();
    const adapter = new HerdrLocalChannelAdapter();
    hub.register(adapter);
    const memoryService = new MemoryMcpService({ db, memoryDir: config.memoryDir, secrets });
    const controlPlane = new ControlPlane(db, new WorkerDispatcher(db, new HcClient(), { stateDir: config.stateDir, secrets }), secrets);
    const brain = new BrainEngine({
      store, hub,
      providerRegistry: createProviderRegistry(config, { cwd: process.cwd(), env: process.env, memoryService, controlPlane }),
      promptFiles: new FileSystemPromptFilesProvider({
        soulPath: join(config.botDir, "SOUL.md"), memoryPath: join(config.botDir, "MEMORY.md"), userPath: join(config.memoryDir, "USER.md"),
      }),
      memoryRecall: new FtsMemoryRecallProvider(db),
    });
    const { turn, done } = brain.enqueueTurn({
      chat_id: chatId, client_msg_id: "cli-" + randomUUID(), text: message, channel: "cli", scope_repo: repoSlug,
    });
    const unsubscribe = adapter.subscribe(({ event }) => {
      if (event.turn_id === turn.turn_id && event.kind === "turn_done") writeChatResult(event.payload);
    });
    try { await done; } finally { unsubscribe(); }
  } finally { db.close(); }
}

async function runMemCommand(args: readonly string[]): Promise<void> {
  const [sub, ...rest] = args;
  const { positional, flags } = parseFlags(rest);
  const config = loadConfig(process.env);
  if (sub === "backfill") {
    writeOut(await backfill({ days: z.coerce.number().int().min(0).max(36_500).parse(flags.get("days")?.[0] ?? 14), env: process.env }));
    return;
  }
  const db = openDatabase(config.dbPath, { recoverRunning: false });
  try {
    if (sub === "search") {
      const limit = z.coerce.number().int().min(1).max(200).parse(flags.get("limit")?.[0] ?? 10);
      writeOut({ hits: searchMemory(db, { query: positional.join(" ").trim(), repoSlug: flags.get("repo")?.[0], limit }) });
    } else if (sub === "forget") {
      const episodeId = positional[0];
      if (!episodeId) { writeErr("Usage: hc-bot mem forget <episode_id>"); process.exit(1); }
      writeOut({ ok: true, episode_id: episodeId, forgotten: forgetEpisode({ db, memoryDir: config.memoryDir, secrets: config.bot.dlp.secrets }, episodeId) });
    } else if (sub === "undo") {
      writeOut({ ok: true, undone: undoLastMemoryCommit({ db, memoryDir: config.memoryDir, secrets: config.bot.dlp.secrets }) });
    } else {
      writeErr("Usage: hc-bot mem <backfill|search|forget|undo>");
      process.exit(1);
    }
  } finally { db.close(); }
}

function runRecallCommand(args: readonly string[]): void {
  const { flags } = parseFlags(args);
  const cwd = flags.get("cwd")?.[0] ?? process.cwd();
  const query = flags.get("query")?.[0];
  const limit = z.coerce.number().int().min(1).max(50).parse(flags.get("limit")?.[0] ?? 10);
  const config = loadConfig(process.env);
  const db = openDatabase(config.dbPath, { recoverRunning: false });
  try {
    const service = new MemoryMcpService({ db, memoryDir: config.memoryDir, secrets: config.bot.dlp.secrets });
    const pitfalls = service.repoPitfalls({ cwd, limit });
    const search = query ? service.memorySearch({ query, repo_slug: pitfalls.repo_slug ?? undefined, limit }) : null;
    writeOut({
      repo_slug: pitfalls.repo_slug, pitfalls: pitfalls.pitfalls, user_corrections: pitfalls.user_corrections,
      knowledge_md: pitfalls.knowledge_md, episodes: search?.episodes ?? [], user_preferences: pitfalls.user_preferences,
    });
  } finally { db.close(); }
}

function runStatsCommand(args: readonly string[]): void {
  const { flags } = parseFlags(args);
  const repoScope = flags.get("repo")?.[0];
  const config = loadConfig(process.env);
  const db = openDatabase(config.dbPath, { recoverRunning: false });
  try {
    writeOut(computeEvolutionStats(db, { repoScope }));
  } finally { db.close(); }
}

function runSkillCommand(args: readonly string[]): void {
  const [sub, ...rest] = args;
  const { positional, flags } = parseFlags(rest);
  const config = loadConfig(process.env);
  const db = openDatabase(config.dbPath, { recoverRunning: false });
  try {
    const ctx = { db, memoryDir: config.memoryDir, secrets: config.bot.dlp.secrets };
    if (sub === "list") {
      const skills = db.query<SkillRegistryRow>("SELECT * FROM skills_registry ORDER BY created_at DESC").all();
      const grants = db.query<AutonomyGrantRow>("SELECT * FROM autonomy_grants ORDER BY updated_at DESC").all();
      writeOut({ skills, grants });
    } else if (sub === "propose") {
      writeOut({ proposed: proposeCandidatesFromEpisodes(ctx) });
    } else if (sub === "evaluate") {
      const skillSlug = positional[0];
      const version = z.coerce.number().int().positive().parse(positional[1]);
      if (!skillSlug) { writeErr("Usage: hc-bot skill evaluate <slug> <version>"); process.exit(1); }
      writeOut(evaluateCandidate(ctx, { skillSlug, version }));
    } else if (sub === "adopt") {
      const skillSlug = positional[0];
      const version = z.coerce.number().int().positive().parse(positional[1]);
      const repoScope = flags.get("repo")?.[0] ?? "*";
      if (!skillSlug) { writeErr("Usage: hc-bot skill adopt <slug> <version> [--repo <scope>]"); process.exit(1); }
      writeOut({ ok: true, grant: adoptCandidate(ctx, { skillSlug, version, repoScope }) });
    } else if (sub === "promote") {
      const skillSlug = positional[0];
      const targetLevel = z.coerce.number().int().refine((v): v is 3 | 4 => v === 3 || v === 4, "Level must be 3 or 4").parse(positional[1]);
      const repoScope = flags.get("repo")?.[0] ?? "*";
      if (!skillSlug) { writeErr("Usage: hc-bot skill promote <slug> <3|4> [--repo <scope>]"); process.exit(1); }
      writeOut(approvePromotion(db, { skillSlug, repoScope, targetLevel, userApproved: true }));
    } else {
      writeErr("Usage: hc-bot skill <list|propose|evaluate|adopt|promote>");
      process.exit(1);
    }
  } finally { db.close(); }
}

function runBoardCommand(args: readonly string[]): void {
  if (args[0] !== "upsert") throw new Error("Usage: hc-bot board upsert --kind <kind> --status <status> --title <title> [--item-id <id>] [--chat <id>] [--summary <text>] [--choice <choice>]");
  const { flags } = parseFlags(args.slice(1));
  const config = loadConfig(process.env);
  const db = openDatabase(config.dbPath, { recoverRunning: false });
  try {
    writeOut(new ControlPlane(db, undefined, config.bot.dlp.secrets).upsertItem({
      item_id: flags.get("item-id")?.[0], chat_id: flags.get("chat")?.[0], kind: flags.get("kind")?.[0],
      status: flags.get("status")?.[0], title: flags.get("title")?.[0], summary: flags.get("summary")?.[0], choices: flags.get("choice"),
    }));
  } finally { db.close(); }
}

async function runWorkerCommand(args: readonly string[]): Promise<void> {
  const [sub, ...rest] = args;
  const { positional, flags } = parseFlags(rest);
  const config = loadConfig(process.env);
  const db = openDatabase(config.dbPath, { recoverRunning: false });
  try {
    const secrets = config.bot.dlp.secrets;
    const dispatcher = new WorkerDispatcher(db, new HcClient(), { stateDir: config.stateDir, secrets });
    const controls = new ControlPlane(db, dispatcher, secrets);
    if (sub === "dispatch") {
      const repoPath = flags.get("repo-path")?.[0];
      const taskSpec = flags.get("task")?.[0] ?? positional.join(" ");
      if (!repoPath || !taskSpec.trim()) {
        throw new Error('Usage: hc-bot worker dispatch --repo-path <path> --task "<spec>" [--chat <id>] [--agent <agent>] [--title <title>] [--external-id <id>]');
      }
      writeOut(await controls.dispatchWorker({
        repo_path: resolve(repoPath), task_spec: taskSpec, chat_id: flags.get("chat")?.[0],
        agent: flags.get("agent")?.[0], title: flags.get("title")?.[0], external_id: flags.get("external-id")?.[0],
      }));
    } else if (sub === "status") {
      const limit = flags.get("limit")?.[0];
      writeOut(controls.workerStatus({ work_id: positional[0], chat_id: flags.get("chat")?.[0], limit: limit === undefined ? undefined : Number(limit) }));
    } else if (sub === "stop") {
      if (!positional[0]) throw new Error("Usage: hc-bot worker stop <work_id>");
      const result = await controls.stopWorker({ work_id: positional[0] });
      writeOut(result);
      if (!result.ok) process.exitCode = 1;
    } else if (sub === "keep") {
      const [workId, terminalId] = positional;
      if (!workId || !terminalId) { writeErr("Usage: hc-bot worker keep <work_id> <terminal_id>"); process.exit(1); }
      const kept = markHumanKept(db, { workId, terminalId });
      writeOut({ ok: true, work_id: workId, terminal_id: terminalId, kept, human_kept: kept ? 1 : 0 });
    } else if (sub === "reap") {
      const idleTtlMs = z.coerce.number().int().positive().parse(flags.get("ttl-ms")?.[0] ?? 300_000);
      const reaped = await dispatcher.reapIdleWorkers({ idleTtlMs });
      writeOut({ ok: true, reaped });
    } else if (sub === "consume-reply") {
      const [workId, terminalId] = positional;
      if (!workId || !terminalId) { writeErr("Usage: hc-bot worker consume-reply <work_id> <terminal_id>"); process.exit(1); }
      const reply = consumeWorkerReply(db, { workId, terminalId, secrets: config.bot.dlp.secrets });
      writeOut({ ok: true, work_id: workId, terminal_id: terminalId, reply });
    } else {
      writeErr("Usage: hc-bot worker <dispatch|status|stop|keep|reap|consume-reply>");
      process.exit(1);
    }
  } finally { db.close(); }
}

async function runReplyCommand(args: readonly string[]): Promise<void> {
  const { flags } = parseFlags(args);
  const attemptDir = process.env.HC_BOT_ATTEMPT_DIR?.trim();
  const textFile = flags.get("text-file")?.[0];
  if (!attemptDir || !textFile) {
    writeErr("Requires HC_BOT_ATTEMPT_DIR and --text-file <path|->");
    process.exit(1);
  }
  let text: string;
  if (textFile === "-") {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    text = Buffer.concat(chunks).toString("utf8");
  } else {
    text = readFileSync(resolve(textFile), "utf8");
  }
  const resolvedDir = resolve(attemptDir);
  ensurePrivateDirectory(resolvedDir);
  const choices = flags.get("choice") ?? [];
  const quiet = flags.has("quiet");
  const diffSummary = flags.get("diff-summary")?.[0];
  const replyPath = stageWorkerReply(
    {
      text,
      ...(choices.length > 0 ? { choices } : {}),
      ...(quiet ? { quiet: true } : {}),
      ...(diffSummary !== undefined ? { diff_summary: diffSummary } : {}),
    },
    { ...process.env, HC_BOT_ATTEMPT_DIR: resolvedDir },
  );
  writeOut({ ok: true, reply_path: replyPath });
}

async function runTaskCommand(args: readonly string[]): Promise<void> {
  const { positional, flags } = parseFlags(args);
  const skillSlug = flags.get("skill")?.[0];
  const repoPath = flags.get("repo-path")?.[0];
  if (!skillSlug || !repoPath) {
    writeErr("Usage: hc-bot run-task --skill <slug> --repo-path <path> [--repo-scope <scope>] [--prompt <text>] [--implementer-cmd <cmd>]");
    process.exit(1);
  }
  const absRepo = resolve(repoPath);
  const repoScope = flags.get("repo-scope")?.[0] ?? absRepo.split("/").pop() ?? "*";
  const taskPrompt = (flags.get("prompt")?.[0] ?? positional.join(" ").trim()) || `Execute ${skillSlug}`;
  const implementerCmd = flags.get("implementer-cmd")?.[0];
  const config = loadConfig(process.env);
  const db = openDatabase(config.dbPath, { recoverRunning: false });
  try {
    const result = await executeDomainTask(
      { db, memoryDir: config.memoryDir, stateDir: config.stateDir, secrets: config.bot.dlp.secrets },
      { skillSlug, repoScope, repoPath: absRepo, taskPrompt, implementerCmd },
    );
    writeOut(result);
  } finally { db.close(); }
}

function runSetupCommand(args: readonly string[]): void {
  const { flags } = parseFlags(args);
  const config = loadConfig(process.env);
  const homeDir = process.env.HOME?.trim() || homedir();
  const herdrAppHome = resolve(flags.get("app-home")?.[0] || process.env.HERDR_APP_HOME?.trim() || join(homeDir, ".config", "herdr-app"));
  const hcBotBin = resolve(flags.get("bin")?.[0] || join(homeDir, ".local", "bin", "hc-bot"));
  syncHerdrIntegration({ herdrAppHome, herdrCoreConfigDir: config.configDir, hcBotBin });
  writeOut({ ok: true, herdr_app_home: herdrAppHome, core_config_dir: config.configDir });
}

async function runTuiCommand(args: readonly string[]): Promise<void> {
  const { flags } = parseFlags(args);
  await runBotTui({
    chatId: flags.get("chat")?.[0],
    repoSlug: flags.get("repo")?.[0],
    cwd: flags.get("cwd")?.[0],
    provider: flags.get("provider")?.[0],
    model: flags.get("model")?.[0],
  });
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "daemon") {
    if (rest[0] === "run") return runDaemonForeground();
    if (rest[0] === "start") return startDaemonBackground();
    if (rest[0] === "stop") return stopDaemon();
    if (rest[0] === "status") return daemonStatus();
    writeErr("Usage: hc-bot daemon <run|start|stop|status>");
    process.exit(1);
  }
  if (command === "chat") return runChatCommand(rest);
  if (command === "tui") return runTuiCommand(rest);
  if (command === "mem") return runMemCommand(rest);
  if (command === "recall") { runRecallCommand(rest); return; }
  if (command === "stats") { runStatsCommand(rest); return; }
  if (command === "skill") { runSkillCommand(rest); return; }
  if (command === "board") { runBoardCommand(rest); return; }
  if (command === "worker") return runWorkerCommand(rest);
  if (command === "run-task") return runTaskCommand(rest);
  if (command === "mcp") return startStdioMcpServer(process.env);
  if (command === "reply") return runReplyCommand(rest);
  if (command === "setup") { runSetupCommand(rest); return; }
  writeErr("Usage: hc-bot <daemon|chat|tui|mem|recall|stats|skill|board|worker|run-task|mcp|reply|setup>");
  process.exit(1);
}

main().catch((err) => {
  writeErr(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
