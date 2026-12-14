import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import type { ChatEventRecord, ChatTurnRecord } from "../chat/contracts.ts";
import type { BotContext } from "../core/bot-context.ts";
import { BotIdSchema, type BotId } from "../core/bot-registry.ts";
import { migrateDatabase } from "../core/migrate.ts";
import { redactText } from "../core/redact.ts";
import { WorkerEventWireSchema, type WorkerEventWire } from "./attempt-protocol.ts";
import {
  RunAnswerRequestSchema, RunCancelRequestSchema, RunStatusQuerySchema,
  TerminalCloseMapping, TerminalDispatchStatusSchema,
  type CreateRunInput, type DispatchRecord, type QuestionRecord, type RunAnswerRequest,
  type RunCancelRequest, type RunMutation, type RunRecord, type RunSnapshot, type RunStatus,
  type RunStatusQuery, type RunStore, type TerminalDispatchStatus,
} from "./run-contracts.ts";

export const DEFAULT_DISPATCH_DEADLINE_MS = 30 * 60 * 1000;
export const DEFAULT_QUESTION_TTL_MS = 30 * 60 * 1000;
export const MAX_SUMMARY_ATTEMPTS = 3;

const TERMINAL_DISPATCH_STATUSES = new Set<string>(TerminalDispatchStatusSchema.options);
const TERMINAL_RUN_STATUSES = new Set<RunStatus>(["completed", "partial", "failed", "canceled"]);
const SHORT_QUESTION_REF = /^[Qq](\d+)$/u;

export interface QuestionView extends QuestionRecord {
  readonly short_id: string;
  readonly choices: readonly string[];
}

export interface RunSnapshotView {
  readonly run: RunRecord;
  readonly dispatches: readonly DispatchRecord[];
  readonly questions: readonly QuestionView[];
  readonly progress: Readonly<{
    readonly total: number; readonly settled: number; readonly running: number; readonly waiting: number; readonly queued: number;
  }>;
}

export type StrictKeepOutcome =
  | Readonly<{ readonly ok: true; readonly workId: string; readonly terminalId: string; readonly humanKept: 1; readonly dispatch: DispatchRecord | null }>
  | Readonly<{ readonly ok: false; readonly reason: "not_found" | "conflict"; readonly detail: string }>;

export interface SqliteRunStoreOptions {
  readonly clock?: () => number;
  readonly secrets?: readonly string[];
  readonly defaultDeadlineMs?: number;
  readonly questionTtlMs?: number | null;
  readonly onChatEvent?: (chatId: string, event: ChatEventRecord) => void;
}

type QuestionRowWithId = QuestionRecord & { readonly rowid: number };

function parseChoices(choicesJson: string | null): readonly string[] {
  if (!choicesJson) return Object.freeze([]);
  try {
    const parsed: unknown = JSON.parse(choicesJson);
    return Array.isArray(parsed)
      ? Object.freeze(parsed.filter((item): item is string => typeof item === "string"))
      : Object.freeze([]);
  } catch { return Object.freeze([]); }
}

function toQuestionView(row: QuestionRowWithId): QuestionView {
  const { rowid, ...rest } = row;
  return Object.freeze({ ...rest, short_id: `Q${rowid}`, choices: parseChoices(row.choices_json) });
}

function isTerminalDispatch(status: string): status is TerminalDispatchStatus {
  return TERMINAL_DISPATCH_STATUSES.has(status);
}

export function deriveSummaryRunStatus(dispatches: readonly Pick<DispatchRecord, "status">[]): "completed" | "partial" | "failed" {
  if (dispatches.length > 0 && dispatches.every((d) => d.status === "done")) return "completed";
  if (dispatches.some((d) => d.status === "done" || d.status === "taken_over")) return "partial";
  return "failed";
}

export function homeChatIdForBot(botId: BotId): string {
  return botId === "main" ? "default" : `${botId}:home`;
}

