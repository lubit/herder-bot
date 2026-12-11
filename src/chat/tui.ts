import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { loadConfig, type BotConfig } from "../core/config.ts";
import { openDatabase } from "../core/db.ts";
import { actOnOrcaItem, buildOrcaBoardSnapshot } from "../core/orca-board.ts";
import { redactText } from "../core/redact.ts";
import type { SkillRegistryRow } from "../evolution/proposer.ts";
import { computeEvolutionStats } from "../evolution/stats.ts";
import { backfill } from "../memory/backfill.ts";
import { MemoryMcpService } from "../memory/mcp-server.ts";
import {
  BrainEngine, ClaudeStreamJsonModelProvider, DeterministicStreamModelProvider,
  FileSystemPromptFilesProvider, FtsMemoryRecallProvider,
} from "./brain.ts";
import { HerdrLocalChannelAdapter, InboundHub } from "./channel.ts";
import {
  EndpointFileSchema, SendChatRequestSchema, SqliteChatStore,
  type ChatEventRecord, type EndpointFile, type SendChatRequest,
} from "./contracts.ts";

export interface TuiOptions {
  readonly chatId?: string;
  readonly repoSlug?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly input?: Readable;
  readonly output?: Writable;
  readonly terminal?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly pollIntervalMs?: number;
  readonly turnTimeoutMs?: number;
}

export interface TuiResult {
  readonly chatId: string;
  readonly turnsExecuted: number;
  readonly commandsExecuted: number;
  readonly usedDaemon: boolean;
}

export function formatOsc7501(state: "idle" | "working" | "blocked"): string {
  return "\x1b]7501;" + JSON.stringify({ app: "herdr-bot", state }) + "\x07";
}

function terminalText(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, "");
}

async function detectLiveEndpoint(stateDir: string, fetchImpl: typeof fetch): Promise<EndpointFile | null> {
  try {
    const endpoint = EndpointFileSchema.parse(JSON.parse(readFileSync(join(stateDir, "endpoint.json"), "utf8")));
    process.kill(endpoint.pid, 0);
    const response = await fetchImpl("http://127.0.0.1:" + endpoint.port + "/v1/health", {
      redirect: "error", signal: AbortSignal.timeout(800),
    });
    if (!response.ok) return null;
    const health = await response.json() as { ok?: boolean; pid?: number; generation?: number } | null;
    return health?.ok && (health.pid ?? endpoint.pid) === endpoint.pid
      && (health.generation ?? endpoint.generation) === endpoint.generation ? endpoint : null;
  } catch {
    return null;
  }
}

function streamTurn(output: Writable) {
  let streamed = false;
  return ({ kind, payload }: Pick<ChatEventRecord, "kind" | "payload">): boolean => {
    if (kind === "delta" && typeof payload.text === "string" && payload.text) {
      output.write(terminalText(payload.text));
      streamed = true;
    }
    if (kind !== "turn_done") return false;
    if (typeof payload.error === "string") {
      output.write((streamed ? "\n" : "") + "Error: " + terminalText(payload.error));
    } else if (!streamed && typeof payload.reply_md === "string") {
      output.write(terminalText(payload.reply_md));
    } else if (typeof payload.status === "string" && payload.status !== "succeeded") {
      output.write((streamed ? "\n" : "") + "[" + terminalText(payload.status) + "]");
    }
    output.write("\n");
    return true;
  };
}

type EventPage = Readonly<{ events?: readonly ChatEventRecord[]; last_seq?: number }>;

