#!/usr/bin/env bun
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { constants as osConstants, homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { collectRuntimeSecrets, ensurePrivateDirectory, loadConfig } from "../src/core/config.ts";
import { openDatabase } from "../src/core/db.ts";
import { HcClient } from "../src/core/hc-client.ts";
import { syncHerdrIntegration } from "../src/core/herdr-integration.ts";
import {
  BrainEngine, createProviderRegistry, FileSystemPromptFilesProvider, FtsMemoryRecallProvider,
} from "../src/chat/brain.ts";
import { HerdrLocalChannelAdapter, InboundHub } from "../src/chat/channel.ts";
import { EndpointFileSchema, SqliteChatStore, type ChatEventRecord, type EndpointFile } from "../src/chat/contracts.ts";
import { runBotTui } from "../src/chat/tui.ts";
import { runDaemon } from "../src/daemon/bootstrap.ts";
import { acquireDaemonLock } from "../src/daemon/lock.ts";
import { listBots } from "../src/core/bot-registry.ts";
import { adoptCandidate, approvePromotion, type AutonomyGrantRow } from "../src/evolution/autonomy.ts";
import { evaluateCandidate } from "../src/evolution/evaluator.ts";
import { executeDomainTask } from "../src/evolution/l4-runner.ts";
import { proposeCandidatesFromEpisodes, type SkillRegistryRow } from "../src/evolution/proposer.ts";
import { reflectionContextForConfig, runReflection } from "../src/evolution/reflection.ts";
import { computeEvolutionStats } from "../src/evolution/stats.ts";
import { backfill } from "../src/memory/backfill.ts";
import { knownCanonicalRepoIds, repositoryScopeForBot } from "../src/memory/context.ts";
import { commitMemoryGc, forgetEpisode, reconcileMemory, rollbackMemoryCommit, undoLastMemoryCommit } from "../src/memory/distiller.ts";
import { MemoryMcpService, startStdioMcpServer } from "../src/memory/mcp-server.ts";
import { searchMemory } from "../src/memory/search.ts";
import { readWorkerAnswer, stageWorkerEvent, WorkerEventKindSchema } from "../src/worker/attempt-protocol.ts";
import { ControlPlane } from "../src/worker/control-plane.ts";
import { markHumanKept, WorkerDispatcher } from "../src/worker/dispatcher.ts";
import { consumeWorkerReply, stageWorkerReply } from "../src/worker/reply.ts";
import { RunStatusSchema } from "../src/worker/run-contracts.ts";
import { SqliteRunStore } from "../src/worker/run-store.ts";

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
    const res = await fetch(`http://127.0.0.1:${endpoint.port}/v1/health`, { redirect: "error", signal: AbortSignal.timeout(800) });
    return res.ok ? ((await res.json()) as Record<string, unknown>) : null;
  } catch { return null; }
}
async function runDaemonForeground(): Promise<void> {
  const config = loadConfig(process.env);
  const lock = acquireDaemonLock(config.stateDir);
  try {
    await runDaemon({
      config,
      onReady: ({ pid, port, endpointPath }) => writeOut({ ok: true, pid, port, endpoint_path: endpointPath }),
      onError: writeErr,
    });
  } finally {
    lock.release();
  }
  process.exit(0);
}

interface RustDaemonLaunch {
  readonly binary: string;
  readonly args: string[];
}

function rustExecutables(override: string | undefined, name: string): string[] {
  return [override, resolve(import.meta.dir, "../rust/target/release", name),
    resolve(import.meta.dir, "../rust/target/debug", name)].flatMap((candidate) => {
    if (!candidate?.trim()) return [];
    const binary = resolve(candidate);
    try {
      accessSync(binary, constants.X_OK);
      return statSync(binary).isFile() ? [binary] : [];
    } catch { return []; }
  });
}

function selectRustDaemon(args: readonly string[]): RustDaemonLaunch | undefined {
  if (!args.includes("--rust") && process.env.HERDR_BOT_RUST_DAEMON !== "1") return undefined;
  const [binary] = rustExecutables(process.env.HERDR_BOT_DAEMON_BIN, "herdr-botd");
  if (!binary) throw new Error("Rust daemon binary herdr-botd not found. Run bun run build:daemon or set HERDR_BOT_DAEMON_BIN.");
  return { binary, args: args.filter((arg) => arg !== "--rust") };
}