export function ensureRunSummaryTurnInTx(
  db: Database, runId: string, now: number, maxAttempts = MAX_SUMMARY_ATTEMPTS,
): ChatTurnRecord | null {
  const run = db.query<RunRecord>("SELECT * FROM bot_runs WHERE run_id = ?").get(runId);
  if (!run || TERMINAL_RUN_STATUSES.has(run.status)) return null;

  const unsettled = db.query<{ cnt: number }>(
    "SELECT COUNT(*) AS cnt FROM bot_run_dispatches WHERE run_id = ? AND status NOT IN ('done','failed','canceled','timed_out','taken_over')",
  ).get(runId)?.cnt ?? 0;
  if (unsettled > 0) return null;

  if (run.summary_turn_id !== null) {
    const existing = db.query<ChatTurnRecord>("SELECT * FROM chat_turns WHERE turn_id = ?").get(run.summary_turn_id);
    if (existing) {
      if (existing.status === "queued" || existing.status === "running" || existing.status === "succeeded") {
        if (run.status !== "synthesizing" && existing.status !== "succeeded") {
          db.run("UPDATE bot_runs SET status = 'synthesizing', updated_at = ? WHERE run_id = ?", now, runId);
        }
        return Object.freeze(existing);
      }
      if (existing.status === "interrupted" || existing.status === "failed") {
        if (run.summary_attempts >= maxAttempts) {
          db.run("UPDATE bot_runs SET status = 'failed', completed_at = ?, updated_at = ? WHERE run_id = ?", now, now, runId);
          return null;
        }
        db.run(
          "UPDATE chat_turns SET status = 'queued', reply_md = NULL, started_at = NULL, completed_at = NULL "
            + "WHERE turn_id = ? AND turn_kind = 'run_summary' AND status IN ('interrupted', 'failed')",
          existing.turn_id,
        );
        db.run("UPDATE bot_runs SET status = 'synthesizing', summary_attempts = summary_attempts + 1, updated_at = ? WHERE run_id = ?", now, runId);
        const requeued = db.query<ChatTurnRecord>("SELECT * FROM chat_turns WHERE turn_id = ?").get(existing.turn_id);
        return requeued ? Object.freeze(requeued) : null;
      }
    }
  }

  if (run.summary_attempts >= maxAttempts) {
    db.run("UPDATE bot_runs SET status = 'failed', completed_at = ?, updated_at = ? WHERE run_id = ?", now, now, runId);
    return null;
  }

  const originChat = db.query<{ chat_id: string; archived_at: number | null }>(
    "SELECT chat_id, archived_at FROM chats WHERE chat_id = ?",
  ).get(run.origin_chat_id);
  let targetChatId = run.origin_chat_id;
  if (!originChat || originChat.archived_at !== null) {
    targetChatId = homeChatIdForBot(run.initiator_bot_id);
    db.run(
      "INSERT OR IGNORE INTO chats(chat_id, bot_id, channel, frozen_memory_epoch, created_at, updated_at) VALUES (?, ?, 'herdr_local', 1, ?, ?)",
      targetChatId, run.initiator_bot_id, now, now,
    );
    db.run("UPDATE chats SET archived_at = NULL, updated_at = ? WHERE chat_id = ? AND archived_at IS NOT NULL", now, targetChatId);
  }

  const clientMsgId = `run_summary:${run.run_id}`;
  const userText = `[run:${run.run_id} summary]`;
  const existingByKey = db.query<ChatTurnRecord>("SELECT * FROM chat_turns WHERE chat_id = ? AND client_msg_id = ?")
    .get(targetChatId, clientMsgId);

  let turnId: string;
  if (existingByKey) {
    turnId = existingByKey.turn_id;
  } else {
    turnId = `turn_${randomUUID()}`;
    const fingerprint = createHash("sha256").update(userText, "utf16le").digest("hex");
    db.run(
      "INSERT INTO chat_turns(turn_id, chat_id, client_msg_id, user_text, turn_kind, status) VALUES (?, ?, ?, ?, 'run_summary', 'queued')",
      turnId, targetChatId, clientMsgId, userText,
    );
    db.run("INSERT OR IGNORE INTO chat_turn_fingerprints(turn_id, fingerprint) VALUES (?, ?)", turnId, fingerprint);
  }

  db.run(
    "UPDATE bot_runs SET status = 'synthesizing', summary_turn_id = ?, summary_attempts = summary_attempts + 1, updated_at = ? WHERE run_id = ?",
    turnId, now, runId,
  );
  const created = db.query<ChatTurnRecord>("SELECT * FROM chat_turns WHERE turn_id = ?").get(turnId);
  return created ? Object.freeze(created) : null;
}

export class SqliteRunStore implements RunStore {
  private readonly clock: () => number;
  private readonly secrets: readonly string[];
  private readonly defaultDeadlineMs: number;
  private readonly questionTtlMs: number | null;
  private readonly onChatEvent?: (chatId: string, event: ChatEventRecord) => void;

  constructor(private readonly db: Database, options: SqliteRunStoreOptions = {}) {
    this.clock = options.clock ?? Date.now;
    this.secrets = options.secrets ?? [];
    this.defaultDeadlineMs = options.defaultDeadlineMs ?? DEFAULT_DISPATCH_DEADLINE_MS;
    this.questionTtlMs = options.questionTtlMs === undefined ? DEFAULT_QUESTION_TTL_MS : options.questionTtlMs;
    this.onChatEvent = options.onChatEvent;
    migrateDatabase(db);
  }

  private clean(text: string): string { return redactText(text, this.secrets); }

  private nextEventSeq(attemptId: string): number {
    return (this.db.query<{ max_seq: number }>("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM bot_run_events WHERE attempt_id = ?")
      .get(attemptId)?.max_seq ?? 0) + 1;
  }

  private insertRunEvent(
    attemptId: string, eventId: string, dispatchId: string, seq: number,
    kind: "done" | "question" | "escalation" | "answer" | "keep" | "audit_late",
    payload: Readonly<Record<string, unknown>>, now: number,
  ): void {
    this.db.run(
      "INSERT INTO bot_run_events(attempt_id, event_id, dispatch_id, seq, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      attemptId, eventId, dispatchId, seq, kind, JSON.stringify(payload), now,
    );
  }

  private dismissOpenQuestions(dispatchId: string): void {
    this.db.run("UPDATE bot_run_questions SET status = 'dismissed', version = version + 1 WHERE dispatch_id = ? AND status = 'open'", dispatchId);
  }

  private findQuestionRow(ref: string): QuestionRowWithId | null {
    const trimmed = ref.trim();
    const shortMatch = SHORT_QUESTION_REF.exec(trimmed);
    return shortMatch
      ? this.db.query<QuestionRowWithId>("SELECT rowid, * FROM bot_run_questions WHERE rowid = ?").get(Number(shortMatch[1]))
      : this.db.query<QuestionRowWithId>("SELECT rowid, * FROM bot_run_questions WHERE question_id = ?").get(trimmed);
  }

