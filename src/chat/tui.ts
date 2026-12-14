import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import { collectRuntimeSecrets, loadConfig, ModelSelectionSchema, resolveModelConfig, writeModelSelection } from "../core/config.ts";
import { openDatabase } from "../core/db.ts";
import { HcClient } from "../core/hc-client.ts";
import { actOnOrcaItem, buildOrcaBoardSnapshot } from "../core/orca-board.ts";
import { redactText } from "../core/redact.ts";
import type { SkillRegistryRow } from "../evolution/proposer.ts";
import { computeEvolutionStats } from "../evolution/stats.ts";
import { backfill } from "../memory/backfill.ts";
import { MemoryMcpService } from "../memory/mcp-server.ts";
import { ControlPlane } from "../worker/control-plane.ts";
import { WorkerDispatcher } from "../worker/dispatcher.ts";
import { workerAgent } from "../worker/instance-guard.ts";
import {
  BrainEngine, createProviderRegistry, FileSystemPromptFilesProvider, FtsMemoryRecallProvider, type ModelCatalog,
} from "./brain.ts";
import { HerdrLocalChannelAdapter, InboundHub } from "./channel.ts";
import {
  EndpointFileSchema, SendChatRequestSchema, SqliteChatStore,
  type ChatEventRecord, type EndpointFile, type SendChatRequest,
} from "./contracts.ts";
import {
  createMarkdownStreamer, createSpinner, createStyler, formatAsyncNotice, formatPhaseLabel,
  formatToolEvent, formatTurnFooter, formatUserPrompt, terminalText,
} from "./tui-format.ts";