async function runRustDaemonForeground({ binary, args }: RustDaemonLaunch): Promise<void> {
  const child = spawn(binary, args, { stdio: "inherit", env: process.env });
  const interrupt = () => { child.kill("SIGINT"); };
  const terminate = () => { child.kill("SIGTERM"); };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    process.exitCode = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve(code ?? (signal ? 128 + osConstants.signals[signal] : 1)));
    });
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}

async function startDaemonBackground(rust?: RustDaemonLaunch): Promise<void> {
  const stateDir = rust
    ? resolve(parseFlags(rust.args).flags.get("state-dir")?.[0] ??
      (process.env.HERDR_BOT_STATE_DIR || join(homedir(), ".local", "state", "herdr-bot")))
    : loadConfig(process.env).stateDir;
  const existing = readEndpoint(stateDir);
  if (existing && isProcessAlive(existing.pid) && (await probeHealth(existing))?.ok === true) {
    writeOut({ ok: true, already_running: true, pid: existing.pid, port: existing.port });
    return;
  }
  const child = spawn(rust?.binary ?? process.execPath,
    rust?.args ?? ["run", fileURLToPath(import.meta.url), "daemon", "run"],
    { env: process.env, detached: true, stdio: "ignore" });
  let startupError: Error | undefined;
  if (rust) child.once("error", (error) => { startupError = error; });
  child.unref();

  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (startupError) throw startupError;
    if (rust && (child.exitCode !== null || child.signalCode !== null)) {
      throw new Error(
        "herdr-botd exited during startup (" + (child.exitCode ?? child.signalCode) + "). Use hc-bot daemon run --rust for details.",
      );
    }
    const ep = readEndpoint(stateDir);
    if (ep && (!rust || ep.pid === child.pid) && isProcessAlive(ep.pid)) {
      const health = await probeHealth(ep);
      if (health?.ok === true && (!rust || (health.pid === ep.pid && health.generation === ep.generation))) {
        writeOut({ ok: true, pid: ep.pid, port: ep.port, endpoint_path: join(stateDir, "endpoint.json") });
        return;
      }
    }
    await Bun.sleep(50);
  }
  if (rust) child.kill("SIGTERM");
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
    const eventsUrl = `http://127.0.0.1:${ep.port}/v1/chat/events?chat_id=${encodeURIComponent(chatId)}`;
    const readEvents = async (cursor: number) => {
      try {
        const response = await fetch(eventsUrl + "&after_seq=" + cursor, { headers, signal: AbortSignal.timeout(5_000) });
        if (!response.ok) throw new Error("HTTP " + response.status);
        return await response.json() as { last_seq?: number; events?: readonly ChatEventRecord[] };
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        throw new Error("Could not read botd chat events: " + detail, { cause });
      }
    };
    const before = await readEvents(0);
    let cursor = before.last_seq ?? 0;
    const sendRes = await fetch(`http://127.0.0.1:${ep.port}/v1/chat/send`, {
      method: "POST", headers, signal: AbortSignal.timeout(5_000),
      body: JSON.stringify({ chat_id: chatId, client_msg_id: `cli-${randomUUID()}`, text: message, channel: "cli", scope_repo: repoSlug }),
    });
    const sendBody = (await sendRes.json()) as { turn_id?: string };
    if (!sendRes.ok || !sendBody.turn_id) { writeErr(`Chat send failed: ${JSON.stringify(sendBody)}`); process.exit(1); }

    while (true) {
      const evData = await readEvents(cursor);
      for (const ev of evData.events ?? []) {
        cursor = Math.max(cursor, ev.seq);
        if (ev.turn_id === sendBody.turn_id && ev.kind === "turn_done") {
          writeChatResult(ev.payload);
          return;
        }
      }
      await Bun.sleep(30);
    }
  }

  const db = openDatabase(config.dbPath, { recoverRunning: false });
  try {
    const secrets = collectRuntimeSecrets(config, process.env);
    const repositories = repositoryScopeForBot(config, process.cwd());
    reconcileMemory({ db, memoryDir: config.memoryDir, secrets });
    const store = new SqliteChatStore(db, { secrets });
    const hub = new InboundHub();
    const adapter = new HerdrLocalChannelAdapter();
    hub.register(adapter);
    const memoryService = new MemoryMcpService({ db, memoryDir: config.memoryDir, botId: config.botId, repositories, secrets });
    const controlPlane = new ControlPlane(db, new WorkerDispatcher(db, new HcClient(), { stateDir: config.stateDir, secrets }), secrets);
    const brain = new BrainEngine({
      store, hub, db, botId: config.botId, secrets,
      providerRegistry: createProviderRegistry(config, { cwd: process.cwd(), env: process.env, memoryService, controlPlane }),
      promptFiles: new FileSystemPromptFilesProvider({
        soulPath: join(config.botDir, "SOUL.md"), memoryPath: join(config.botDir, "MEMORY.md"), userPath: join(config.memoryDir, "USER.md"),
      }, { db, memoryDir: config.memoryDir, botId: config.botId, repositories }),
      memoryRecall: new FtsMemoryRecallProvider(db, config.botId, repositories),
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
    const secrets = collectRuntimeSecrets(config, process.env);
    const context = reflectionContextForConfig(db, config, secrets, process.env, process.cwd());
    if (sub === "search") {
      reconcileMemory(context);
      const limit = z.coerce.number().int().min(1).max(200).parse(flags.get("limit")?.[0] ?? 10);
      const repoSlug = flags.get("repo")?.[0];
      const repositories = context.repositories(config.botId);
      writeOut({ hits: searchMemory(db, { query: positional.join(" ").trim(), repoSlug, limit, canonicalRepoId: repositories?.resolve(repoSlug) },
        { botId: config.botId, repoIds: repositories?.ids }) });
    } else if (sub === "forget") {
      const episodeId = positional[0];
      if (!episodeId) { writeErr("Usage: hc-bot mem forget <episode_id>"); process.exit(1); }
      writeOut({ ok: true, episode_id: episodeId, forgotten: forgetEpisode(context, episodeId) });
    } else if (sub === "undo") {
      writeOut({ ok: true, undone: undoLastMemoryCommit(context) });
    } else if (sub === "reflect" || sub === "gc") {
      if (positional.length || flags.size) throw new Error("Usage: hc-bot mem " + sub);
      if (sub === "reflect") writeOut({ ok: true, ...runReflection(context) });
      else {
        const paths = listBots(config.configDir).flatMap(({ botId }) => [...context.repositories(botId)?.directories() ?? []]);
        writeOut({ ok: true, ...commitMemoryGc(context, new Map(paths)) });
      }
    } else if (sub === "rollback") {
      if (positional.length !== 1 || flags.size) throw new Error("Usage: hc-bot mem rollback <commit>");
      writeOut({ ok: true, ...rollbackMemoryCommit(db, config.memoryDir, positional[0]!, secrets) });
    } else {
      writeErr("Usage: hc-bot mem <backfill|search|forget|undo|reflect|gc|rollback>");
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
    const service = new MemoryMcpService({ db, memoryDir: config.memoryDir, botId: config.botId,
      repositories: repositoryScopeForBot(config, cwd), secrets: collectRuntimeSecrets(config, process.env) });
    const pitfalls = service.repoPitfalls({ cwd, limit });
    const search = query ? service.memorySearch({ query, cwd, limit }) : null;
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
      writeOut({ proposed: proposeCandidatesFromEpisodes({ ...ctx, botId: config.botId,
        allowedCanonicalRepoIds: knownCanonicalRepoIds(repositoryScopeForBot(config)) }) });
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

async function readTextOption(textFile: string | undefined, inlineText: string | undefined): Promise<string | null> {
  if (textFile === "-") {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    return Buffer.concat(chunks).toString("utf8");
  }
  if (textFile) return readFileSync(resolve(textFile), "utf8");
  return inlineText ?? null;
}

async function runReplyCommand(args: readonly string[]): Promise<void> {
  const attemptDir = process.env.HC_BOT_ATTEMPT_DIR?.trim();
  if (!attemptDir) {
    writeErr("Requires HC_BOT_ATTEMPT_DIR");
    process.exit(1);
  }
  const resolvedDir = resolve(attemptDir);
  if (args[0] === "read-answer") {
    const eventId = args[1]?.trim();
    if (!eventId) {
      writeErr("Usage: hc-bot reply read-answer <event_id>");
      process.exit(1);
    }
    const answer = readWorkerAnswer(resolvedDir, null, eventId);
    writeOut({ ok: true, event_id: eventId, found: answer !== null, answer });
    return;
  }

  const { flags } = parseFlags(args);
  const kindRaw = flags.get("kind")?.[0];
  const text = await readTextOption(flags.get("text-file")?.[0], flags.get("text")?.[0]);
  if (text === null) {
    writeErr("Requires HC_BOT_ATTEMPT_DIR and --text-file <path|-> (or --text <text> with --kind)");
    process.exit(1);
  }
  ensurePrivateDirectory(resolvedDir);
  const choices = flags.get("choice") ?? [];
  const diffSummary = flags.get("diff-summary")?.[0];

  if (kindRaw !== undefined) {
    const kind = WorkerEventKindSchema.parse(kindRaw);
    const eventId = flags.get("event-id")?.[0] ?? `ev_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const seq = z.coerce.number().int().min(1).parse(flags.get("seq")?.[0] ?? 1);
    const allowTextRaw = flags.get("allow-text")?.[0];
    const allowText = allowTextRaw === undefined ? undefined : allowTextRaw !== "false" && allowTextRaw !== "0";
    const staged = stageWorkerEvent(resolvedDir, null, {
      event_id: eventId,
      seq,
      kind,
      text,
      ...(choices.length > 0 ? { choices } : {}),
      ...(allowText !== undefined ? { allow_text: allowText } : {}),
      ...(diffSummary !== undefined ? { diff_summary: diffSummary } : {}),
    });
    writeOut({ ok: true, event_path: staged.filePath, event: staged.event });
    return;
  }

  const quiet = flags.has("quiet");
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

async function runOrchestrationCommand(args: readonly string[]): Promise<void> {
  const [sub, ...rest] = args;
  const { positional, flags } = parseFlags(rest);
  const config = loadConfig(process.env);
  const secrets = config.bot.dlp.secrets;

  if (sub === "status") {
    const db = openDatabase(config.dbPath, { recoverRunning: false });
    try {
      const store = new SqliteRunStore(db, { secrets });
      const runId = positional[0];
      if (runId) {
        const view = store.getRunView(runId);
        if (!view) { writeOut({ ok: false, error: "run_not_found", run_id: runId }); process.exitCode = 1; return; }
        writeOut({ ok: true, run: view });
        return;
      }
      const statusRaw = flags.get("status")?.[0];
      const openOnly = statusRaw === "open";
      const status = statusRaw && !openOnly ? RunStatusSchema.parse(statusRaw) : undefined;
      const limit = z.coerce.number().int().min(1).max(100).parse(flags.get("limit")?.[0] ?? 20);
      const runs = store.readRunSnapshots({ botId: flags.get("bot")?.[0], status, openOnly, limit });
      writeOut({ ok: true, runs });
    } finally { db.close(); }
    return;
  }

  if (sub === "answer") {
    const target = positional[0]?.trim();
    const choice = flags.get("choice")?.[0];
    const text = flags.get("text")?.[0];
    if (!target || (choice === undefined && text === undefined) || (choice !== undefined && text !== undefined)) {
      writeErr('Usage: hc-bot run answer <Q#|question_id> (--choice "<c>" | --text "<t>") [--version <n>]');
      process.exit(1);
    }
    const db = openDatabase(config.dbPath, { recoverRunning: false });
    try {
      const store = new SqliteRunStore(db, { secrets });
      const question = store.getQuestion(target);
      if (!question) { writeOut({ ok: false, error: "question_not_found", question_id: target }); process.exitCode = 1; return; }
      const version = flags.get("version")?.[0]
        ? z.coerce.number().int().positive().parse(flags.get("version")?.[0])
        : question.version;
      const payload = choice !== undefined
        ? { question_id: question.question_id, version, choice }
        : { question_id: question.question_id, version, text: text! };
      const ep = readEndpoint(config.stateDir);
      if (ep && isProcessAlive(ep.pid) && (await probeHealth(ep))?.ok === true) {
        const res = await fetch(`http://127.0.0.1:${ep.port}/v1/orca/runs/answer`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${ep.token}` },
          body: JSON.stringify(payload),
        });
        const body = await res.json();
        writeOut(body);
        if (!res.ok) process.exitCode = 1;
        return;
      }
      const outcome = store.answerQuestion(payload, "human");
      if (!outcome.ok) {
        writeOut({ ok: false, error: outcome.reason, question_id: question.question_id });
        process.exitCode = 1;
        return;
      }
      writeOut({ ok: true, question: outcome.value, delivery: "pending" });
    } finally { db.close(); }
    return;
  }

  if (sub === "cancel") {
    const target = positional[0]?.trim();
    if (!target) { writeErr("Usage: hc-bot run cancel <run_id|dispatch_id>"); process.exit(1); }
    const db = openDatabase(config.dbPath, { recoverRunning: false });
    try {
      const store = new SqliteRunStore(db, { secrets });
      const isDispatch = Boolean(store.getDispatch(target));
      const payload = isDispatch ? { dispatch_id: target } : { run_id: target };
      const ep = readEndpoint(config.stateDir);
      if (ep && isProcessAlive(ep.pid) && (await probeHealth(ep))?.ok === true) {
        const res = await fetch(`http://127.0.0.1:${ep.port}/v1/orca/runs/cancel`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${ep.token}` },
          body: JSON.stringify(payload),
        });
        const body = await res.json();
        writeOut(body);
        if (!res.ok) process.exitCode = 1;
        return;
      }
      const outcome = isDispatch ? store.cancelDispatch(target) : store.cancelRun({ run_id: target });
      if (!outcome.ok) {
        writeOut({ ok: false, error: outcome.reason, target });
        process.exitCode = 1;
        return;
      }
      writeOut({ ok: true, result: outcome.value });
    } finally { db.close(); }
    return;
  }

  writeErr("Usage: hc-bot run <status|answer|cancel>");
  process.exit(1);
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
  const stateDir = flags.get("state-dir")?.[0];
  const configDir = flags.get("config-dir")?.[0];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(stateDir === undefined ? {} : { HERDR_BOT_STATE_DIR: stateDir }),
    ...(configDir === undefined ? {} : { HERDR_BOT_CONFIG_DIR: configDir }),
  };
  if (process.stdin.isTTY && process.stdout.isTTY && env.HERDR_BOT_LEGACY_TUI !== "1") {
    const candidates = rustExecutables(env.HERDR_BOT_TUI_BIN, "hc-bot-tui");
    const endpoint = candidates.length ? readEndpoint(resolve(env.HERDR_BOT_STATE_DIR ?? join(homedir(), ".local", "state", "herdr-bot"))) : null;
    const health = endpoint && isProcessAlive(endpoint.pid) ? await probeHealth(endpoint) : null;
    if (endpoint && health?.ok === true && health.pid === endpoint.pid && health.generation === endpoint.generation) {
      const rustArgs = ["chat", "repo", "cwd", "provider", "model", "state-dir", "config-dir"].flatMap((key) => {
        const value = flags.get(key)?.[0];
        return value === undefined ? [] : ["--" + key + "=" + value];
      });
      for (const binary of candidates) {
        const result = spawnSync(binary, rustArgs, { stdio: "inherit", env });
        if (result.error) {
          if (["ENOENT", "EACCES", "ENOEXEC", "ENOTDIR", "EPERM"].includes((result.error as NodeJS.ErrnoException).code ?? "")) continue;
          throw result.error;
        }
        process.exitCode = result.status ?? (result.signal ? 128 + osConstants.signals[result.signal] : 1);
        return;
      }
    }
  }
  await runBotTui({
    chatId: flags.get("chat")?.[0],
    repoSlug: flags.get("repo")?.[0],
    cwd: flags.get("cwd")?.[0],
    provider: flags.get("provider")?.[0],
    model: flags.get("model")?.[0],
    env,
  });
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "daemon") {
    if (rest[0] === "run") {
      const rust = selectRustDaemon(rest.slice(1));
      return rust ? runRustDaemonForeground(rust) : runDaemonForeground();
    }
    if (rest[0] === "start") return startDaemonBackground(selectRustDaemon(rest.slice(1)));
    if (rest[0] === "stop") return stopDaemon();
    if (rest[0] === "status") return daemonStatus();
    writeErr("Usage: hc-bot daemon <run|start|stop|status> (run/start accept --rust)");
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
  if (command === "run") return runOrchestrationCommand(rest);
  if (command === "run-task") return runTaskCommand(rest);
  if (command === "mcp") return startStdioMcpServer(process.env);
  if (command === "reply") return runReplyCommand(rest);
  if (command === "setup") { runSetupCommand(rest); return; }
  writeErr("Usage: hc-bot <daemon|chat|tui|mem|recall|stats|skill|board|worker|run|run-task|mcp|reply|setup>");
  process.exit(1);
}

main().catch((err) => {
  writeErr(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