async function sendTurnViaDaemon(endpoint: EndpointFile, request: SendChatRequest, output: Writable, options: TuiOptions): Promise<boolean> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const origin = "http://127.0.0.1:" + endpoint.port;
  const headers = { "Content-Type": "application/json", Authorization: "Bearer " + endpoint.token };
  const json = async <T>(path: string, timeout: number, init?: RequestInit): Promise<T> => {
    const response = await fetchImpl(origin + path, { ...init, headers, redirect: "error", signal: AbortSignal.timeout(timeout) });
    if (!response.ok) throw new Error("HTTP " + response.status);
    return await response.json() as T;
  };
  const events = (afterSeq: number, limit: number, timeout: number) => json<EventPage>(
    "/v1/chat/events?" + new URLSearchParams({ chat_id: request.chat_id, after_seq: String(afterSeq), limit: String(limit) }), timeout,
  );
  const before = await events(0, 500, 1_500).catch(() => null);
  if (typeof before?.last_seq !== "number") return false;

  let turnId: string;
  try {
    const submitted = await json<{ turn_id?: string }>("/v1/chat/send", 5_000, { method: "POST", body: JSON.stringify(request) });
    if (!submitted?.turn_id) throw new Error("Missing turn_id");
    turnId = submitted.turn_id;
  } catch (cause) {
    // A lost response can follow a successful enqueue. Replaying locally could run the same turn twice.
    throw new Error("botd submission could not be confirmed", { cause });
  }

  const display = streamTurn(output);
  const deadline = Date.now() + (options.turnTimeoutMs ?? 60_000);
  const interval = options.pollIntervalMs ?? 25;
  let cursor = before.last_seq;
  while (Date.now() < deadline) {
    const page = await events(cursor, 200, Math.max(1, Math.min(1_500, deadline - Date.now()))).catch(() => null);
    for (const event of page?.events ?? []) {
      if (event.seq <= cursor) continue;
      cursor = event.seq;
      if (event.turn_id === turnId && display(event)) return true;
    }
    if (page?.events?.length !== 200) await Bun.sleep(Math.max(0, Math.min(interval, deadline - Date.now())));
  }
  output.write("\n[timeout waiting for botd reply]\n");
  return true;
}

function createLocalSender(db: Database, store: SqliteChatStore, config: BotConfig, botDir: string,
  env: NodeJS.ProcessEnv, cwd: string, output: Writable) {
  const hub = new InboundHub();
  const adapter = new HerdrLocalChannelAdapter();
  hub.register(adapter);
  const provider = env.HERDR_BOT_MODEL?.trim() || config.bot.model.provider;
  const brain = new BrainEngine({
    store, hub,
    modelProvider: provider === "deterministic" ? new DeterministicStreamModelProvider() : new ClaudeStreamJsonModelProvider({ cwd }),
    promptFiles: new FileSystemPromptFilesProvider({
      soulPath: join(botDir, "SOUL.md"), memoryPath: join(botDir, "MEMORY.md"), userPath: join(config.memoryDir, "USER.md"),
    }),
    memoryRecall: new FtsMemoryRecallProvider(db),
  });
  return async (request: SendChatRequest) => {
    const display = streamTurn(output);
    const unsubscribe = adapter.subscribe(({ event }) => {
      if (event.chat_id === request.chat_id) display(event);
    });
    try {
      await brain.runTurn(request);
    } finally {
      unsubscribe();
    }
  };
}

type ItemAction = Parameters<typeof actOnOrcaItem>[1]["action"];
const ITEM_ACTIONS = ["approve", "start", "defer", "close", "cancel"] as const satisfies readonly ItemAction[];
const ACT_USAGE = "/act <" + ITEM_ACTIONS.join("|") + "> <#shortId|itemId> [choice]";

async function sendItemAction(endpoint: EndpointFile, fetchImpl: typeof fetch,
  request: Readonly<{ item_id: string; action: ItemAction; choice?: string }>): Promise<string> {
  const response = await fetchImpl("http://127.0.0.1:" + endpoint.port + "/v1/orca/items/action", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + endpoint.token },
    body: JSON.stringify(request),
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error("botd action failed: HTTP " + response.status);
  const result = await response.json() as Readonly<{ ok?: boolean; status?: string }> | null;
  if (result?.ok !== true || typeof result.status !== "string") throw new Error("Invalid botd action response");
  return result.status;
}

const HELP = [
  "Commands",
  "  /board             Show Needs you, In progress, Planned and Closed",
  "  " + ACT_USAGE,
  "  /workers           List active and recent Workers",
  "  /recall [query]    Recall pitfalls and search memory for this repo",
  "  /skills            List skills and their autonomy levels",
  "  /stats             Show evolution stats",
  "  /backfill [days]   Import local agent history (default 14 days)",
  "  /new [thread]      Open a new thread",
  "  /help              Show available commands",
  "  /exit              Exit Herdr Bot TUI",
].join("\n");

function formatStats(db: Database): string {
  const stats = computeEvolutionStats(db);
  const pct = (value: number) => Math.round(value * 100) + "%";
  return [
    "Evolution Stats (" + stats.totalRuns + " runs)",
    "  Independent completion: " + pct(stats.independentCompletionRate),
    "  First-pass acceptance: " + pct(stats.firstPassAcceptanceRate),
    "  Avg human interventions: " + stats.avgHumanInterventions.toFixed(2),
    "  Top blockers: " + (stats.topBlockers.map(({ tag, count }) => tag + "(" + count + ")").join(", ") || "none"),
  ].join("\n");
}