export interface TuiOptions {
  readonly chatId?: string;
  readonly repoSlug?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly input?: Readable;
  readonly output?: Writable;
  readonly terminal?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly webSocketImpl?: typeof WebSocket;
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

function daemonRequest(endpoint: EndpointFile, fetchImpl: typeof fetch) {
  const headers = { "Content-Type": "application/json", Authorization: "Bearer " + endpoint.token };
  return async <T>(path: string, timeout: number, body?: unknown): Promise<T> => {
    const response = await fetchImpl("http://127.0.0.1:" + endpoint.port + path, {
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      headers, redirect: "error", signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    return await response.json() as T;
  };
}

type DaemonRequest = ReturnType<typeof daemonRequest>;
type EventPage = Readonly<{ events?: readonly ChatEventRecord[]; last_seq?: number }>;

function readEvents(api: DaemonRequest, chatId: string, cursor: number, limit: number, timeout: number) {
  const query = new URLSearchParams({ chat_id: chatId, after_seq: String(cursor), limit: String(limit) });
  return api<EventPage>("/v1/chat/events?" + query, timeout);
}

async function latestSeq(db: Database, api: DaemonRequest, chatId: string): Promise<number | null> {
  const local = db.query<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM chat_events WHERE chat_id = ?").get(chatId)!.seq;
  if (local > 0) return local;
  // A daemon using a separate store can only expose its cursor a page at a time.
  const deadline = Date.now() + 1_500;
  let cursor = 0;
  while (Date.now() < deadline) {
    const page = await readEvents(api, chatId, cursor, 500, Math.max(1, deadline - Date.now())).catch(() => null);
    const last = page?.last_seq;
    if (typeof last !== "number" || !Number.isSafeInteger(last) || last < cursor) break;
    if (page?.events?.length !== 500) return last;
    if (last === cursor) break;
    cursor = last;
  }
  return null;
}

function parseActiveModel(raw: unknown): ModelCatalog["active"] | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as { readonly provider?: unknown; readonly model?: unknown };
  if (typeof candidate.provider !== "string" || !candidate.provider.trim()) return null;
  return {
    provider: candidate.provider.trim(),
    model: typeof candidate.model === "string" ? candidate.model.trim() : "",
  };
}

function connectEvents(endpoint: EndpointFile, Socket: typeof WebSocket, chatId: string, cursor: number,
  onEvent: (event: ChatEventRecord) => void, onModelSync?: (active: ModelCatalog["active"]) => void) {
  const { promise: ready, resolve: settle } = Promise.withResolvers<boolean>();
  const { promise: closed, resolve: disconnected } = Promise.withResolvers<void>();
  let socket: WebSocket | undefined;
  let authenticated = false;
  const isOpen = () => authenticated && socket?.readyState === 1;
  const close = () => {
    clearTimeout(timer);
    settle(false);
    disconnected();
    const previous = socket;
    socket = undefined;
    authenticated = false;
    previous?.close();
  };
  const timer = setTimeout(close, 1_500);
  const send = (frame: Readonly<Record<string, unknown>>) => {
    if (socket?.readyState !== 1) return false;
    try { socket.send(JSON.stringify(frame)); return true; }
    catch { close(); return false; }
  };
  try {
    socket = new Socket("ws://127.0.0.1:" + endpoint.port + "/v1/ws");
    socket.addEventListener("open", () => send({ type: "auth", token: endpoint.token, chat_id: chatId, after_seq: cursor }));
    socket.addEventListener("message", ({ data }) => {
      // Frames from a superseded or timed-out socket cannot advance the new subscription.
      if (!socket || typeof data !== "string") return;
      let frame: (ChatEventRecord & { type?: string; active_model?: unknown }) | null;
      try { frame = JSON.parse(data); } catch { return; }
      if (frame?.type === "auth_ok") {
        authenticated = true;
        clearTimeout(timer);
        const synced = parseActiveModel(frame.active_model);
        if (synced) onModelSync?.(synced);
        settle(true);
      } else if (frame?.type === "subscribed" && authenticated) {
        const synced = parseActiveModel(frame.active_model);
        if (synced) onModelSync?.(synced);
      } else if (frame?.type === "event" && authenticated) {
        onEvent(frame);
      } else if (frame?.type === "error" && !authenticated) {
        close();
      }
    });
    socket.addEventListener("error", close);
    socket.addEventListener("close", close);
  } catch {
    close();
  }
  return { ready, closed, isOpen, send, close };
}

function cleanPayload(payload: ChatEventRecord["payload"], clean: (text: string) => string) {
  return Object.fromEntries(Object.entries(payload).map(([key, value]) => [key, typeof value === "string" ? clean(value) : value]));
}

function createTurnRenderer(output: Writable, terminal: boolean, styler: ReturnType<typeof createStyler>,
  spinner: ReturnType<typeof createSpinner>, selection: ModelCatalog["active"], showThinking: boolean) {
  const markdown = createMarkdownStreamer(output, { color: styler.color });
  const activeTools = new Map<string, string>();
  let block: "thinking" | "reply" | undefined;
  let hasNewline = false;
  let replied = false;
  let timerInitialized = false;
  let label = formatPhaseLabel({ phase: "starting" }, selection.provider, selection.model);
  let phase: ChatEventRecord["payload"] = { phase: "starting" };
  let cancelling = false;
  const activeToolLabel = () => {
    if (activeTools.size === 0) return undefined;
    const names = [...activeTools.values()];
    const latest = names[names.length - 1]!;
    return names.length > 1 ? `${latest} (+${names.length - 1})` : latest;
  };
  const spinnerLabel = () => formatPhaseLabel(phase, selection.provider, selection.model, activeToolLabel());
  const renderSpinner = () => {
    label = spinnerLabel();
    if (block || cancelling) return;
    if (spinner.isActive()) spinner.update(label);
    else {
      spinner.start(label, { resetTimer: !timerInitialized });
      timerInitialized = true;
    }
  };
  const finishBlock = () => {
    if (block === "reply") markdown.flush();
    if (block && !hasNewline) output.write("\n");
    block = undefined;
  };
  const enterThinkingSpinner = (nextPhase?: ChatEventRecord["payload"]) => {
    phase = nextPhase ?? { ...phase, phase: "thinking" };
    if (cancelling) return;
    if (block === "reply") finishBlock();
    renderSpinner();
  };
  const reply = (text: string) => {
    spinner.stop();
    if (block !== "reply") finishBlock();
    if (!replied) output.write(styler.accent("assistant> "));
    replied = true;
    block = "reply";
    markdown.write(text);
    hasNewline = text.endsWith("\n");
  };
  const finish = () => { spinner.stop(); finishBlock(); };
  return {
    start: renderSpinner,
    finish,
    isReplying: () => block === "reply",
    notice(line: string) {
      const wasSpinning = spinner.isActive();
      finish();
      output.write(line + "\n");
      if (wasSpinning && !cancelling) spinner.start(label, { resetTimer: false });
    },
    cancelling() {
      cancelling = true;
      finish();
      output.write(styler.dim("正在取消当前回复…") + "\n");
    },
    event({ kind, payload }: Pick<ChatEventRecord, "kind" | "payload">) {
      const text = typeof payload.text === "string" ? payload.text : "";
      switch (kind) {
        case "turn_status":
          if (!showThinking && payload.phase === "thinking") {
            enterThinkingSpinner(payload);
          } else {
            phase = payload;
            renderSpinner();
          }
          break;
        case "thinking_delta":
          if (!showThinking) {
            enterThinkingSpinner({ ...phase, phase: "thinking" });
          } else if (text) {
            spinner.stop();
            if (block !== "thinking") {
              finishBlock();
              output.write(styler.dim("thinking>") + "\n");
            }
            output.write(styler.dim(text));
            block = "thinking";
            hasNewline = text.endsWith("\n");
          }
          break;
        case "tool_event": {
          finish();
          output.write(formatToolEvent(payload, styler) + "\n");
          const toolName = typeof payload.tool === "string" && payload.tool.trim() ? payload.tool.trim() : "tool";
          const toolKey = typeof payload.id === "string" && payload.id.trim() ? payload.id.trim() : toolName;
          if (payload.state === "running") {
            activeTools.set(toolKey, toolName);
            phase = { ...phase, phase: "tool" };
            renderSpinner();
          } else {
            activeTools.delete(toolKey);
            if (activeTools.size > 0) {
              phase = { ...phase, phase: "tool" };
              renderSpinner();
            } else if (!cancelling) {
              phase = { ...phase, phase: "thinking" };
              renderSpinner();
            }
          }
          break;
        }
        case "delta":
          if (text) reply(text);
          break;
        case "turn_done": {
          activeTools.clear();
          if (!replied && typeof payload.reply_md === "string" && payload.reply_md) reply(payload.reply_md);
          finish();
          if (typeof payload.error === "string") output.write("Error: " + payload.error + "\n");
          if (typeof payload.status === "string" && payload.status !== "succeeded") output.write("[" + payload.status + "]\n");
          const footer = terminal && formatTurnFooter(payload, styler);
          if (footer) output.write(footer + "\n");
          break;
        }
      }
    }
  };
}

interface ActiveTurn {
  readonly request: SendChatRequest;
  readonly renderer: ReturnType<typeof createTurnRenderer>;
  readonly completion: PromiseWithResolvers<void>;
  readonly notices: string[];
  id?: string;
  cancel?: (id: string) => void;
  cancelling: boolean;
  done: boolean;
}

interface DaemonSession {
  readonly endpoint: EndpointFile;
  readonly api: DaemonRequest;
  cursor: number | null;
  events?: ReturnType<typeof connectEvents>;
}

type ItemAction = Parameters<typeof actOnOrcaItem>[1]["action"];
const ITEM_ACTIONS = ["approve", "start", "defer", "close", "cancel"] as const satisfies readonly ItemAction[];
const ACT_USAGE = "/act <" + ITEM_ACTIONS.join("|") + "> <#shortId|itemId> [choice]";

const DISPATCH_USAGE = "/dispatch [agent] <repo_or_path> <task...>";

function dispatchArgs(arg: string, directory: string, cwd: string) {
  const [first = ""] = arg.split(/\s+/u, 1);
  const selection = workerAgent.safeParse(first);
  const rest = selection.success ? arg.slice(first.length).trimStart() : arg;
  const [, quoted, literal, word, task] = /^(?:"([^"]+)"|'([^']+)'|(\S+))\s+(.+)$/su.exec(rest) ?? [];
  const target = quoted ?? literal ?? word;
  if (!target || !task?.trim() || /\p{Cc}/u.test(target)) throw new Error("Usage: " + DISPATCH_USAGE);
  let repoPath = resolve(cwd, target);
  if (!statSync(repoPath, { throwIfNoEntry: false })?.isDirectory()) {
    const index = join(directory, "projects.md");
    const projects = lstatSync(index, { throwIfNoEntry: false })?.isFile() ? readFileSync(index, "utf8") : "";
    for (const line of projects.split(/\r?\n/u)) {
      const [, name, path] = /^-\s+(.+?)\s+—\s+\x60([^\x60]+)\x60/u.exec(line) ?? [];
      if (name?.replace(/\\([\\\x60<>\[\]*_])/gu, "$1") !== target || !path) continue;
      repoPath = resolve(cwd, path);
      break;
    }
    if (!statSync(repoPath, { throwIfNoEntry: false })?.isDirectory()) throw new Error("Project or directory not found: " + target);
  }
  return { repo_path: repoPath, agent: selection.success ? selection.data : "codex", task_spec: task };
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
  "  /model [provider] [model]   Show or switch engines",
  "  " + DISPATCH_USAGE,
  "  /thinking [on|off] Show or toggle thinking previews",
  "  /stop              Cancel the current reply",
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

function engineLabel({ provider, model }: ModelCatalog["active"]): string {
  return model ? provider + " · " + model : provider;
}

function formatCatalog(catalog: ModelCatalog, active: ModelCatalog["active"]): string {
  return ["Active: " + engineLabel(active), ...catalog.providers.map(({ id, label, installed, models }) => {
    const status = installed ? "ready" : id === "gateway" ? "未配置" : "未安装";
    return "  " + id + " [" + status + "] " + label + (models.length ? " · " + models.join(", ") : "");
  })].join("\n");
}

export async function runBotTui(options: TuiOptions = {}): Promise<TuiResult> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const fetchImpl = options.fetchImpl ?? fetch;
  const terminal = options.terminal ?? Boolean((output as NodeJS.WriteStream).isTTY && (input as NodeJS.ReadStream).isTTY);
  const styler = createStyler(terminal && !env.NO_COLOR);
  const spinner = createSpinner(output, { enabled: terminal, color: styler.color });
  const config = loadConfig(env);
  const defaults = resolveModelConfig(config.bot.model, env);
  const secrets = collectRuntimeSecrets(config, env);
  const db = openDatabase(config.dbPath, { recoverRunning: false });
  const repoSlug = options.repoSlug?.trim() || basename(cwd) || "local";
  const clean = (text: string) => redactText(terminalText(text), secrets);
  const writeLine = (line: string) => { output.write(clean(line) + "\n"); };
  const status = (state: "idle" | "working") => { output.write(formatOsc7501(state)); };
  let chatId = options.chatId?.trim() || "default";
  let explicitOverride = Boolean(options.provider?.trim());
  let activeProvider = options.provider?.trim() || "";
  let activeModel = options.model?.trim() || "";
  let daemonActive: ModelCatalog["active"] = { provider: defaults.provider, model: defaults.model };
  let noticeOverride: ModelCatalog["active"] | null = null;
  let showThinking = false;
  let turnsExecuted = 0;
  let commandsExecuted = 0;
  let usedDaemon = false;
  let rl: Interface | undefined;
  let registryRef: ReturnType<typeof createProviderRegistry> | undefined;
  let remote: DaemonSession | undefined;
  let activeTurn: ActiveTurn | undefined;
  let processing = false;
  let exiting = false;

  const selection = (fallback: ModelCatalog["active"] = daemonActive): ModelCatalog["active"] => (
    explicitOverride && activeProvider
      ? { provider: activeProvider, model: activeModel }
      : noticeOverride ?? fallback
  );
  const errorLine = (error: unknown) => "Error: " + (error instanceof Error ? error.message : String(error));

  const bindTurn = (turn: ActiveTurn, id: string) => {
    if (turn.id) return;
    turn.id = id;
    if (turn.cancelling) turn.cancel?.(id);
  };
  const cancelTurn = () => {
    if (!activeTurn || activeTurn.done) return false;
    if (!activeTurn.cancelling) {
      activeTurn.cancelling = true;
      activeTurn.renderer.cancelling();
      if (activeTurn.id) activeTurn.cancel?.(activeTurn.id);
    }
    return true;
  };

  const receive = (event: ChatEventRecord) => {
    if (exiting || event.chat_id !== chatId || !event.payload || typeof event.payload !== "object") return;
    const { kind, payload } = event;
    const turn = activeTurn;
    if (kind === "system_notice" || kind === "worker_card") {
      if (kind === "system_notice" && typeof payload.provider === "string" && payload.provider.trim()) {
        const synced = {
          provider: payload.provider.trim(),
          model: typeof payload.model === "string" ? payload.model.trim() : "",
        };
        daemonActive = synced;
        if (explicitOverride) {
          activeProvider = synced.provider;
          activeModel = synced.model;
        } else {
          noticeOverride = synced;
        }
      }
      const line = formatAsyncNotice({ kind, payload: cleanPayload(payload, clean) }, styler);
      if (turn && !turn.done) {
        if (turn.renderer.isReplying()) turn.notices.push(line);
        else turn.renderer.notice(line);
      } else {
        if (terminal && !processing) output.write(styler.color ? "\r\x1b[2K\x1b[0m" : "\r\x1b[2K");
        output.write(line + "\n");
        if (terminal && !processing) rl?.prompt(true);
      }
      return;
    }
    if (!turn || turn.done || !event.turn_id) return;
    // WS can deliver this event before the HTTP submission returns its turn ID.
    if (kind === "user_msg" && payload.client_msg_id === turn.request.client_msg_id) bindTurn(turn, event.turn_id);
    if (event.turn_id !== turn.id) return;
    turn.renderer.event({ kind, payload: cleanPayload(payload, clean) });
    if (kind === "turn_done") {
      turn.done = true;
      turn.completion.resolve();
    }
  };

  const receiveRemote = (session: DaemonSession, event: ChatEventRecord) => {
    if (remote !== session || event.chat_id !== chatId || !Number.isSafeInteger(event.seq) || event.seq <= (session.cursor ?? 0)) return;
    session.cursor = event.seq;
    receive(event);
  };

  const refreshDaemon = async () => {
    if (remote?.events?.isOpen()) return remote;
    const endpoint = await detectLiveEndpoint(config.stateDir, fetchImpl);
    if (endpoint && remote && endpoint.pid === remote.endpoint.pid && endpoint.port === remote.endpoint.port
      && endpoint.generation === remote.endpoint.generation && endpoint.token === remote.endpoint.token) return remote;
    remote?.events?.close();
    remote = endpoint ? { endpoint, api: daemonRequest(endpoint, fetchImpl), cursor: null } : undefined;
    return remote;
  };

  const subscribe = async (session: DaemonSession) => {
    session.cursor = await latestSeq(db, session.api, chatId);
    if (session.cursor === null) {
      session.events?.close();
      return;
    }
    if (session.events?.isOpen() && session.events.send({ type: "subscribe", chat_id: chatId, after_seq: session.cursor })) return;
    session.events = connectEvents(
      session.endpoint,
      options.webSocketImpl ?? WebSocket,
      chatId,
      session.cursor,
      (event) => receiveRemote(session, event),
      (synced) => {
        daemonActive = synced;
        noticeOverride = null;
      },
    );
    await session.events.ready;
  };

  const sendDaemon = async (session: DaemonSession, turn: ActiveTurn) => {
    const { api, events } = session;
    const request = turn.request;
    turn.cancel = (turn_id) => {
      const body = { chat_id: request.chat_id, turn_id };
      if (events?.isOpen() && events.send({ type: "chat_cancel", ...body })) return;
      void api("/v1/chat/cancel", 5_000, body).catch((error) => {
        if (activeTurn === turn && !turn.done) turn.renderer.notice(clean(errorLine(error)));
      });
    };
    try {
      const result = await api<{ turn_id?: string }>("/v1/chat/send", 5_000, request);
      if (typeof result?.turn_id !== "string" || !result.turn_id) throw new Error("Missing turn_id");
      bindTurn(turn, result.turn_id);
    } catch (cause) {
      // A failed response may follow a successful enqueue. Only proceed if the stream confirmed it.
      if (!turn.id) throw new Error("botd submission could not be confirmed", { cause });
    }
    usedDaemon = true;
    const deadline = Date.now() + (options.turnTimeoutMs ?? defaults.timeout_ms + 5_000);
    if (!turn.done && events?.isOpen()) {
      const { promise, resolve } = Promise.withResolvers<void>();
      const timeout = setTimeout(resolve, Math.max(0, deadline - Date.now()));
      try { await Promise.race([turn.completion.promise, events.closed, promise]); }
      finally { clearTimeout(timeout); }
    }
    while (!turn.done && Date.now() < deadline) {
      const page = await readEvents(api, chatId, session.cursor ?? 0, 200, Math.min(1_500, Math.max(1, deadline - Date.now())))
        .catch(() => null);
      for (const event of page?.events ?? []) receiveRemote(session, { ...event, chat_id: event.chat_id ?? chatId });
      if (!turn.done && page?.events?.length !== 200) {
        await Bun.sleep(Math.max(0, Math.min(options.pollIntervalMs ?? 25, deadline - Date.now())));
      }
    }
    if (!turn.done) {
      turn.renderer.finish();
      writeLine("[timeout waiting for botd reply]");
    }
  };

  try {
    const initial = buildOrcaBoardSnapshot(db, config);
    const bot = initial.bots.find(({ botId }) => chatId.startsWith(botId + ":")) ?? initial.bots[0]!;
    const snapshot = () => buildOrcaBoardSnapshot(db, config, { botId: bot.botId });
    const store = new SqliteChatStore(db, { secrets });
    const recall = new MemoryMcpService({ db, memoryDir: config.memoryDir, secrets });
    const dispatcher = new WorkerDispatcher(db, new HcClient(), { stateDir: config.stateDir, secrets });
    const controlPlane = new ControlPlane(db, dispatcher, secrets);
    const registry = createProviderRegistry({ ...config, botDir: bot.botDir }, {
      cwd, env, memoryService: recall, controlPlane, fetchImpl, persistent: terminal,
    });
    registryRef = registry;
    const hub = new InboundHub();
    const adapter = new HerdrLocalChannelAdapter();
    hub.register(adapter);
    const local = new BrainEngine({ store, hub, providerRegistry: registry,
      promptFiles: new FileSystemPromptFilesProvider({ soulPath: join(bot.botDir, "SOUL.md"),
        memoryPath: join(bot.botDir, "MEMORY.md"), userPath: join(config.memoryDir, "USER.md") }),
      memoryRecall: new FtsMemoryRecallProvider(db),
    });
    const initialDaemon = await refreshDaemon();
    if (initialDaemon && terminal) await subscribe(initialDaemon);
    status("idle");
    writeLine([bot.name + " TUI", "Thread " + chatId, engineLabel(selection()), initialDaemon ? "daemon" : "local",
      "Needs you " + bot.needsYouCount,
      "Workers " + bot.homeChat.workers.filter((worker) => worker.status === "working").length,
      "记忆 " + initial.skillsAndStats.episodes.total, "/model · /dispatch · /help"].join(" · "));
    if (terminal) {
      for (const turn of store.listTurns(chatId, 6)) {
        if (turn.status !== "succeeded" || turn.reply_md === null) continue;
        output.write(
          styler.yellow("you> " + clean(turn.user_text).slice(0, 200)) + "\n"
          + styler.dim("assistant> " + clean(turn.reply_md).slice(0, 400)) + "\n",
        );
      }
    }

    const sendTurn = async (line: string) => {
      const usedNoticeOverride = !explicitOverride && noticeOverride !== null;
      const override = explicitOverride && activeProvider
        ? { provider: activeProvider, model: activeModel }
        : noticeOverride;
      const request = SendChatRequestSchema.parse({
        chat_id: chatId, client_msg_id: "tui-" + randomUUID(), text: line, channel: "herdr_local", scope_repo: repoSlug,
        ...(override ? { provider: override.provider, ...(override.model ? { model: override.model } : {}) } : {}),
      });
      const renderer = createTurnRenderer(output, terminal, styler, spinner, selection(), showThinking);
      const turn: ActiveTurn = { request, renderer, completion: Promise.withResolvers(), notices: [], cancelling: false, done: false };
      activeTurn = turn;
      status("working");
      renderer.start();
      try {
        const daemon = await refreshDaemon();
        if (daemon?.cursor === null) await subscribe(daemon);
        if (turn.cancelling) return;
        if (daemon && daemon.cursor !== null) {
          if (usedNoticeOverride) noticeOverride = null;
          await sendDaemon(daemon, turn);
        } else {
          turn.cancel = (id) => { local.cancelTurn(chatId, id); };
          const unsubscribe = adapter.subscribe(({ event }) => receive(event));
          try {
            const localSel = selection();
            const enqueued = local.enqueueTurn({ ...request, provider: localSel.provider, model: localSel.model });
            bindTurn(turn, enqueued.turn.turn_id);
            await enqueued.done;
          } finally { unsubscribe(); }
        }
      } finally {
        renderer.finish();
        for (const notice of turn.notices) output.write(notice + "\n");
        activeTurn = undefined;
        status("idle");
      }
    };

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
        const daemon = await refreshDaemon();
        const result = daemon
          ? await daemon.api<{ ok?: boolean; status?: string }>("/v1/orca/items/action", 5_000, { item_id: itemId, action, choice })
          : { ok: true, ...actOnOrcaItem(db, { itemId, action, choice }) };
        if (result?.ok !== true || typeof result.status !== "string") throw new Error("Invalid botd action response");
        usedDaemon ||= daemon !== undefined;
        return "Updated " + itemId + " -> " + result.status;
      },
      "/workers": () => formatWorkers(snapshot().bots.find(({ botId }) => botId === bot.botId)!.homeChat.workers),
      "/recall": (query) => formatRecall(recall, repoSlug, query, secrets),
      "/skills": () => formatSkills(db, snapshot().skillsAndStats.skills),
      "/stats": () => formatStats(db),
      "/new": async (name) => {
        const thread = name || "chat-" + Date.now() + "-" + randomUUID().slice(0, 8);
        const next = name || bot.botId !== "main" ? bot.botId + ":" + thread : thread;
        if (next === bot.homeChat.chatId || next.length > 128 || /\p{Cc}/u.test(next)) throw new Error("Invalid thread name");
        db.transaction(() => store.ensureChat({ chat_id: next, scope_repo: repoSlug })).immediate();
        chatId = next;
        if (remote) await subscribe(remote);
        return "Switched to new thread: " + chatId;
      },
      "/model": async (arg) => {
        const daemon = await refreshDaemon();
        if (!arg) {
          const catalog = daemon ? await daemon.api<ModelCatalog>("/v1/models", 5_000) : registry.catalog();
          usedDaemon ||= daemon !== undefined;
          if (daemon && catalog?.active?.provider) daemonActive = catalog.active;
          return formatCatalog(catalog, selection(catalog.active));
        }
        const [, provider, model] = /^(\S+)(?:\s+(.+))?$/u.exec(arg) ?? [];
        const parsed = ModelSelectionSchema.safeParse({ provider, model });
        if (!parsed.success) throw new Error("Usage: /model <provider> [model]. Run /model for available engines.");
        let nextActive: ModelCatalog["active"] = parsed.data;
        if (daemon) {
          const result = await daemon.api<{ ok?: boolean; active?: ModelCatalog["active"] }>("/v1/models/select", 5_000, {
            ...parsed.data,
            source_chat_id: chatId,
          });
          if (result?.ok !== true) throw new Error("Invalid botd model selection response");
          usedDaemon = true;
          nextActive = parseActiveModel(result.active) ?? parsed.data;
        } else writeModelSelection(config.botDir, parsed.data);
        registry.select(ModelSelectionSchema.parse(nextActive));
        daemonActive = nextActive;
        explicitOverride = false;
        activeProvider = "";
        activeModel = "";
        noticeOverride = null;
        // The deterministic test provider is available to the REPL but is not a launchable PTY provider.
        if (nextActive.provider !== "deterministic") {
          db.run("UPDATE bot_thread_sessions SET provider = ?, model = ?, updated_at = ? WHERE chat_id = ?",
            nextActive.provider, nextActive.model, Date.now(), chatId);
        }
        return "已切换引擎为 " + engineLabel(nextActive);
      },
      "/dispatch": async (arg) => {
        const worker = await controlPlane.dispatchWorker({ chat_id: chatId, ...dispatchArgs(arg, bot.botDir, cwd) });
        return ["Worker dispatched", "  work_id: " + worker.work_id, "  terminal_id: " + worker.terminal_id,
          "  branch: " + worker.branch, "  worktree_path: " + worker.worktree_path].join("\n");
      },
      "/thinking": (arg) => {
        if (arg === "on" || arg === "off") showThinking = arg === "on";
        else if (arg) throw new Error("Usage: /thinking [on|off]");
        return "Thinking: " + (showThinking ? "on" : "off");
      },
      "/stop": () => cancelTurn() ? "" : "No active turn.",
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

    rl = createInterface({ input, output, terminal, prompt: formatUserPrompt(styler.color) });
    const lines = rl[Symbol.asyncIterator]();
    const handledStops = new Set<number>();
    let received = 0;
    let handled = 0;
    let lastInterrupt: number | undefined;
    rl.on("line", (line: string) => {
      if (styler.color) output.write("\x1b[0m");
      received++;
      lastInterrupt = undefined;
      // The line iterator is waiting for the reply, so /stop needs to act immediately on input.
      if (line.trim() === "/stop" && cancelTurn()) handledStops.add(received);
    });
    if (terminal) {
      const prompt = rl;
      rl.on("SIGINT", () => {
        if (styler.color) output.write("\x1b[0m");
        if (cancelTurn()) return;
        if (prompt.line) {
          lastInterrupt = undefined;
          prompt.write(null, { ctrl: true, name: "e" });
          prompt.write(null, { ctrl: true, name: "u" });
        } else if (lastInterrupt !== undefined && Date.now() - lastInterrupt <= 3_000) {
          exiting = true;
          writeLine("Bye.");
          prompt.close();
          return;
        } else {
          lastInterrupt = Date.now();
          output.write("\r\x1b[2K" + styler.dim("再按一次 Ctrl+C 或输入 /exit 退出。") + "\n");
        }
        prompt.prompt();
      });
      rl.prompt();
    }
    for await (const raw of { [Symbol.asyncIterator]: () => lines }) {
      if (exiting) break;
      if (handledStops.delete(++handled)) {
        commandsExecuted++;
        continue;
      }
      const line = raw.trim();
      processing = true;
      try {
        if (line.startsWith("/")) {
          commandsExecuted += 1;
          const command = line.split(/\s+/u, 1)[0]!;
          if (command === "/exit" || command === "/quit") {
            writeLine("Bye.");
            break;
          }
          const handler = handlers[command];
          const result = handler ? await handler(line.slice(command.length).trim()) : "Unknown command " + command + ". Type /help for available commands.";
          if (result) writeLine(result);
        } else if (line) {
          turnsExecuted += 1;
          await sendTurn(line);
        }
      } catch (error) {
        writeLine(errorLine(error));
      } finally {
        processing = false;
      }
      if (terminal && !exiting) rl.prompt(true);
    }
    return Object.freeze({ chatId, turnsExecuted, commandsExecuted, usedDaemon });
  } finally {
    exiting = true;
    spinner.stop();
    remote?.events?.close();
    if (styler.color) output.write("\x1b[0m");
    registryRef?.closeAll();
    status("idle");
    rl?.close();
    db.close();
  }
}
