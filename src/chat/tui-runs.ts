import type { Database } from "bun:sqlite";
import { redactText } from "../core/redact.ts";
import type { ChatEventRecord, ChatTurnRecord } from "./contracts.ts";
import { terminalText, type Styler } from "./tui-format.ts";
import { SqliteRunStore, type QuestionView, type RunSnapshotView } from "../worker/run-store.ts";

export const TUI_RUN_HELP = [
  "  /runs [open|all]           List orchestration runs for this bot",
  "  /run <run_id>              Show run dispatches and questions",
  "  /answer <Q#|qid> <reply>   Answer a worker question (choice # or text)",
  "  /keep <work_id|#N>         Keep a worker terminal and prevent reaping",
  "  /cancel <run_id|disp_id>   Cancel a run or dispatch (kept workers stay)",
].join("\n");

export interface TuiRunDaemonClient {
  api<T>(path: string, timeoutMs: number, body?: unknown): Promise<T>;
}

export interface TuiRunCommandDeps {
  readonly db: Database;
  readonly botId: string;
  readonly secrets?: readonly string[];
  readonly getDaemon: () => Promise<TuiRunDaemonClient | undefined>;
  readonly onUsedDaemon?: () => void;
}

export type TuiRunEventRoute =
  | Readonly<{ readonly handled: false }>
  | Readonly<{ readonly handled: true; readonly action: "ignore" }>
  | Readonly<{ readonly handled: true; readonly action: "print" | "buffer"; readonly text: string }>;

function cleanLine(value: unknown, secrets: readonly string[]): string {
  return typeof value === "string" ? terminalText(redactText(value, secrets)).trim() : "";
}

function excerpt(text: string, maxChars: number): string {
  const oneLine = text.replace(/\s+/gu, " ").trim();
  return oneLine.length <= maxChars ? oneLine : `${oneLine.slice(0, Math.max(0, maxChars - 1))}…`;
}

function extractRunIdFromMeta(
  payload: Readonly<Record<string, unknown>>,
  fallbackClientMsgId?: string,
  fallbackUserText?: string,
): string {
  if (typeof payload.run_id === "string" && payload.run_id.trim()) return payload.run_id.trim();
  const clientMsgId = typeof payload.client_msg_id === "string" ? payload.client_msg_id : (fallbackClientMsgId ?? "");
  if (clientMsgId.startsWith("run_summary:")) return clientMsgId.slice("run_summary:".length);
  const text = fallbackUserText ?? "";
  const match = /^\[run:([^\s\]]+)\s+summary\]$/u.exec(text.trim());
  return match?.[1] ?? "unknown";
}

export function isNonUserTurnEvent(event: Pick<ChatEventRecord, "kind" | "payload">): boolean {
  if (event.kind === "run_summary" || event.kind === "run_update") return true;
  const turnKind = event.payload?.turn_kind;
  return typeof turnKind === "string" && turnKind !== "user";
}

export function formatRunQuestionCard(
  payload: Readonly<Record<string, unknown>>,
  styler: Styler,
  secrets: readonly string[] = [],
): string {
  const shortId = cleanLine(payload.short_id, secrets) || cleanLine(payload.question_id, secrets) || "Q?";
  const title = cleanLine(payload.title, secrets) || cleanLine(payload.dispatch_id, secrets) || "Worker";
  const kind = cleanLine(payload.kind, secrets) === "escalation" ? "escalation" : "needs_you";
  const prompt = cleanLine(payload.prompt, secrets) || cleanLine(payload.summary, secrets);
  const rawChoices = Array.isArray(payload.choices) ? payload.choices : [];
  const choices = rawChoices
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => cleanLine(item, secrets));
  const allowText = payload.allow_text !== false;

  const lines = [
    `${styler.yellow(`[${kind}]`)} ${styler.bold(shortId)} · ${title}`,
    ...(prompt ? [`  ${excerpt(prompt, 400)}`] : []),
    ...choices.map((choice, idx) => `  ${styler.cyan(`${idx + 1})`)} ${choice}`),
  ];
  const hintArg = choices.length > 0
    ? (allowText ? `<1..${choices.length}|text>` : `<1..${choices.length}>`)
    : "<text>";
  lines.push(`  ${styler.dim(`Reply: /answer ${shortId} ${hintArg}`)}`);
  return lines.join("\n");
}

export function formatRunSummaryNotice(
  event: Pick<ChatEventRecord, "kind" | "turn_id" | "payload">,
  styler: Styler,
  secrets: readonly string[] = [],
): string {
  const runId = extractRunIdFromMeta(event.payload);
  const shortRun = runId.length > 18 ? runId.slice(0, 18) : runId;
  const status = cleanLine(event.payload.status, secrets);
  const reply = cleanLine(event.payload.reply_md, secrets) || cleanLine(event.payload.text, secrets);
  const error = cleanLine(event.payload.error, secrets);
  const header = styler.accent(`[run ${shortRun} 汇总]`);
  if (reply) return `${header}\n${reply}`;
  if (error) return `${header} ${styler.red(error)}`;
  return `${header} ${styler.dim(status || "completed")}`;
}