  private emitChatEventInTx(
    chatId: string, turnId: string | null, kind: ChatEventRecord["kind"],
    payload: Readonly<Record<string, unknown>>, now: number,
  ): ChatEventRecord {
    const res = this.db.run(
      "INSERT INTO chat_events(chat_id, turn_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?)",
      chatId, turnId, kind, JSON.stringify(payload), now,
    );
    return Object.freeze({
      seq: Number(res.lastInsertRowid), chat_id: chatId, turn_id: turnId,
      kind, payload: Object.freeze({ ...payload }), created_at: now,
    });
  }

  private publishEvents(events: readonly ChatEventRecord[]): void {
    if (!this.onChatEvent) return;
    for (const event of events) this.onChatEvent(event.chat_id, event);
  }

  createRun(input: CreateRunInput): RunSnapshot {
    const botId = BotIdSchema.parse(input.origin.botId);
    if (input.delegationDepth !== 0 && input.delegationDepth !== 1) throw new Error("delegationDepth must be 0 or 1");
    if (input.dispatches.length < 1 || input.dispatches.length > 32) throw new Error("Run must contain between 1 and 32 dispatches");
    for (const target of input.dispatches) {
      if (target.target_kind !== "worker") {
        throw new Error("Bot-to-bot delegation is disabled in P0; only target_kind='worker' is supported");
      }
    }

    return this.db.transaction(() => {
      const chat = this.db.query<{ chat_id: string; bot_id: string; channel: string }>(
        "SELECT chat_id, bot_id, channel FROM chats WHERE chat_id = ?",
      ).get(input.origin.chatId);
      if (!chat) throw new Error(`Origin chat not found: ${input.origin.chatId}`);
      if (chat.bot_id !== botId) throw new Error(`Origin chat ${chat.chat_id} belongs to bot ${chat.bot_id}, not ${botId}`);
      const turn = this.db.query<{ turn_id: string; chat_id: string; turn_kind: string }>(
        "SELECT turn_id, chat_id, turn_kind FROM chat_turns WHERE turn_id = ?",
      ).get(input.origin.turnId);
      if (!turn || turn.chat_id !== chat.chat_id) throw new Error(`Origin turn not found in chat ${chat.chat_id}: ${input.origin.turnId}`);
      if (turn.turn_kind === "run_summary") throw new Error("Cannot create a Run during a run_summary turn");

      const now = this.clock();
      const runId = `run_${randomUUID()}`;
      const deadlineAt = this.defaultDeadlineMs > 0 ? now + this.defaultDeadlineMs : null;
      this.db.run(
        `INSERT INTO bot_runs(run_id, initiator_bot_id, origin_chat_id, origin_turn_id, origin_channel,
          objective, delegation_depth, status, summary_turn_id, summary_attempts, created_at, updated_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'running', NULL, 0, ?, ?, NULL)`,
        runId, botId, chat.chat_id, turn.turn_id, chat.channel, this.clean(input.objective), input.delegationDepth, now, now,
      );

      for (const [idx, target] of input.dispatches.entries()) {
        if (target.target_kind !== "worker") continue;
        this.db.run(
          `INSERT INTO bot_run_dispatches(dispatch_id, run_id, seq, target_kind, target_bot_id, target_agent, repo_path,
            title, task_spec, status, attempt_no, current_attempt_id, work_id, child_chat_id, child_turn_id,
            result_json, deadline_at, settled_at, created_at, updated_at)
           VALUES (?, ?, ?, 'worker', NULL, ?, ?, ?, ?, 'queued', 1, ?, NULL, NULL, NULL, NULL, ?, NULL, ?, ?)`,
          `disp_${randomUUID()}`, runId, idx + 1, target.target_agent, target.repo_path,
          this.clean(target.title), this.clean(target.task_spec), randomUUID(), deadlineAt, now, now,
        );
      }
      return this.getRun(runId)!;
    }).immediate();
  }

  getRun(runId: string): RunSnapshot | null {
    const run = this.db.query<RunRecord>("SELECT * FROM bot_runs WHERE run_id = ?").get(runId);
    if (!run) return null;
    const dispatches = this.db.query<DispatchRecord>("SELECT * FROM bot_run_dispatches WHERE run_id = ? ORDER BY seq ASC")
      .all(runId).map((row) => Object.freeze(row));
    const questions = this.db.query<QuestionRecord>(
      "SELECT q.* FROM bot_run_questions q JOIN bot_run_dispatches d USING(dispatch_id) WHERE d.run_id = ? ORDER BY q.created_at ASC, q.rowid ASC",
    ).all(runId).map((row) => Object.freeze(row));
    return Object.freeze({ run: Object.freeze(run), dispatches: Object.freeze(dispatches), questions: Object.freeze(questions) });
  }

  getRunView(runId: string): RunSnapshotView | null {
    const run = this.db.query<RunRecord>("SELECT * FROM bot_runs WHERE run_id = ?").get(runId);
    return run ? this.buildRunView(run) : null;
  }

  private buildRunView(run: RunRecord): RunSnapshotView {
    const dispatches = this.db.query<DispatchRecord>("SELECT * FROM bot_run_dispatches WHERE run_id = ? ORDER BY seq ASC")
      .all(run.run_id).map((row) => Object.freeze(row));
    const questions = this.db.query<QuestionRowWithId>(
      "SELECT q.rowid, q.* FROM bot_run_questions q JOIN bot_run_dispatches d USING(dispatch_id) WHERE d.run_id = ? ORDER BY q.created_at ASC, q.rowid ASC",
    ).all(run.run_id).map(toQuestionView);
    let settled = 0; let running = 0; let waiting = 0; let queued = 0;
    for (const d of dispatches) {
      if (isTerminalDispatch(d.status)) settled += 1;
      else if (d.status === "waiting_for_input") waiting += 1;
      else if (d.status === "queued") queued += 1;
      else running += 1;
    }
    return Object.freeze({
      run: Object.freeze(run), dispatches: Object.freeze(dispatches), questions: Object.freeze(questions),
      progress: Object.freeze({ total: dispatches.length, settled, running, waiting, queued }),
    });
  }