function formatRecall(service: MemoryMcpService, repoSlug: string, query: string, secrets: readonly string[]): string {
  const { pitfalls, user_corrections: corrections } = service.repoPitfalls({ repo_slug: repoSlug, limit: 8 });
  const matches = query ? service.memorySearch({ query, repo_slug: repoSlug, limit: 5 }).episodes : [];
  const clean = (text: string) => redactText(terminalText(text), secrets);
  const sections = [
    ...pitfalls.slice(0, 5).map((entry) => "  - [" + entry.verified_level + "] " + clean(entry.title)
      + (entry.pitfalls_md ? ": " + clean(entry.pitfalls_md).slice(0, 100) : "")),
    ...corrections.slice(0, 5).map((correction) => "  - " + clean(correction)),
    ...matches.map((entry) => "  - " + clean(entry.title) + " (" + entry.verified_level + ") — " + clean(entry.summary_md).slice(0, 100)),
  ];
  return ["Memory Recall (repo: " + repoSlug + ")",
    ...(sections.length ? sections : ["  No pitfalls or matching memory episodes found."])].join("\n");
}

function formatSkills(db: Database, active: Snapshot["skillsAndStats"]["skills"]): string {
  const rows = db.query<SkillRegistryRow>("SELECT * FROM skills_registry ORDER BY created_at DESC, skill_slug LIMIT 20").all();
  const levels = new Map(active.map((skill) => [JSON.stringify([skill.skillSlug, skill.version]), skill.level]));
  if (!rows.length) return "Skills Registry\n  No candidate or active skills registered yet.";
  return ["Skills Registry (" + rows.length + " shown)", ...rows.map((skill) => {
    const level = levels.get(JSON.stringify([skill.skill_slug, skill.version])) ?? 1;
    return "  - " + skill.skill_slug + " v" + skill.version + " [" + skill.status + "] L" + level
      + " (" + skill.artifact_kind + ", scope: " + skill.repo_scope + ")";
  })].join("\n");
}

type Snapshot = ReturnType<typeof buildOrcaBoardSnapshot>;
const LANES = [["needs_you", "Needs you"], ["in_progress", "In progress"], ["planned", "Planned"], ["closed", "Closed"]] as const;

function formatBoard(board: Snapshot["board"]): string {
  const rows = LANES.flatMap(([key, label]) => [
    label + " (" + (board[key].length + (key === "closed" ? board.remainingClosedCount : 0)) + ")",
    ...(board[key].length ? board[key].map((item) => "  " + item.shortId + " " + item.title) : ["  —"]),
  ]);
  return [...rows, ...(board.remainingClosedCount ? ["  Show " + board.remainingClosedCount + " more"] : [])].join("\n");
}

function formatWorkers(workers: Snapshot["bots"][number]["homeChat"]["workers"]): string {
  if (!workers.length) return "No workers.";
  return ["Workers", ...workers.map((worker) =>
    "  - " + worker.title + " · " + worker.branch + " · " + worker.agent + " · " + worker.status
      + (worker.terminalId ? " · " + worker.terminalId : ""))].join("\n");
}

