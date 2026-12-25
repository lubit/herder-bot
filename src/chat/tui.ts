import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import { botCliEnvironment, collectRuntimeSecrets, loadConfig, PermissionModeSchema, resolveModelConfig, type PermissionSettings } from "../core/config.ts";
import { openDatabase } from "../core/db.ts";
import { HcClient } from "../core/hc-client.ts";
import { actOnOrcaItem, buildOrcaBoardSnapshot } from "../core/orca-board.ts";
import { redactText } from "../core/redact.ts";
import type { SkillRegistryRow } from "../evolution/proposer.ts";
import { computeEvolutionStats } from "../evolution/stats.ts";
import { backfill } from "../memory/backfill.ts";
import { repositoryScopeForBot } from "../memory/context.ts";
import { MemoryMcpService } from "../memory/mcp-server.ts";
import { ControlPlane } from "../worker/control-plane.ts";
import { WorkerDispatcher } from "../worker/dispatcher.ts";
import { workerAgent } from "../worker/instance-guard.ts";
import {
  BrainEngine, createProviderRegistry, FileSystemPromptFilesProvider, FtsMemoryRecallProvider,
} from "./brain.ts";
import { performOrcaItemAction } from "./board-routes.ts";
import { HerdrLocalChannelAdapter, InboundHub } from "./channel.ts";
import {
  EndpointFileSchema, SendChatRequestSchema, SqliteChatStore, ToolApprovalRequestSchema, ToolApprovalResolvedSchema,
  type ApprovalDecision, type ChatEventRecord, type DecideApprovalRequest, type EndpointFile, type SendChatRequest, type ToolApprovalRequest,
} from "./contracts.ts";
import {
  createMarkdownStreamer, createSpinner, createStyler, formatAsyncNotice, formatPhaseLabel,
  formatToolEvent, formatTurnFooter, formatUserPrompt, terminalText,
} from "./tui-format.ts";
import { connectTuiEvents, createTuiModelCommands, createTuiModelState, engineLabel, TUI_MODEL_HELP } from "./tui-model.ts";
import { createTuiContextCommands, readTuiHistory, TUI_CONTEXT_HELP, type HistoryTurn } from "./tui-context.ts";
import { createTuiRunCommands, formatHistoryTurnForTui, routeTuiRunEvent, TUI_RUN_HELP } from "./tui-runs.ts";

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
    if (!response.ok) {
      let detail = "";
      try {
        const errBody = await response.json() as { error?: unknown; message?: unknown; reason?: unknown } | null;
        const msg = errBody?.message ?? errBody?.reason ?? errBody?.error;
        if (typeof msg === "string" && msg.trim()) detail = ": " + msg.trim();
      } catch { /* ignore non-json error bodies */ }
      throw new Error("HTTP " + response.status + detail);
    }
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

function cleanPayload(payload: ChatEventRecord["payload"], clean: (text: string) => string) {
  return Object.fromEntries(Object.entries(payload).map(([key, value]) => [key, typeof value === "string" ? clean(value) : value]));
}