  listRuns(query: RunStatusQuery, origin?: Pick<BotContext, "botId" | "chatId">): readonly RunRecord[] {
    const parsed = RunStatusQuerySchema.parse(query);
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (parsed.run_id) { clauses.push("run_id = ?"); params.push(parsed.run_id); }
    if (parsed.status) { clauses.push("status = ?"); params.push(parsed.status); }
    if (origin?.botId) { clauses.push("initiator_bot_id = ?"); params.push(origin.botId); }
    if (origin?.chatId) { clauses.push("origin_chat_id = ?"); params.push(origin.chatId); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return Object.freeze(
      this.db.query<RunRecord>(`SELECT * FROM bot_runs ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
        .all(...params, parsed.limit).map((row) => Object.freeze(row)),
    );
  }

  readRunSnapshots(options: Readonly<{
    readonly botId?: string; readonly status?: RunStatus; readonly openOnly?: boolean; readonly limit?: number;
  }> = {}): readonly RunSnapshotView[] {
    const limit = Math.max(1, Math.min(100, options.limit ?? 20));
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (options.botId) { clauses.push("initiator_bot_id = ?"); params.push(options.botId); }
    if (options.status) { clauses.push("status = ?"); params.push(options.status); }
    else if (options.openOnly) { clauses.push("status IN ('running', 'synthesizing')"); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return Object.freeze(
      this.db.query<RunRecord>(`SELECT * FROM bot_runs ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
        .all(...params, limit).map((run) => this.buildRunView(run)),
    );
  }

  getDispatch(dispatchId: string): DispatchRecord | null {
    const row = this.db.query<DispatchRecord>("SELECT * FROM bot_run_dispatches WHERE dispatch_id = ?").get(dispatchId);
    return row ? Object.freeze(row) : null;
  }

  getDispatchByWorkId(workId: string): DispatchRecord | null {
    const row = this.db.query<DispatchRecord>("SELECT * FROM bot_run_dispatches WHERE work_id = ?").get(workId);
    return row ? Object.freeze(row) : null;
  }

  listQueuedDispatches(limit = 10): readonly DispatchRecord[] {
    return Object.freeze(this.db.query<DispatchRecord>(
      "SELECT d.* FROM bot_run_dispatches d JOIN bot_runs r USING(run_id) WHERE d.status = 'queued' AND r.status = 'running' ORDER BY d.created_at ASC, d.seq ASC LIMIT ?",
    ).all(limit).map((row) => Object.freeze(row)));
  }

  listStartingDispatches(): readonly DispatchRecord[] {
    return Object.freeze(this.db.query<DispatchRecord>(
      "SELECT * FROM bot_run_dispatches WHERE status = 'starting' ORDER BY created_at ASC, seq ASC",
    ).all().map((row) => Object.freeze(row)));
  }

  listActiveDispatches(): readonly DispatchRecord[] {
    return Object.freeze(this.db.query<DispatchRecord>(
      "SELECT * FROM bot_run_dispatches WHERE status IN ('running', 'waiting_for_input') ORDER BY created_at ASC, seq ASC",
    ).all().map((row) => Object.freeze(row)));
  }

  listPendingSummaryRuns(maxAttempts = MAX_SUMMARY_ATTEMPTS): readonly RunRecord[] {
    return Object.freeze(this.db.query<RunRecord>(
      `SELECT r.* FROM bot_runs r LEFT JOIN chat_turns t ON t.turn_id = r.summary_turn_id
        WHERE r.status IN ('running', 'synthesizing')
          AND NOT EXISTS (SELECT 1 FROM bot_run_dispatches d WHERE d.run_id = r.run_id AND d.status NOT IN ('done','failed','canceled','timed_out','taken_over'))
          AND (r.summary_turn_id IS NULL OR t.status = 'queued' OR (t.status IN ('interrupted', 'failed') AND r.summary_attempts < ?))
        ORDER BY r.updated_at ASC, r.rowid ASC`,
    ).all(maxAttempts).map((row) => Object.freeze(row)));
  }

  claimDispatch(dispatchId: string, attemptId: string): DispatchRecord | null {
    return this.db.transaction(() => {
      const updated = this.db.query<DispatchRecord>(
        `UPDATE bot_run_dispatches SET status = 'starting', current_attempt_id = ?, updated_at = ?
          WHERE dispatch_id = ? AND status = 'queued'
            AND EXISTS (SELECT 1 FROM bot_runs r WHERE r.run_id = bot_run_dispatches.run_id AND r.status = 'running')
          RETURNING *`,
      ).get(attemptId, this.clock(), dispatchId);
      return updated ? Object.freeze(updated) : null;
    }).immediate();
  }

  bindWorker(dispatchId: string, attemptId: string, workId: string): DispatchRecord | null {
    return this.db.transaction(() => {
      const now = this.clock();
      const work = this.db.query<{ work_id: string; human_kept: number }>("SELECT work_id, human_kept FROM bot_work WHERE work_id = ?").get(workId);
      if (!work) return null;
      if (work.human_kept === 1) {
        const takenOver = this.db.query<DispatchRecord>(
          `UPDATE bot_run_dispatches SET work_id = ?, status = 'taken_over', settled_at = COALESCE(settled_at, ?), updated_at = ?
            WHERE dispatch_id = ? AND current_attempt_id = ? AND status IN ('starting', 'running') AND (work_id IS NULL OR work_id = ?)
            RETURNING *`,
        ).get(workId, now, now, dispatchId, attemptId, workId);
        if (takenOver) ensureRunSummaryTurnInTx(this.db, takenOver.run_id, now);
        return takenOver ? Object.freeze(takenOver) : null;
      }
      const updated = this.db.query<DispatchRecord>(
        `UPDATE bot_run_dispatches SET work_id = ?, status = 'running', updated_at = ?
          WHERE dispatch_id = ? AND current_attempt_id = ? AND status IN ('starting', 'running') AND (work_id IS NULL OR work_id = ?)
          RETURNING *`,
      ).get(workId, now, dispatchId, attemptId, workId);
      return updated ? Object.freeze(updated) : null;
    }).immediate();
  }

  applyWorkerEvent(dispatchId: string, attemptId: string, rawEvent: WorkerEventWire): "applied" | "duplicate" | "audit_late" {
    const event = WorkerEventWireSchema.parse(rawEvent);
    const emitted: ChatEventRecord[] = [];
    const outcome = this.db.transaction((): "applied" | "duplicate" | "audit_late" => {
      const dispatch = this.db.query<DispatchRecord>("SELECT * FROM bot_run_dispatches WHERE dispatch_id = ?").get(dispatchId);
      if (!dispatch) return "audit_late";
      if (this.db.query("SELECT 1 FROM bot_run_events WHERE attempt_id = ? AND event_id = ?").get(attemptId, event.event_id)) {
        return "duplicate";
      }

      const now = this.clock();
      const redacted = {
        ...event, text: this.clean(event.text),
        ...(event.choices === undefined ? {} : { choices: event.choices.map((c) => this.clean(c)) }),
        ...(event.diff_summary === undefined ? {} : { diff_summary: this.clean(event.diff_summary) }),
      };

      const activeForEvent = dispatch.status === "running" || dispatch.status === "waiting_for_input";
      if (dispatch.current_attempt_id !== attemptId || !activeForEvent) {
        this.insertRunEvent(attemptId, event.event_id, dispatchId, event.seq, "audit_late",
          { ...redacted, original_kind: event.kind, dispatch_status: dispatch.status }, now);
        return "audit_late";
      }

      const run = this.db.query<RunRecord>("SELECT * FROM bot_runs WHERE run_id = ?").get(dispatch.run_id)!;
      if (event.kind === "done") {
        this.insertRunEvent(attemptId, event.event_id, dispatchId, event.seq, "done", redacted, now);
        const resultJson = JSON.stringify({
          status: "done", text: redacted.text, event_id: event.event_id,
          ...(redacted.diff_summary !== undefined ? { diff_summary: redacted.diff_summary } : {}),
        });
        this.db.run(
          "UPDATE bot_run_dispatches SET status = 'done', result_json = ?, settled_at = ?, updated_at = ? "
            + "WHERE dispatch_id = ? AND current_attempt_id = ? AND status IN ('running', 'waiting_for_input')",
          resultJson, now, now, dispatchId, attemptId,
        );
        this.dismissOpenQuestions(dispatchId);
        if (dispatch.work_id) {
          this.db.run("UPDATE bot_items SET status = 'done', mail_state = 'sent', version = version + 1, updated_at = ? WHERE item_id = ?", now, dispatch.work_id);
        }
        emitted.push(this.emitChatEventInTx(run.origin_chat_id, run.origin_turn_id, "run_update", {
          run_id: run.run_id, dispatch_id: dispatchId, title: dispatch.title, status: "done", summary: redacted.text.slice(0, 280),
        }, now));
        ensureRunSummaryTurnInTx(this.db, run.run_id, now);
        return "applied";
      }

      const hasOpen = this.db.query("SELECT 1 FROM bot_run_questions WHERE dispatch_id = ? AND status = 'open'").get(dispatchId);
      const hasEventId = this.db.query("SELECT 1 FROM bot_run_questions WHERE event_id = ?").get(event.event_id);
      if (hasOpen || hasEventId) {
        this.insertRunEvent(attemptId, event.event_id, dispatchId, event.seq, "audit_late", { ...redacted, rejected: "open_question_exists" }, now);
        return "duplicate";
      }

      this.insertRunEvent(attemptId, event.event_id, dispatchId, event.seq, event.kind, redacted, now);
      const choices = redacted.choices ?? [];
      const allowText = choices.length > 0 ? (event.allow_text === true ? 1 : 0) : 1;
      const expiresAt = this.questionTtlMs !== null && this.questionTtlMs > 0 ? now + this.questionTtlMs : null;
      const inserted = this.db.query<QuestionRowWithId>(
        `INSERT INTO bot_run_questions(question_id, dispatch_id, attempt_id, event_id, kind, prompt, choices_json, allow_text,
          status, answer_text, answered_by, version, delivered_at, delivery_attempts, expires_at, created_at, answered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, NULL, 1, NULL, 0, ?, ?, NULL) RETURNING rowid, *`,
      ).get(
        `q_${randomUUID()}`, dispatchId, attemptId, event.event_id, event.kind, redacted.text,
        choices.length > 0 ? JSON.stringify(choices) : null, allowText, expiresAt, now,
      )!;
      this.db.run("UPDATE bot_run_dispatches SET status = 'waiting_for_input', updated_at = ? WHERE dispatch_id = ?", now, dispatchId);
      const terminalId = dispatch.work_id
        ? this.db.query<{ terminal_id: string | null }>("SELECT terminal_id FROM bot_work WHERE work_id = ?").get(dispatch.work_id)?.terminal_id ?? null
        : null;
      if (dispatch.work_id) {
        this.db.run("UPDATE bot_items SET status = 'needs_you', mail_state = 'sent', version = version + 1, updated_at = ? WHERE item_id = ?", now, dispatch.work_id);
      }
      emitted.push(this.emitChatEventInTx(run.origin_chat_id, run.origin_turn_id, "worker_card", {
        run_id: run.run_id, dispatch_id: dispatchId, work_id: dispatch.work_id, terminal_id: terminalId,
        title: dispatch.title, status: "needs_you", needs_you: true, question_id: inserted.question_id,
        short_id: `Q${inserted.rowid}`, event_id: inserted.event_id, kind: inserted.kind,
        prompt: inserted.prompt, summary: inserted.prompt, choices, allow_text: allowText === 1, version: inserted.version,
      }, now));
      return "applied";
    }).immediate();

    this.publishEvents(emitted);
    return outcome;
  }

  settleDispatch(
    dispatchId: string, attemptId: string | null, status: TerminalDispatchStatus, resultJson?: string,
  ): DispatchRecord | null {
    const terminal = TerminalDispatchStatusSchema.parse(status);
    const cleanResult = resultJson === undefined ? null : this.clean(resultJson);
    return this.db.transaction(() => {
      const now = this.clock();
      const updated = this.db.query<DispatchRecord>(
        `UPDATE bot_run_dispatches SET status = ?, result_json = COALESCE(?, result_json), settled_at = ?, updated_at = ?
          WHERE dispatch_id = ? AND status IN ('queued','starting','running','waiting_for_input')
            AND (? IS NULL OR current_attempt_id = ?) RETURNING *`,
      ).get(terminal, cleanResult, now, now, dispatchId, attemptId, attemptId);
      if (!updated) return null;
      this.dismissOpenQuestions(dispatchId);
      if (updated.work_id) {
        this.db.run(
          "UPDATE bot_items SET status = ?, mail_state = 'sent', version = version + 1, updated_at = ? WHERE item_id = ? AND status IN ('working','waiting','needs_you')",
          terminal === "done" ? "done" : "canceled", now, updated.work_id,
        );
      }
      ensureRunSummaryTurnInTx(this.db, updated.run_id, now);
      return Object.freeze(updated);
    }).immediate();
  }

  settleDispatchByWorkId(workId: string, closeStatus: string, resultJson?: string): DispatchRecord | null {
    const mapped: TerminalDispatchStatus = (TerminalCloseMapping as Readonly<Record<string, TerminalDispatchStatus>>)[closeStatus] ?? "failed";
    const dispatch = this.getDispatchByWorkId(workId);
    return dispatch ? this.settleDispatch(dispatch.dispatch_id, dispatch.current_attempt_id, mapped, resultJson) : null;
  }

  takeOverDispatch(workId: string, terminalId: string): RunMutation<DispatchRecord> {
    if (!workId.trim() || !terminalId.trim()) return { ok: false, reason: "not_found" };
    return this.db.transaction((): RunMutation<DispatchRecord> => {
      const work = this.db.query<{ work_id: string; current: number; closed_at: number | null }>(
        "SELECT work_id, current, closed_at FROM bot_work WHERE work_id = ? AND terminal_id = ?",
      ).get(workId, terminalId);
      if (!work) return { ok: false, reason: "not_found" };
      if (work.current !== 1 || work.closed_at !== null) return { ok: false, reason: "conflict" };

      const dispatch = this.db.query<DispatchRecord>("SELECT * FROM bot_run_dispatches WHERE work_id = ?").get(workId);
      if (!dispatch) return { ok: false, reason: "not_found" };

      const kept = this.db.run(
        "UPDATE bot_work SET human_kept = 1 WHERE work_id = ? AND terminal_id = ? AND current = 1 AND closed_at IS NULL",
        workId, terminalId,
      );
      if (kept.changes !== 1) return { ok: false, reason: "conflict" };

      const now = this.clock();
      if (dispatch.current_attempt_id) {
        this.insertRunEvent(
          dispatch.current_attempt_id, `keep_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
          dispatch.dispatch_id, this.nextEventSeq(dispatch.current_attempt_id), "keep",
          { work_id: workId, terminal_id: terminalId, prior_status: dispatch.status }, now,
        );
      }
      if (isTerminalDispatch(dispatch.status)) return { ok: true, value: Object.freeze(dispatch) };

      const updated = this.db.query<DispatchRecord>(
        `UPDATE bot_run_dispatches SET status = 'taken_over', settled_at = ?, updated_at = ?, result_json = COALESCE(result_json, ?)
          WHERE dispatch_id = ? AND status IN ('queued','starting','running','waiting_for_input') RETURNING *`,
      ).get(now, now, JSON.stringify({ status: "taken_over", work_id: workId, terminal_id: terminalId }), dispatch.dispatch_id)!;
      this.dismissOpenQuestions(dispatch.dispatch_id);
      ensureRunSummaryTurnInTx(this.db, updated.run_id, now);
      return { ok: true, value: Object.freeze(updated) };
    }).immediate();
  }

  keepWorker(input: Readonly<{ readonly terminalId: string; readonly workId?: string }>): StrictKeepOutcome {
    const terminalId = input.terminalId.trim();
    const workId = input.workId?.trim();
    if (!terminalId) return { ok: false, reason: "not_found", detail: "terminal_id_required" };
    return this.db.transaction((): StrictKeepOutcome => {
      let targetWorkId: string;
      if (workId) {
        const row = this.db.query<{ work_id: string; current: number; closed_at: number | null }>(
          "SELECT work_id, current, closed_at FROM bot_work WHERE work_id = ? AND terminal_id = ?",
        ).get(workId, terminalId);
        if (!row) return { ok: false, reason: "not_found", detail: "not_found" };
        if (row.current !== 1 || row.closed_at !== null) return { ok: false, reason: "conflict", detail: "closed" };
        targetWorkId = row.work_id;
      } else {
        const activeRows = this.db.query<{ work_id: string }>(
          "SELECT work_id FROM bot_work WHERE terminal_id = ? AND current = 1 AND closed_at IS NULL",
        ).all(terminalId);
        if (activeRows.length === 0) {
          const closedRow = this.db.query("SELECT 1 FROM bot_work WHERE terminal_id = ? LIMIT 1").get(terminalId);
          return closedRow ? { ok: false, reason: "conflict", detail: "closed" } : { ok: false, reason: "not_found", detail: "not_found" };
        }
        if (activeRows.length > 1) return { ok: false, reason: "conflict", detail: "ambiguous_terminal" };
        targetWorkId = activeRows[0]!.work_id;
      }

      if (this.db.query("SELECT 1 FROM bot_run_dispatches WHERE work_id = ?").get(targetWorkId)) {
        const mutation = this.takeOverDispatch(targetWorkId, terminalId);
        if (!mutation.ok) return { ok: false, reason: mutation.reason === "not_found" ? "not_found" : "conflict", detail: mutation.reason };
        return { ok: true, workId: targetWorkId, terminalId, humanKept: 1, dispatch: mutation.value };
      }

      const res = this.db.run(
        "UPDATE bot_work SET human_kept = 1 WHERE work_id = ? AND terminal_id = ? AND current = 1 AND closed_at IS NULL",
        targetWorkId, terminalId,
      );
      if (res.changes !== 1) return { ok: false, reason: "conflict", detail: "closed" };
      return { ok: true, workId: targetWorkId, terminalId, humanKept: 1, dispatch: null };
    }).immediate();
  }

  getQuestion(ref: string): QuestionView | null {
    const row = this.findQuestionRow(ref);
    return row ? toQuestionView(row) : null;
  }

  answerQuestion(input: RunAnswerRequest, answeredBy: string): RunMutation<QuestionRecord> {
    const parsed = RunAnswerRequestSchema.parse(input);
    return this.db.transaction((): RunMutation<QuestionRecord> => {
      const row = this.findQuestionRow(parsed.question_id);
      if (!row) return { ok: false, reason: "not_found" };
      if (row.status !== "open" || row.version !== parsed.version) return { ok: false, reason: "conflict" };

      const dispatch = this.db.query<DispatchRecord>("SELECT * FROM bot_run_dispatches WHERE dispatch_id = ?").get(row.dispatch_id);
      if (!dispatch || dispatch.status !== "waiting_for_input") return { ok: false, reason: "conflict" };

      const choices = parseChoices(row.choices_json);
      let cleanChoice: string | undefined;
      let cleanText: string | undefined;
      if ("choice" in parsed) {
        if (choices.length === 0 || !choices.includes(parsed.choice)) return { ok: false, reason: "invalid_answer" };
        cleanChoice = this.clean(parsed.choice);
      } else {
        if (row.allow_text === 0) return { ok: false, reason: "invalid_answer" };
        cleanText = this.clean(parsed.text);
      }

      const now = this.clock();
      const answerText = cleanChoice ?? cleanText!;
      const cleanBy = this.clean(answeredBy).slice(0, 128);
      const updated = this.db.query<QuestionRecord>(
        `UPDATE bot_run_questions SET status = 'answered', answer_text = ?, answered_by = ?, version = version + 1,
          delivered_at = NULL, answered_at = ? WHERE question_id = ? AND status = 'open' AND version = ? RETURNING *`,
      ).get(answerText, cleanBy, now, row.question_id, parsed.version);
      if (!updated) return { ok: false, reason: "conflict" };

      this.insertRunEvent(row.attempt_id, `ans_${row.event_id}_v${updated.version}`, row.dispatch_id, this.nextEventSeq(row.attempt_id), "answer", {
        question_id: updated.question_id, target_event_id: row.event_id, answered_by: cleanBy, version: updated.version,
        ...(cleanChoice !== undefined ? { choice: cleanChoice } : {}),
        ...(cleanText !== undefined ? { text: cleanText } : {}),
      }, now);
      this.db.run("UPDATE bot_run_dispatches SET status = 'running', updated_at = ? WHERE dispatch_id = ? AND status = 'waiting_for_input'", now, row.dispatch_id);
      if (dispatch.work_id) {
        this.db.run("UPDATE bot_items SET status = 'working', version = version + 1, updated_at = ? WHERE item_id = ? AND status = 'needs_you'", now, dispatch.work_id);
      }
      return { ok: true, value: Object.freeze(updated) };
    }).immediate();
  }

  listUndeliveredAnswers(): readonly QuestionRecord[] {
    return Object.freeze(this.db.query<QuestionRecord>(
      "SELECT * FROM bot_run_questions WHERE status = 'answered' AND delivered_at IS NULL ORDER BY answered_at ASC, rowid ASC",
    ).all().map((row) => Object.freeze(row)));
  }

  recordAnswerDelivery(questionId: string, version: number, deliveredAt: number | null): boolean {
    return this.db.run(
      "UPDATE bot_run_questions SET delivery_attempts = delivery_attempts + 1, delivered_at = COALESCE(?, delivered_at) WHERE question_id = ? AND version = ? AND status = 'answered'",
      deliveredAt, questionId, version,
    ).changes === 1;
  }

  expireQuestions(now = this.clock()): readonly QuestionRecord[] {
    return this.db.transaction(() => {
      const expired = this.db.query<QuestionRecord>(
        "UPDATE bot_run_questions SET status = 'expired', version = version + 1 WHERE status = 'open' AND expires_at IS NOT NULL AND expires_at <= ? RETURNING *",
      ).all(now);
      for (const question of expired) {
        const settled = this.db.query<DispatchRecord>(
          "UPDATE bot_run_dispatches SET status = 'timed_out', settled_at = ?, updated_at = ?, result_json = COALESCE(result_json, ?) "
            + "WHERE dispatch_id = ? AND status = 'waiting_for_input' RETURNING *",
        ).get(now, now, JSON.stringify({ status: "timed_out", reason: "question_expired", question_id: question.question_id }), question.dispatch_id);
        if (settled) ensureRunSummaryTurnInTx(this.db, settled.run_id, now);
      }
      return Object.freeze(expired.map((row) => Object.freeze(row)));
    }).immediate();
  }

  cancelDispatch(dispatchId: string): RunMutation<DispatchRecord> {
    return this.db.transaction((): RunMutation<DispatchRecord> => {
      const dispatch = this.db.query<DispatchRecord>("SELECT * FROM bot_run_dispatches WHERE dispatch_id = ?").get(dispatchId);
      if (!dispatch) return { ok: false, reason: "not_found" };
      if (isTerminalDispatch(dispatch.status)) return { ok: false, reason: "conflict" };

      const kept = dispatch.work_id
        ? this.db.query<{ human_kept: number }>("SELECT human_kept FROM bot_work WHERE work_id = ?").get(dispatch.work_id)?.human_kept === 1
        : false;
      const nextStatus: TerminalDispatchStatus = kept ? "taken_over" : "canceled";
      const now = this.clock();
      const updated = this.db.query<DispatchRecord>(
        "UPDATE bot_run_dispatches SET status = ?, settled_at = ?, updated_at = ?, result_json = COALESCE(result_json, ?) "
          + "WHERE dispatch_id = ? AND status IN ('queued','starting','running','waiting_for_input') RETURNING *",
      ).get(nextStatus, now, now, JSON.stringify({ status: nextStatus, reason: kept ? "human_kept" : "canceled" }), dispatchId);
      if (!updated) return { ok: false, reason: "conflict" };

      this.dismissOpenQuestions(dispatchId);
      ensureRunSummaryTurnInTx(this.db, updated.run_id, now);
      return { ok: true, value: Object.freeze(updated) };
    }).immediate();
  }

  cancelRun(input: RunCancelRequest): RunMutation<RunRecord> {
    const { run_id } = RunCancelRequestSchema.parse(input);
    return this.db.transaction((): RunMutation<RunRecord> => {
      const run = this.db.query<RunRecord>("SELECT * FROM bot_runs WHERE run_id = ?").get(run_id);
      if (!run) return { ok: false, reason: "not_found" };
      if (TERMINAL_RUN_STATUSES.has(run.status)) return { ok: false, reason: "conflict" };

      const now = this.clock();
      const dispatches = this.db.query<DispatchRecord>(
        "SELECT * FROM bot_run_dispatches WHERE run_id = ? AND status IN ('queued','starting','running','waiting_for_input')",
      ).all(run_id);
      for (const dispatch of dispatches) {
        const kept = dispatch.work_id
          ? this.db.query<{ human_kept: number }>("SELECT human_kept FROM bot_work WHERE work_id = ?").get(dispatch.work_id)?.human_kept === 1
          : false;
        const nextStatus: TerminalDispatchStatus = kept ? "taken_over" : "canceled";
        this.db.run(
          "UPDATE bot_run_dispatches SET status = ?, settled_at = ?, updated_at = ?, result_json = COALESCE(result_json, ?) WHERE dispatch_id = ?",
          nextStatus, now, now, JSON.stringify({ status: nextStatus, reason: kept ? "human_kept" : "run_canceled" }), dispatch.dispatch_id,
        );
        this.dismissOpenQuestions(dispatch.dispatch_id);
      }

      const updated = this.db.query<RunRecord>(
        "UPDATE bot_runs SET status = 'canceled', updated_at = ?, completed_at = ? WHERE run_id = ? RETURNING *",
      ).get(now, now, run_id)!;
      return { ok: true, value: Object.freeze(updated) };
    }).immediate();
  }

  ensureSummaryTurn(runId: string): ChatTurnRecord | null {
    return this.db.transaction(() => ensureRunSummaryTurnInTx(this.db, runId, this.clock())).immediate();
  }

  finishSummary(runId: string, turnId: string, status: "completed" | "partial" | "failed"): RunRecord | null {
    return this.db.transaction(() => {
      const now = this.clock();
      const updated = this.db.query<RunRecord>(
        "UPDATE bot_runs SET status = ?, completed_at = ?, updated_at = ? WHERE run_id = ? AND summary_turn_id = ? AND status = 'synthesizing' RETURNING *",
      ).get(status, now, now, runId, turnId);
      return updated ? Object.freeze(updated) : null;
    }).immediate();
  }
}