export function formatHistoryTurnForTui(
  turn: Pick<ChatTurnRecord, "turn_id" | "turn_kind" | "client_msg_id" | "user_text" | "reply_md">,
  styler: Styler,
  secrets: readonly string[] = [],
): string {
  const reply = cleanLine(turn.reply_md, secrets);
  if (turn.turn_kind === "run_summary") {
    const runId = extractRunIdFromMeta({}, turn.client_msg_id, turn.user_text);
    const shortRun = runId.length > 18 ? runId.slice(0, 18) : runId;
    return `${styler.accent(`[run ${shortRun} 汇总]`)}\n${reply}`;
  }
  if (turn.turn_kind === "bot_delegate") {
    return `${styler.cyan("[delegate]")} ${excerpt(cleanLine(turn.user_text, secrets), 160)}\n${reply}`;
  }
  const userLine = excerpt(cleanLine(turn.user_text, secrets), 200);
  return `${styler.yellow(`you> ${userLine}`)}\n${reply}`;
}

export function routeTuiRunEvent(
  event: Pick<ChatEventRecord, "kind" | "turn_id" | "payload">,
  options: Readonly<{ readonly isReplying: boolean; readonly styler: Styler; readonly secrets?: readonly string[] }>,
): TuiRunEventRoute {
  const secrets = options.secrets ?? [];
  const { styler, isReplying } = options;

  if (event.kind === "worker_card" && typeof event.payload.question_id === "string" && event.payload.status === "needs_you") {
    return Object.freeze({
      handled: true,
      action: isReplying ? "buffer" : "print",
      text: formatRunQuestionCard(event.payload, styler, secrets),
    });
  }

  if (!isNonUserTurnEvent(event)) return Object.freeze({ handled: false });

  if (event.kind === "run_summary" || (event.kind === "turn_done" && event.payload.turn_kind === "run_summary")) {
    return Object.freeze({
      handled: true,
      action: isReplying ? "buffer" : "print",
      text: formatRunSummaryNotice(event, styler, secrets),
    });
  }

  if (event.kind === "run_update") {
    const title = cleanLine(event.payload.title, secrets) || cleanLine(event.payload.dispatch_id, secrets) || "dispatch";
    const status = cleanLine(event.payload.status, secrets) || "updated";
    const summary = cleanLine(event.payload.summary, secrets);
    const line = `${styler.cyan("[run]")} ${title} · ${status}${summary ? ` — ${styler.dim(excerpt(summary, 140))}` : ""}`;
    return Object.freeze({ handled: true, action: isReplying ? "buffer" : "print", text: line });
  }

  // Suppress intermediate streaming events (delta/thinking_delta/tool_event/user_msg) of background non-user turns.
  return Object.freeze({ handled: true, action: "ignore" });
}

function formatRunList(runs: readonly RunSnapshotView[], mode: string, secrets: readonly string[]): string {
  if (runs.length === 0) return `No ${mode === "all" ? "" : "open "}runs.`;
  return runs.map((view) => {
    const { run, progress, questions } = view;
    const openQs = questions.filter((q) => q.status === "open").map((q) => q.short_id);
    const qTag = openQs.length > 0 ? ` · needs_you(${openQs.join(",")})` : "";
    const obj = excerpt(redactText(run.objective, secrets), 80);
    return `${run.run_id} [${run.status}] ${progress.settled}/${progress.total} settled`
      + ` (run:${progress.running} wait:${progress.waiting} q:${progress.queued})${qTag}\n  ${obj}`;
  }).join("\n");
}