function createTurnRenderer(output: Writable, terminal: boolean, styler: ReturnType<typeof createStyler>,
  spinner: ReturnType<typeof createSpinner>, selection: { readonly provider: string; readonly model: string }, showThinking: boolean) {
  const markdown = createMarkdownStreamer(output, { color: styler.color });
  const activeTools = new Map<string, string>();
  let block: "thinking" | "reply" | undefined;
  let hasNewline = false, replied = false, timerInitialized = false, cancelling = false;
  let label = formatPhaseLabel({ phase: "starting" }, selection.provider, selection.model);
  let phase: ChatEventRecord["payload"] = { phase: "starting" };
  const activeToolLabel = () => {
    if (activeTools.size === 0) return undefined;
    const names = [...activeTools.values()];
    return names.length > 1 ? `${names[names.length - 1]!} (+${names.length - 1})` : names[names.length - 1]!;
  };
  const renderSpinner = () => {
    label = formatPhaseLabel(phase, selection.provider, selection.model, activeToolLabel());
    if (block || cancelling) return;
    if (spinner.isActive()) spinner.update(label);
    else { spinner.start(label, { resetTimer: !timerInitialized }); timerInitialized = true; }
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
    replied = true; block = "reply"; markdown.write(text); hasNewline = text.endsWith("\n");
  };
  const finish = () => { spinner.stop(); finishBlock(); };
  return {
    start: renderSpinner, finish, isReplying: () => block === "reply",
    notice(line: string) {
      const wasSpinning = spinner.isActive();
      finish(); output.write(line + "\n");
      if (wasSpinning && !cancelling) spinner.start(label, { resetTimer: false });
    },
    cancelling() { cancelling = true; finish(); output.write(styler.dim("正在取消当前回复…") + "\n"); },
    event({ kind, payload }: Pick<ChatEventRecord, "kind" | "payload">) {
      const text = typeof payload.text === "string" ? payload.text : "";
      if (kind === "turn_status") {
        if (!showThinking && payload.phase === "thinking") enterThinkingSpinner(payload);
        else { phase = payload; renderSpinner(); }
      } else if (kind === "thinking_delta") {
        if (!showThinking) enterThinkingSpinner({ ...phase, phase: "thinking" });
        else if (text) {
          spinner.stop();
          if (block !== "thinking") { finishBlock(); output.write(styler.dim("thinking>") + "\n"); }
          output.write(styler.dim(text)); block = "thinking"; hasNewline = text.endsWith("\n");
        }
      } else if (kind === "tool_event") {
        finish(); output.write(formatToolEvent(payload, styler) + "\n");
        const toolName = typeof payload.tool === "string" && payload.tool.trim() ? payload.tool.trim() : "tool";
        const toolKey = typeof payload.id === "string" && payload.id.trim() ? payload.id.trim() : toolName;
        if (payload.state === "running") { activeTools.set(toolKey, toolName); phase = { ...phase, phase: "tool" }; renderSpinner(); }
        else {
          activeTools.delete(toolKey);
          if (activeTools.size > 0) { phase = { ...phase, phase: "tool" }; renderSpinner(); }
          else if (!cancelling) { phase = { ...phase, phase: "thinking" }; renderSpinner(); }
        }
      } else if (kind === "delta") {
        if (text) reply(text);
      } else if (kind === "turn_done") {
        activeTools.clear();
        if (!replied && typeof payload.reply_md === "string" && payload.reply_md) reply(payload.reply_md);
        finish();
        if (typeof payload.error === "string") output.write("Error: " + payload.error + "\n");
        if (typeof payload.status === "string" && payload.status !== "succeeded") output.write("[" + payload.status + "]\n");
        const footer = terminal && formatTurnFooter(payload, styler);
        if (footer) output.write(footer + "\n");
      }
    },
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
  events?: ReturnType<typeof connectTuiEvents>;
  subscribedCursor?: ChatCursor;
  connecting?: { readonly cursor: ChatCursor; readonly ready: Promise<void> };
}

interface ChatCursor { seq: number | null; approvalSeq: number; }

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
  TUI_RUN_HELP,
  "  /recall [query]    Recall pitfalls and search memory for this repo",
  "  /skills            List skills and their autonomy levels",
  "  /stats             Show evolution stats",
  "  /backfill [days]   Import local agent history (default 14 days)",
  TUI_CONTEXT_HELP,
  TUI_MODEL_HELP,
  "  " + DISPATCH_USAGE,
  "  /thinking [on|off] Show or toggle thinking previews",
  "  /stop              Cancel the current reply",
  "  /approve [once|session]    Approve the first pending tool request",
  "  /deny [reason]     Deny the first pending tool request",
  "  /permission [none|ask|auto]  查看或切换工具审批模式",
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

function resolveTuiBot(db: Database, chatId: string, bots: Snapshot["bots"]) {
  const row = db.query<{ bot_id: string }>("SELECT bot_id FROM chats WHERE chat_id = ?").get(chatId);
  if (row) {
    const owned = bots.find(({ botId }) => botId === row.bot_id);
    if (!owned) throw new Error("Unknown Bot: " + row.bot_id);
    return owned;
  }
  return bots.find(({ botId }) => chatId === botId + ":home") ?? bots.find(({ botId }) => botId === "main")!;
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
  const baseConfig = loadConfig(env);
  const db = openDatabase(baseConfig.dbPath, { recoverRunning: false });
  const repoSlug = options.repoSlug?.trim() || basename(cwd) || "local";
  let chatId = options.chatId?.trim() || "default";
  let showThinking = false, usedDaemon = false, processing = false, exiting = false;
  let turnsExecuted = 0, commandsExecuted = 0;
  let rl: Interface | undefined, registryRef: ReturnType<typeof createProviderRegistry> | undefined;
  let remote: DaemonSession | undefined, activeTurn: ActiveTurn | undefined;
  let chatCursor: ChatCursor = { seq: null, approvalSeq: 0 };
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  const approvals = new Map<string, ToolApprovalRequest>();
  const deciding = new Set<string>();

  const status = (state: "idle" | "working" | "blocked") => { output.write(formatOsc7501(state)); };
  const approvalStatus = () => status(approvals.size > 0 ? "blocked" : activeTurn && !activeTurn.done ? "working" : "idle");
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

  try {
    const initial = buildOrcaBoardSnapshot(db, baseConfig);
    const bot = resolveTuiBot(db, chatId, initial.bots);
    const config = bot.botId === "main" ? baseConfig : loadConfig(env, bot.botId);
    const defaults = resolveModelConfig(config.bot.model, env, bot.botId);
    const models = createTuiModelState(defaults, options);
    const secrets = collectRuntimeSecrets(config, env);
    const clean = (text: string) => redactText(terminalText(text), secrets);
    const writeLine = (line: string) => { output.write(clean(line) + "\n"); };

    const emitAsyncLine = (line: string, turn: ActiveTurn | undefined, bufferIfReplying: boolean) => {
      if (turn && !turn.done) {
        if (bufferIfReplying && turn.renderer.isReplying()) turn.notices.push(line);
        else turn.renderer.notice(line);
        return;
      }
      if (terminal && !processing) output.write(styler.color ? "\r\x1b[2K\x1b[0m" : "\r\x1b[2K");
      output.write(line + "\n");
      if (terminal && !processing) rl?.prompt(true);
    };

    const showApproval = (approval: ToolApprovalRequest) => {
      const label = [approval.display_name || approval.tool_name, approval.summary, approval.description, approval.decision_reason]
        .filter((text, index, entries) => text && entries.indexOf(text) === index).join(" · ");
      const session = approval.allow_session_supported ? " · /approve session（" + approval.rule_key + "）" : "";
      const choices = "/approve once" + session + " · /deny";
      emitAsyncLine(clean("待审批 " + label + (approvals.size > 1 ? "（" + approvals.size + " 项）" : "") + "\n  " + choices), activeTurn, false);
      spinner.stop();
    };

    const syncApprovals = async (session: DaemonSession, cursor: ChatCursor, targetChat: string) => {
      const query = new URLSearchParams({ chat_id: targetChat });
      const snapshot = await session.api<{
        ok?: boolean; chat_id?: string; last_seq?: number; approvals?: unknown[];
      }>("/v1/chat/approvals?" + query, 1_500).catch(() => undefined);
      if (exiting || session !== remote || cursor !== chatCursor || snapshot?.ok !== true || snapshot.chat_id !== targetChat
        || snapshot.last_seq === undefined || !Number.isSafeInteger(snapshot.last_seq) || snapshot.last_seq < cursor.approvalSeq
        || !Array.isArray(snapshot.approvals)) return false;
      const items = ToolApprovalRequestSchema.array().safeParse(snapshot.approvals);
      if (!items.success || items.data.some((approval) => approval.chat_id !== targetChat)) return false;
      const previous = new Set(approvals.keys());
      approvals.clear();
      for (const item of items.data) approvals.set(item.approval_id, item);
      cursor.approvalSeq = snapshot.last_seq;
      for (const item of items.data) if (!previous.has(item.approval_id)) showApproval(item);
      if (approvals.size || previous.size) approvalStatus();
      return true;
    };

    const receive = (event: ChatEventRecord) => {
      if (exiting || event.chat_id !== chatId || !event.payload || typeof event.payload !== "object") return;
      const { kind, payload } = event;
      const turn = activeTurn;
      if (kind === "tool_approval_request" || kind === "tool_approval_resolved") {
        if (event.seq <= chatCursor.approvalSeq) return;
        chatCursor.approvalSeq = event.seq;
        if (kind === "tool_approval_request") {
          const parsed = ToolApprovalRequestSchema.safeParse(payload);
          if (parsed.success && parsed.data.chat_id === chatId && !approvals.has(parsed.data.approval_id)) {
            approvals.set(parsed.data.approval_id, parsed.data);
            showApproval(parsed.data);
            approvalStatus();
          }
        } else {
          const parsed = ToolApprovalResolvedSchema.safeParse(payload);
          if (parsed.success && parsed.data.chat_id === chatId && approvals.delete(parsed.data.approval_id)) {
            const { decision, reason, tool_name } = parsed.data;
            if (decision === "deny" || (reason !== "safe_readonly" && reason !== "session_rule")) {
              emitAsyncLine(clean("审批结果 " + tool_name + " · " + decision + " · " + reason), turn, false);
            }
            approvalStatus();
          }
        }
        return;
      }
      if (kind === "turn_done") {
        let changed = false;
        for (const [id, approval] of approvals) if (approval.turn_id === event.turn_id) changed = approvals.delete(id) || changed;
        if (changed) approvalStatus();
      }
      const routed = routeTuiRunEvent(event, {
        isReplying: Boolean(turn && !turn.done && turn.renderer.isReplying()),
        styler,
        secrets,
      });
      if (routed.handled) {
        if (routed.action === "ignore") return;
        if (routed.action === "buffer" && turn && !turn.done) { turn.notices.push(routed.text); return; }
        emitAsyncLine(routed.text, turn, true);
        return;
      }
      if (kind === "system_notice" || kind === "worker_card") {
        if (kind === "system_notice" && typeof payload.bot_id === "string" && payload.bot_id !== bot.botId) return;
        if (kind === "system_notice") models.receiveNotice(payload);
        emitAsyncLine(formatAsyncNotice({ kind, payload: cleanPayload(payload, clean) }, styler), turn, true);
        return;
      }
      if (!turn || turn.done || !event.turn_id) return;
      if (kind === "user_msg" && payload.client_msg_id === turn.request.client_msg_id) bindTurn(turn, event.turn_id);
      if (event.turn_id !== turn.id) return;
      if (kind !== "turn_status" || payload.status !== "needs_you") turn.renderer.event({ kind, payload: cleanPayload(payload, clean) });
      if (approvals.size) spinner.stop();
      if (kind === "turn_done") { turn.done = true; turn.completion.resolve(); }
    };

    const receiveRemote = (session: DaemonSession, event: ChatEventRecord) => {
      if (exiting || remote !== session || event.chat_id !== chatId || !Number.isSafeInteger(event.seq) || event.seq <= (chatCursor.seq ?? 0)) return;
      chatCursor.seq = event.seq;
      receive(event);
    };

    let discovering: Promise<DaemonSession | undefined> | undefined;
    const refreshDaemon = () => {
      if (remote?.events?.isOpen()) return Promise.resolve(remote);
      return discovering ??= detectLiveEndpoint(config.stateDir, fetchImpl).then((endpoint) => {
        if (!endpoint || exiting) return undefined;
        if (remote && endpoint.pid === remote.endpoint.pid && endpoint.port === remote.endpoint.port
          && endpoint.generation === remote.endpoint.generation && endpoint.token === remote.endpoint.token) return remote;
        const previous = remote;
        remote = { endpoint, api: daemonRequest(endpoint, fetchImpl) };
        previous?.events?.close();
        return remote;
      }).finally(() => { discovering = undefined; });
    };

    let reconnectDelay = 250;
    const scheduleReconnect = () => {
      if (!terminal || exiting || reconnectTimer) return;
      reconnectTimer = setTimeout(async () => {
        reconnectTimer = undefined;
        if (exiting) return;
        try {
          const session = await refreshDaemon();
          if (session) await subscribe(session);
        } catch { /* HTTP fallback remains available while the stream reconnects. */ }
        if (!remote?.events?.isOpen()) scheduleReconnect();
      }, reconnectDelay);
      reconnectTimer.unref?.();
      reconnectDelay = Math.min(5_000, reconnectDelay * 2);
    };

    const subscribe = (session: DaemonSession): Promise<void> => {
      const cursor = chatCursor, targetChat = chatId;
      if (session.connecting?.cursor === cursor) return session.connecting.ready;
      if (session.subscribedCursor === cursor && session.events?.isOpen()) return Promise.resolve();
      const connect = async () => {
        const afterSeq = cursor.seq ?? await latestSeq(db, session.api, targetChat);
        if (exiting || session !== remote || cursor !== chatCursor || afterSeq === null) return;
        cursor.seq ??= afterSeq;
        if (bot.botId !== "main" && !store.getChat(targetChat)) store.ensureChat({ chat_id: targetChat, bot_id: bot.botId });
        if (bot.botId === "main" && terminal) await syncApprovals(session, cursor, targetChat);
        if (exiting || session !== remote || cursor !== chatCursor) return;
        const frames = { chat_id: targetChat, after_seq: cursor.seq };
        if (session.events?.isOpen() && session.events.send({ type: "subscribe", ...frames })) {
          session.subscribedCursor = cursor;
          return;
        }
        session.events?.close();
        const events = connectTuiEvents(
          session.endpoint, options.webSocketImpl ?? WebSocket, targetChat, cursor.seq,
          (event) => receiveRemote(session, event),
          (synced, subscribedChatId) => { if (!exiting && remote === session && subscribedChatId === chatId) models.sync(synced); },
        );
        session.events = events;
        session.subscribedCursor = cursor;
        void events.closed.then(() => { if (remote === session && session.events === events) scheduleReconnect(); });
        if (await events.ready) reconnectDelay = 250;
      };
      const ready = connect().finally(() => {
        if (session.connecting?.ready === ready) session.connecting = undefined;
      });
      session.connecting = { cursor, ready };
      return ready;
    };

    const sendDaemon = async (session: DaemonSession, turn: ActiveTurn) => {
      const { api } = session;
      const request = turn.request;
      turn.cancel = (turn_id) => {
        const body = { chat_id: request.chat_id, turn_id };
        const current = remote ?? session;
        if (current.events?.isOpen() && current.events.send({ type: "chat_cancel", ...body })) return;
        void current.api("/v1/chat/cancel", 5_000, body).catch((error) => {
          if (activeTurn === turn && !turn.done) turn.renderer.notice(clean(errorLine(error)));
        });
      };
      try {
        const result = await api<{ turn_id?: string }>("/v1/chat/send", 5_000, request);
        if (typeof result?.turn_id !== "string" || !result.turn_id) throw new Error("Missing turn_id");
        bindTurn(turn, result.turn_id);
      } catch (cause) {
        if (!turn.id) throw new Error("botd submission could not be confirmed", { cause });
      }
      usedDaemon = true;
      const deadline = options.turnTimeoutMs === undefined ? null : Date.now() + options.turnTimeoutMs;
      let failedPolls = 0;
      while (!turn.done && !exiting && (deadline === null || Date.now() < deadline)) {
        const current = remote ?? session;
        const events = current.events;
        if (events?.isOpen()) {
          failedPolls = 0;
          if (deadline === null) {
            await Promise.race([turn.completion.promise, events.closed]);
          } else {
            const { promise, resolve } = Promise.withResolvers<void>();
            const timeout = setTimeout(resolve, Math.max(0, deadline - Date.now()));
            try { await Promise.race([turn.completion.promise, events.closed, promise]); }
            finally { clearTimeout(timeout); }
          }
          continue;
        }
        const page = await readEvents(current.api, request.chat_id, chatCursor.seq ?? 0, 200, 1_500).catch(() => null);
        if (page) {
          failedPolls = 0;
          for (const event of page.events ?? []) receiveRemote(current, { ...event, chat_id: event.chat_id ?? request.chat_id });
        } else if (++failedPolls === 3 && !turn.done && !exiting) {
          failedPolls = 0;
          const live = await refreshDaemon();
          if (!live && !turn.done && !exiting) {
            turn.renderer.finish();
            writeLine("[lost connection to botd while waiting for reply]");
            return;
          }
        }
        if (!turn.done && !exiting && page?.events?.length !== 200) {
          await Bun.sleep(options.pollIntervalMs ?? 25);
        }
      }
      if (!turn.done && !exiting) { turn.renderer.finish(); writeLine("[timeout waiting for botd reply]"); }
    };

    const snapshot = () => buildOrcaBoardSnapshot(db, baseConfig, { botId: bot.botId });
    const store = new SqliteChatStore(db, { secrets });
    const startingThread = store.getChat(chatId);
    let scopeRepo = startingThread ? startingThread.scope_repo : repoSlug;
    const repositories = repositoryScopeForBot(config, cwd, repoSlug);
    const recall = new MemoryMcpService({ db, memoryDir: config.memoryDir, botId: bot.botId, repositories, secrets });
    const dispatcher = new WorkerDispatcher(db, new HcClient(), { stateDir: config.stateDir, secrets });
    const controlPlane = new ControlPlane(db, dispatcher, secrets);
    const botEnv = bot.botId === "main" ? env : botCliEnvironment(config, env);
    const registry = createProviderRegistry(config, {
      cwd, env: botEnv, memoryService: recall, controlPlane, fetchImpl, persistent: terminal,
    });
    registryRef = registry;
    const hub = new InboundHub();
    const adapter = new HerdrLocalChannelAdapter();
    hub.register(adapter);
    const local = new BrainEngine({
      store, hub, db, botId: bot.botId, secrets, providerRegistry: registry,
      promptFiles: new FileSystemPromptFilesProvider({
        soulPath: join(bot.botDir, "SOUL.md"),
        memoryPath: join(bot.botDir, "MEMORY.md"),
        userPath: join(config.memoryDir, "USER.md"),
      }, { db, botId: bot.botId, memoryDir: config.memoryDir, repositories }),
      memoryRecall: new FtsMemoryRecallProvider(db, bot.botId, repositories),
    });

    const replay = (turns: readonly HistoryTurn[]) => {
      let hasReplayedTurn = false;
      for (const turn of turns) {
        if (turn.status !== "succeeded" || turn.reply_md === null) continue;
        if (hasReplayedTurn) output.write("\n");
        hasReplayedTurn = true;
        if (turn.turn_kind !== "user") {
          output.write(formatHistoryTurnForTui({ ...turn, client_msg_id: turn.client_msg_id ?? "" }, styler, secrets) + "\n");
        } else {
          output.write(
            styler.yellow("you> " + clean(turn.user_text).slice(0, 200)) + "\n"
            + styler.dim("assistant> " + clean(turn.reply_md).slice(0, 400)) + "\n",
          );
        }
      }
    };
    const initialDaemon = await refreshDaemon();
    const initialHistory = terminal && initialDaemon
      ? await readTuiHistory(store, chatId, initialDaemon).catch(() => undefined) : undefined;
    if (initialHistory?.bot_id === bot.botId) chatCursor.seq = initialHistory.last_seq;
    if (initialDaemon && terminal) {
      await subscribe(initialDaemon);
      if (!initialDaemon.events?.isOpen()) scheduleReconnect();
    }
    approvalStatus();
    writeLine([bot.name + " TUI", "Thread " + chatId, engineLabel(models.current()), initialDaemon ? "daemon" : "local",
      "Needs you " + bot.needsYouCount,
      "Workers " + bot.homeChat.workers.filter((worker) => worker.status === "working").length,
      "记忆 " + initial.skillsAndStats.episodes.total, "/model · /runs · /dispatch · /help"].join(" · "));
    if (terminal) replay(initialHistory?.bot_id === bot.botId ? initialHistory.turns : store.listTurns(chatId, 6));

    const sendTurn = async (line: string) => {
      const override = models.turnOverride();
      const request = SendChatRequestSchema.parse({
        chat_id: chatId, client_msg_id: "tui-" + randomUUID(), text: line, channel: "herdr_local", scope_repo: scopeRepo ?? undefined, ...override,
      });
      if (terminal && turnsExecuted > 1) output.write("\n");
      const renderer = createTurnRenderer(output, terminal, styler, spinner, models.current(), showThinking);
      const turn: ActiveTurn = { request, renderer, completion: Promise.withResolvers(), notices: [], cancelling: false, done: false };
      activeTurn = turn;
      approvalStatus();
      renderer.start();
      try {
        const daemon = await refreshDaemon();
        if (daemon) await subscribe(daemon);
        if (turn.cancelling) return;
        if (daemon && chatCursor.seq !== null) {
          models.consumeNotice(override);
          await sendDaemon(daemon, turn);
        } else {
          turn.cancel = (id) => { local.cancelTurn(chatId, id); };
          const unsubscribe = adapter.subscribe(({ event }) => receive(event));
          try {
            const enqueued = local.enqueueTurn({ ...request, ...models.current() });
            bindTurn(turn, enqueued.turn.turn_id);
            await enqueued.done;
          } finally { unsubscribe(); }
        }
      } finally {
        renderer.finish();
        for (const notice of turn.notices) output.write(notice + "\n");
        activeTurn = undefined;
        approvalStatus();
      }
    };

    const daemonCommands = { db, botId: bot.botId, getDaemon: refreshDaemon, onUsedDaemon: () => { usedDaemon = true; } };

    const decideApproval = async (decision: ApprovalDecision, message?: string) => {
      const targetChat = chatId, cursor = chatCursor;
      let approval = approvals.values().next().value;
      const daemon = await refreshDaemon();
      if (!approval && daemon) {
        await syncApprovals(daemon, cursor, targetChat);
        if (cursor === chatCursor) approval = approvals.values().next().value;
      }
      if (!approval || cursor !== chatCursor) return "当前没有待审批的工具请求。";
      const id = approval.approval_id;
      if (deciding.has(id)) return "该审批正在提交。";
      if (decision === "allow_session" && !approval.allow_session_supported) {
        return "此请求可用 /approve once 放行，或用 /deny 拒绝。";
      }
      const body: DecideApprovalRequest = {
        chat_id: targetChat, approval_id: id, turn_id: approval.turn_id, decision, message,
      };
      deciding.add(id);
      try {
        const result = daemon
          ? await daemon.api<ReturnType<BrainEngine["decideApproval"]>>("/v1/chat/approvals/decide", 5_000, body)
          : local.decideApproval(body);
        usedDaemon ||= daemon !== undefined;
        if (result?.ok !== true) throw new Error("Invalid approval response");
        if (cursor === chatCursor && approvals.delete(id)) approvalStatus();
        return "已提交审批 " + approval.tool_name + " · " + result.decision;
      } catch (error) {
        if (daemon) await syncApprovals(daemon, cursor, targetChat);
        throw error;
      } finally { deciding.delete(id); }
    };

    const permissionCommands = {
      "/approve": (arg: string) => {
        if (!arg || arg === "once") return decideApproval("allow_once");
        if (arg === "session") return decideApproval("allow_session");
        throw new Error("Usage: /approve [once|session]");
      },
      "/deny": (arg: string) => decideApproval("deny", arg || undefined),
      "/permission": async (arg: string) => {
        const mode = arg ? PermissionModeSchema.safeParse(arg.toLowerCase()) : undefined;
        if (mode && !mode.success) throw new Error("用法 /permission [none|ask|auto]");
        const requested = mode?.data;
        const daemon = await refreshDaemon();
        const settings = daemon
          ? await daemon.api<PermissionSettings>(requested ? "/v1/permissions" : "/v1/permissions?bot_id=" + bot.botId,
            5_000, requested ? { bot_id: bot.botId, permission_mode: requested } : undefined)
          : requested ? local.setPermissionMode(config.botDir, requested) : local.permissionSettings(config.botDir);
        usedDaemon ||= daemon !== undefined;
        if (daemon && (requested === "none" || requested === "ask")) await syncApprovals(daemon, chatCursor, chatId);
        const descriptions = {
          none: "仅使用免审白名单",
          ask: "可识别的只读命令免审，其余请求审批",
          auto: "网关下 Claude 可自动放行写操作，CLI 发出审批请求时由你决定",
        } as const;
        return "权限模式（" + bot.botId + "）" + settings.permission_mode + " · " + descriptions[settings.permission_mode]
          + " · 审批超时 " + settings.approval_timeout_ms / 1_000 + " 秒 · 免审规则 " + settings.extra_allowed_tools.length + " 条";
      },
    };

    const handlers: Readonly<Record<string, (arg: string) => string | Promise<string>>> = {
      ...permissionCommands,
      ...createTuiRunCommands({ ...daemonCommands, secrets }),
      ...createTuiModelCommands({ ...daemonCommands, botDir: config.botDir, registry, state: models, getChatId: () => chatId }),
      ...createTuiContextCommands({ store, botId: bot.botId, homeId: bot.homeChat.chatId, repoSlug,
        currentChat: () => chatId, getDaemon: refreshDaemon, onUsedDaemon: daemonCommands.onUsedDaemon,
        clearLocal: (id) => local.clearChatContext(id),
        async select(id, repo, seq, turns) {
          chatId = id;
          scopeRepo = repo;
          chatCursor = { seq, approvalSeq: 0 };
          if (approvals.size) { approvals.clear(); approvalStatus(); }
          if (terminal) output.write("\x1b[2J\x1b[H");
          replay(turns);
          if (remote && terminal) await subscribe(remote);
        },
      }),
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
        const offlineAction = () => {
          if (!db.query("SELECT 1 FROM bot_items WHERE item_id = ? AND kind = 'skill_proposal' AND json_extract(payload_json, '$.source') = 'reflection'").get(itemId)) {
            return { ok: true, ...actOnOrcaItem(db, { itemId, action, choice }) };
          }
          const { body, statusCode } = performOrcaItemAction({ db, store, localAdapter: adapter, memoryDir: config.memoryDir, secrets,
            reflectionRepositories: (botId) => botId === bot.botId ? repositories : undefined }, { item_id: itemId, action, choice });
          if (statusCode !== 200) throw new Error(String(body.message ?? body.error));
          return body;
        };
        const result = daemon
          ? await daemon.api<{ ok?: boolean; status?: string }>("/v1/orca/items/action", 5_000, { item_id: itemId, action, choice })
          : offlineAction();
        if (result?.ok !== true || typeof result.status !== "string") throw new Error("Invalid botd action response");
        usedDaemon ||= daemon !== undefined;
        return "Updated " + itemId + " -> " + result.status;
      },
      "/workers": () => formatWorkers(snapshot().bots.find(({ botId }) => botId === bot.botId)!.homeChat.workers),
      "/recall": (query) => formatRecall(recall, scopeRepo ?? repoSlug, query, secrets),
      "/skills": () => formatSkills(db, snapshot().skillsAndStats.skills),
      "/stats": () => formatStats(db),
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
        } finally { status("idle"); }
      },
    };

    rl = createInterface({ input, output, terminal, prompt: formatUserPrompt(styler.color) });
    const lines = rl[Symbol.asyncIterator]();
    const immediate = new Map<number, Promise<void>>();
    let received = 0, handled = 0;
    let lastInterrupt: number | undefined;
    rl.on("line", (line: string) => {
      if (styler.color) output.write("\x1b[0m");
      received++; lastInterrupt = undefined;
      const trimmed = line.trim();
      if (trimmed === "/stop" && cancelTurn()) immediate.set(received, Promise.resolve());
      else if (activeTurn && !activeTurn.done) {
        const command = trimmed.split(/\s+/u, 1)[0]!;
        if (!Object.hasOwn(permissionCommands, command)) return;
        const handler = permissionCommands[command as keyof typeof permissionCommands];
        const run = Promise.resolve().then(() => handler(trimmed.slice(command.length).trim())).then((result) => {
          if (result && !exiting) emitAsyncLine(clean(result), activeTurn, false);
        }).catch((error) => { if (!exiting) emitAsyncLine(clean(errorLine(error)), activeTurn, false); });
        immediate.set(received, run);
      }
    });
    if (terminal) {
      const prompt = rl;
      rl.on("SIGINT", () => {
        if (styler.color) output.write("\x1b[0m");
        if (cancelTurn()) return;
        if (prompt.line) {
          lastInterrupt = undefined;
          prompt.write(null, { ctrl: true, name: "e" }); prompt.write(null, { ctrl: true, name: "u" });
        } else if (lastInterrupt !== undefined && Date.now() - lastInterrupt <= 3_000) {
          exiting = true; writeLine("Bye."); prompt.close(); return;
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
      const alreadyStarted = immediate.get(++handled);
      if (alreadyStarted) {
        commandsExecuted++;
        immediate.delete(handled);
        await alreadyStarted;
        if (terminal && !exiting) rl.prompt(true);
        continue;
      }
      const line = raw.trim();
      processing = true;
      try {
        if (line.startsWith("/")) {
          commandsExecuted += 1;
          const command = line.split(/\s+/u, 1)[0]!;
          if (command === "/exit" || command === "/quit") { writeLine("Bye."); break; }
          const handler = handlers[command];
          const result = handler ? await handler(line.slice(command.length).trim()) : "Unknown command " + command + ". Type /help for available commands.";
          if (result) writeLine(result);
        } else if (line) {
          turnsExecuted += 1; await sendTurn(line);
        }
      } catch (error) { writeLine(errorLine(error)); }
      finally { processing = false; }
      if (terminal && !exiting) rl.prompt(true);
    }
    return Object.freeze({ chatId, turnsExecuted, commandsExecuted, usedDaemon });
  } finally {
    exiting = true; clearTimeout(reconnectTimer); spinner.stop(); remote?.events?.close();
    if (styler.color) output.write("\x1b[0m");
    registryRef?.closeAll(); status("idle"); rl?.close(); db.close();
  }
}