export async function runBotTui(options: TuiOptions = {}): Promise<TuiResult> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const fetchImpl = options.fetchImpl ?? fetch;
  const terminal = options.terminal ?? Boolean((output as NodeJS.WriteStream).isTTY && (input as NodeJS.ReadStream).isTTY);
  const config = loadConfig(env);
  const db = openDatabase(config.dbPath, { recoverRunning: false });
  const repoSlug = options.repoSlug?.trim() || basename(cwd) || "local";
  const writeLine = (line: string) => { output.write(terminalText(line) + "\n"); };
  const status = (state: "idle" | "working") => { output.write(formatOsc7501(state)); };
  let chatId = options.chatId?.trim() || "default";
  let turnsExecuted = 0;
  let commandsExecuted = 0;
  let usedDaemon = false;
  let rl: Interface | undefined;

  try {
    const initial = buildOrcaBoardSnapshot(db, config);
    const bot = initial.bots.find(({ botId }) => chatId.startsWith(botId + ":")) ?? initial.bots[0]!;
    const snapshot = () => buildOrcaBoardSnapshot(db, config, { botId: bot.botId });
    const { secrets } = config.bot.dlp;
    const store = new SqliteChatStore(db, { secrets });
    const recall = new MemoryMcpService({ db, memoryDir: config.memoryDir, secrets });
    let sendLocal: ReturnType<typeof createLocalSender> | undefined;
    status("idle");
    writeLine([bot.name + " TUI", "Thread " + chatId, "Needs you " + bot.needsYouCount,
      "Workers " + bot.homeChat.workers.filter((worker) => worker.status === "working").length,
      "记忆 " + initial.skillsAndStats.episodes.total, "/help"].join(" · "));

    const handlers: Readonly<Record<string, (arg: string) => string | Promise<string>>> = {
      "/help": () => HELP,
      "/board": () => formatBoard(snapshot().board),
      "/act": async (arg) => {
        const [, verb, target, choice] = /^(\S+)\s+(\S+)(?:\s+(.+))?$/u.exec(arg) ?? [];
        const action = ITEM_ACTIONS.find((candidate) => candidate === verb);
        if (!action || !target) throw new Error("Usage: " + ACT_USAGE);
        const itemId = /^#-?\d+$/u.test(target)
          ? db.query<{ item_id: string }>("SELECT item_id FROM bot_items WHERE rowid = ?").get(target.slice(1))?.item_id
          : target;
        if (!itemId) throw new Error("Item not found: " + target);
        const endpoint = await detectLiveEndpoint(config.stateDir, fetchImpl);
        const selection = choice ? { choice } : {};
        const nextStatus = endpoint
          ? await sendItemAction(endpoint, fetchImpl, { item_id: itemId, action, ...selection })
          : actOnOrcaItem(db, { itemId, action, ...selection }).status;
        usedDaemon ||= endpoint !== null;
        return "Updated " + itemId + " -> " + nextStatus;
      },
      "/workers": () => formatWorkers(snapshot().bots.find(({ botId }) => botId === bot.botId)!.homeChat.workers),
      "/recall": (query) => formatRecall(recall, repoSlug, query, secrets),
      "/skills": () => formatSkills(db, snapshot().skillsAndStats.skills),
      "/stats": () => formatStats(db),
      "/new": (name) => {
        const thread = name || "chat-" + Date.now() + "-" + randomUUID().slice(0, 8);
        const next = name || bot.botId !== "main" ? bot.botId + ":" + thread : thread;
        if (next === bot.homeChat.chatId || next.length > 128 || /\p{Cc}/u.test(next)) throw new Error("Invalid thread name");
        db.transaction(() => store.ensureChat({ chat_id: next, scope_repo: repoSlug })).immediate();
        chatId = next;
        return "Switched to new thread: " + chatId;
      },
      "/backfill": async (arg) => {
        const parsed = Number.parseInt(arg || "14", 10);
        const days = Number.isFinite(parsed) && parsed >= 0 ? parsed : 14;
        status("working");
        try {
          const result = await backfill({ days, env, homeDir: env.HOME });
          return "Backfill complete: " + result.files + " files, " + result.imported + " records imported.";
        } finally {
          status("idle");
        }
      },
    };

    rl = createInterface({ input, output, terminal, prompt: "bot> " });
    if (terminal) rl.prompt();
    for await (const raw of rl) {
      const line = raw.trim();
      try {
        if (line.startsWith("/")) {
          commandsExecuted += 1;
          const command = line.split(/\s+/u, 1)[0]!;
          if (command === "/exit" || command === "/quit") {
            writeLine("Bye.");
            break;
          }
          const handler = handlers[command];
          writeLine(handler ? await handler(line.slice(command.length).trim()) : "Unknown command " + command + ". Type /help for available commands.");
        } else if (line) {
          turnsExecuted += 1;
          status("working");
          output.write("assistant> ");
          try {
            const request = SendChatRequestSchema.parse({
              chat_id: chatId, client_msg_id: "tui-" + randomUUID(), text: line, channel: "herdr_local", scope_repo: repoSlug,
            });
            const endpoint = await detectLiveEndpoint(config.stateDir, fetchImpl);
            if (endpoint && await sendTurnViaDaemon(endpoint, request, output, options)) {
              usedDaemon = true;
            } else {
              sendLocal ??= createLocalSender(db, store, config, bot.botDir, env, cwd, output);
              await sendLocal(request);
            }
          } finally {
            status("idle");
          }
        }
      } catch (error) {
        writeLine("Error: " + (error instanceof Error ? error.message : String(error)));
      }
      if (terminal) rl.prompt();
    }
    return Object.freeze({ chatId, turnsExecuted, commandsExecuted, usedDaemon });
  } finally {
    status("idle");
    rl?.close();
    db.close();
  }
}