function formatRunDetail(view: RunSnapshotView, secrets: readonly string[]): string {
  const { run, dispatches, questions, progress } = view;
  const lines = [
    `Run ${run.run_id} [${run.status}] · bot=${run.initiator_bot_id} · ${progress.settled}/${progress.total} settled`,
    `Objective: ${excerpt(redactText(run.objective, secrets), 240)}`,
    ...(run.summary_turn_id ? [`Summary turn: ${run.summary_turn_id} (attempts=${run.summary_attempts})`] : []),
    "Dispatches:",
  ];
  for (const d of dispatches) {
    let resultNote = "";
    if (d.result_json) {
      try {
        const parsed = JSON.parse(d.result_json) as Record<string, unknown>;
        const txt = typeof parsed.text === "string" ? parsed.text : typeof parsed.reason === "string" ? parsed.reason : "";
        if (txt) resultNote = ` — ${excerpt(redactText(txt, secrets), 120)}`;
      } catch { /* ignore malformed json */ }
    }
    lines.push(`  #${d.seq} ${d.dispatch_id} [${d.status}] ${d.title} (${d.target_agent ?? d.target_kind})${d.work_id ? ` work=${d.work_id}` : ""}${resultNote}`);
  }
  if (questions.length > 0) {
    lines.push("Questions:");
    for (const q of questions) {
      const delivery = q.status === "answered" ? (q.delivered_at ? "delivered" : "pending_delivery") : q.status;
      lines.push(`  ${q.short_id} (${q.question_id}) [${delivery}] v${q.version}: ${excerpt(redactText(q.prompt, secrets), 160)}`);
      if (q.choices.length > 0) {
        lines.push(`    choices: ${q.choices.map((c, i) => `${i + 1}) ${c}`).join(" | ")}${q.allow_text ? " (or free text)" : ""}`);
      }
      if (q.status === "open") lines.push(`    -> /answer ${q.short_id} <choice#|text>`);
    }
  }
  return lines.join("\n");
}

function resolveRunByPrefix(db: Database, botId: string, ref: string): string | null {
  const trimmed = ref.trim();
  if (!trimmed) return null;
  const exact = db.query<{ run_id: string }>("SELECT run_id FROM bot_runs WHERE run_id = ?").get(trimmed);
  if (exact) return exact.run_id;
  const matches = db.query<{ run_id: string }>(
    "SELECT run_id FROM bot_runs WHERE initiator_bot_id = ? AND run_id LIKE ? ORDER BY created_at DESC LIMIT 2",
  ).all(botId, `${trimmed}%`);
  return matches.length === 1 ? matches[0]!.run_id : null;
}

function resolveWorkRef(db: Database, ref: string): Readonly<{ readonly workId: string; readonly terminalId: string }> | null {
  const trimmed = ref.trim();
  let workId = trimmed;
  if (/^#\d+$/u.test(trimmed)) {
    const rowid = Number(trimmed.slice(1));
    const item = db.query<{ item_id: string }>("SELECT item_id FROM bot_items WHERE rowid = ?").get(rowid);
    const workByRow = db.query<{ work_id: string }>("SELECT work_id FROM bot_work WHERE rowid = ?").get(rowid);
    workId = item?.item_id ?? workByRow?.work_id ?? "";
  }
  if (!workId) return null;
  const row = db.query<{ work_id: string; terminal_id: string | null }>(
    "SELECT work_id, terminal_id FROM bot_work WHERE work_id = ? AND current = 1 AND closed_at IS NULL",
  ).get(workId);
  if (!row?.terminal_id) return null;
  return Object.freeze({ workId: row.work_id, terminalId: row.terminal_id });
}

function buildAnswerPayload(question: QuestionView, rawReply: string) {
  const reply = rawReply.trim();
  if (question.choices.length > 0 && /^\d+$/u.test(reply)) {
    const idx = Number.parseInt(reply, 10) - 1;
    if (idx >= 0 && idx < question.choices.length) {
      return { question_id: question.question_id, version: question.version, choice: question.choices[idx]! } as const;
    }
    if (question.allow_text === 0) {
      throw new Error(`Invalid choice number ${reply}; expected 1..${question.choices.length}`);
    }
  }
  if (question.choices.includes(reply)) {
    return { question_id: question.question_id, version: question.version, choice: reply } as const;
  }
  return { question_id: question.question_id, version: question.version, text: reply } as const;
}

export function createTuiRunCommands(deps: TuiRunCommandDeps): Readonly<Record<"/runs" | "/run" | "/answer" | "/keep" | "/cancel", (arg: string) => Promise<string>>> {
  const secrets = deps.secrets ?? [];
  const store = new SqliteRunStore(deps.db, { secrets });

  return Object.freeze({
    "/runs": async (arg: string) => {
      const mode = arg.trim() || "open";
      if (mode !== "open" && mode !== "all") throw new Error("Usage: /runs [open|all]");
      const runs = store.readRunSnapshots({ botId: deps.botId, openOnly: mode === "open", limit: 20 });
      return formatRunList(runs, mode, secrets);
    },

    "/run": async (arg: string) => {
      const ref = arg.trim();
      if (!ref) throw new Error("Usage: /run <run_id>");
      const runId = resolveRunByPrefix(deps.db, deps.botId, ref);
      const view = runId ? store.getRunView(runId) : null;
      if (!view) throw new Error(`Run not found: ${ref}`);
      return formatRunDetail(view, secrets);
    },

    "/answer": async (arg: string) => {
      const match = /^(\S+)\s+(.+)$/su.exec(arg.trim());
      if (!match?.[1] || !match[2]) throw new Error("Usage: /answer <Q#|question_id> <choice#|text>");
      const [, target, replyText] = match;
      const question = store.getQuestion(target);
      if (!question) throw new Error(`Question not found: ${target}`);
      if (question.status !== "open") {
        throw new Error(`Question ${question.short_id} is already ${question.status} (v${question.version}). Run /runs to refresh.`);
      }
      const payload = buildAnswerPayload(question, replyText);
      const daemon = await deps.getDaemon();
      if (daemon) {
        const res = await daemon.api<{ ok?: boolean; delivery?: string; error?: string; message?: string }>(
          "/v1/orca/runs/answer", 5_000, payload,
        );
        deps.onUsedDaemon?.();
        if (res?.ok !== true) {
          throw new Error(res?.message || res?.error || "Failed to submit answer");
        }
        return `Answered ${question.short_id} (${res.delivery === "written" ? "delivered to worker" : "queued for delivery"}).`;
      }
      // Offline mode: persist to DB only (delivered_at=NULL); daemon RunSupervisor delivers on restart.
      const res = store.answerQuestion(payload, "human");
      if (!res.ok) {
        if (res.reason === "conflict") throw new Error(`Version conflict for ${question.short_id}; run /runs to refresh.`);
        if (res.reason === "invalid_answer") throw new Error(`Invalid answer for ${question.short_id}; check allowed choices.`);
        throw new Error(`Question not found: ${target}`);
      }
      return `Saved answer for ${question.short_id} offline (delivered_at=NULL). Daemon will deliver it automatically on restart.`;
    },

    "/keep": async (arg: string) => {
      const ref = arg.trim();
      if (!ref) throw new Error("Usage: /keep <work_id|#N>");
      const resolved = resolveWorkRef(deps.db, ref);
      if (!resolved) throw new Error(`Active worker not found or already closed: ${ref}`);
      const daemon = await deps.getDaemon();
      if (daemon) {
        const res = await daemon.api<{ ok?: boolean; updated?: number; dispatch_status?: string | null; error?: string; reason?: string }>(
          "/v1/worker/keep", 5_000, { work_id: resolved.workId, terminal_id: resolved.terminalId },
        );
        deps.onUsedDaemon?.();
        if (res?.ok !== true || (res.updated ?? 0) < 1) {
          throw new Error(`Keep rejected (${res?.reason ?? res?.error ?? "not_updated"})`);
        }
        return `Kept ${resolved.workId} (${resolved.terminalId})${res.dispatch_status ? ` · dispatch=${res.dispatch_status}` : ""}.`;
      }
      const res = store.keepWorker({ workId: resolved.workId, terminalId: resolved.terminalId });
      if (!res.ok) throw new Error(`Keep failed (${res.detail})`);
      return `Kept ${res.workId} (${res.terminalId})${res.dispatch ? ` · dispatch=${res.dispatch.status}` : ""}.`;
    },

    "/cancel": async (arg: string) => {
      const ref = arg.trim();
      if (!ref) throw new Error("Usage: /cancel <run_id|dispatch_id>");
      const dispatch = store.getDispatch(ref);
      const runId = dispatch ? null : resolveRunByPrefix(deps.db, deps.botId, ref);
      if (!dispatch && !runId) throw new Error(`Run or dispatch not found: ${ref}`);
      const payload = dispatch ? { dispatch_id: dispatch.dispatch_id } : { run_id: runId! };

      const daemon = await deps.getDaemon();
      if (daemon) {
        const res = await daemon.api<{ ok?: boolean; status?: string; kept?: boolean; taken_over_dispatches?: readonly string[]; error?: string }>(
          "/v1/orca/runs/cancel", 5_000, payload,
        );
        deps.onUsedDaemon?.();
        if (res?.ok !== true) throw new Error(`Cancel failed: ${res?.error ?? "unknown_error"}`);
        if (res.status === "taken_over" || res.kept) {
          return `Kept worker preserved as taken_over (not killed): ${ref}`;
        }
        const keptNote = res.taken_over_dispatches?.length
          ? ` (preserved kept dispatches: ${res.taken_over_dispatches.join(", ")})`
          : "";
        return `Canceled ${dispatch ? dispatch.dispatch_id : runId}${keptNote}.`;
      }

      if (dispatch) {
        const res = store.cancelDispatch(dispatch.dispatch_id);
        if (!res.ok) throw new Error(`Cancel failed (${res.reason})`);
        return res.value.status === "taken_over"
          ? `Kept worker preserved as taken_over (not killed): ${dispatch.dispatch_id}`
          : `Canceled dispatch ${dispatch.dispatch_id}.`;
      }
      const res = store.cancelRun({ run_id: runId! });
      if (!res.ok) throw new Error(`Cancel failed (${res.reason})`);
      return `Canceled run ${runId}.`;
    },
  });
}
