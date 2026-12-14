import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { DaemonService } from "../daemon/bootstrap.ts";
import { redactText } from "../core/redact.ts";
import {
  consumeWorkerEventFile,
  formatPtyAnswerPrompt,
  scanWorkerEvents,
  writeWorkerAnswer,
  type WorkerAnswerWireInput,
} from "./attempt-protocol.ts";
import { readWorkerAttempt, type WorkerDispatcher } from "./dispatcher.ts";
import { consumeLegacyReplyFile, readLegacyReplyForRun } from "./reply.ts";
import type { DispatchRecord, QuestionRecord, RunRecord } from "./run-contracts.ts";
import { MAX_SUMMARY_ATTEMPTS, type SqliteRunStore } from "./run-store.ts";

export const DEFAULT_MAX_CONCURRENT_LAUNCHES = 3;
export const DEFAULT_IDLE_NO_REPLY_MS = 120_000;
export const DEFAULT_NUDGE_GRACE_MS = 120_000;

const NO_REPLY_NUDGE_PROMPT =
  "[Herdr supervisor] Your terminal is idle without a staged event. "
  + "Please report completion with `hc-bot reply --kind done --text-file -` "
  + "or ask for input with `hc-bot reply --kind question --text-file -`.";

export interface RunSupervisorOptions {
  readonly db: Database;
  readonly store: SqliteRunStore;
  readonly dispatcher: WorkerDispatcher;
  readonly wakeSummaryTurn: (botId: string, turnId: string) => void | Promise<void>;
  readonly secrets?: readonly string[];
  readonly maxConcurrentLaunches?: number;
  readonly idleNoReplyMs?: number;
  readonly nudgeGraceMs?: number;
  readonly idleReapTtlMs?: number;
  readonly clock?: () => number;
  readonly onError?: (error: unknown) => void;
}

function parseChoices(choicesJson: string | null): readonly string[] {
  if (!choicesJson) return [];
  try {
    const parsed: unknown = JSON.parse(choicesJson);
    return Array.isArray(parsed) ? parsed.filter((c): c is string => typeof c === "string") : [];
  } catch {
    return [];
  }
}

export class RunSupervisor implements DaemonService {
  readonly name = "Run supervisor";

  private readonly db: Database;
  private readonly store: SqliteRunStore;
  private readonly dispatcher: WorkerDispatcher;
  private readonly wakeSummaryTurn: RunSupervisorOptions["wakeSummaryTurn"];
  private readonly secrets: readonly string[];
  private readonly maxConcurrentLaunches: number;
  private readonly idleNoReplyMs: number;
  private readonly nudgeGraceMs: number;
  private readonly idleReapTtlMs: number;
  private readonly clock: () => number;
  private readonly onError: (error: unknown) => void;

  private stopping = false;
  private readonly inFlightLaunches = new Set<Promise<void>>();
  private readonly nudgedAt = new Map<string, number>();
  private readonly wokenSummaries = new Map<string, number>();

  constructor(options: RunSupervisorOptions) {
    this.db = options.db;
    this.store = options.store;
    this.dispatcher = options.dispatcher;
    this.wakeSummaryTurn = options.wakeSummaryTurn;
    this.secrets = options.secrets ?? [];
    this.maxConcurrentLaunches = Math.max(1, options.maxConcurrentLaunches ?? DEFAULT_MAX_CONCURRENT_LAUNCHES);
    this.idleNoReplyMs = Math.max(1, options.idleNoReplyMs ?? DEFAULT_IDLE_NO_REPLY_MS);
    this.nudgeGraceMs = Math.max(1, options.nudgeGraceMs ?? DEFAULT_NUDGE_GRACE_MS);
    this.idleReapTtlMs = Math.max(0, options.idleReapTtlMs ?? 0);
    this.clock = options.clock ?? Date.now;
    this.onError = options.onError ?? (() => undefined);
  }

  async start(): Promise<void> {
    this.stopping = false;
    await this.recover();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await Promise.allSettled(this.inFlightLaunches);
  }

  async recover(): Promise<void> {
    await this.recoverStartingDispatches();
    await this.deliverPendingAnswers();
    await this.wakePendingSummaries();
  }

  async tick(): Promise<void> {
    if (this.stopping) return;
    await this.launchQueuedDispatches();
    if (this.stopping) return;
    await this.scanActiveDispatchEvents();
    if (this.stopping) return;
    await this.deliverPendingAnswers();
    if (this.stopping) return;
    await this.handleExpirationsAndStalls();
    if (this.stopping) return;
    if (this.idleReapTtlMs > 0) {
      try {
        await this.dispatcher.reapIdleWorkers({ now: this.clock(), idleTtlMs: this.idleReapTtlMs });
      } catch (error) {
        this.onError(error);
      }
    }
    await this.wakePendingSummaries();
  }

  private async recoverStartingDispatches(): Promise<void> {
    for (const dispatch of this.store.listStartingDispatches()) {
      const attemptId = dispatch.current_attempt_id;
      if (!attemptId) {
        this.store.settleDispatch(
          dispatch.dispatch_id, null, "failed",
          JSON.stringify({ close_status: "dispatch_failed", reason: "missing_attempt_id_on_recovery" }),
        );
        continue;
      }
      try {
        const rebound = await this.dispatcher.rebindStartingAttempt(attemptId, dispatch.target_agent ?? "codex");
        if (rebound) {
          this.store.bindWorker(dispatch.dispatch_id, attemptId, rebound.workId);
        } else {
          this.store.settleDispatch(
            dispatch.dispatch_id, attemptId, "failed",
            JSON.stringify({ close_status: "dispatch_failed", reason: "terminal_missing_on_recovery" }),
          );
        }
      } catch (error) {
        this.onError(error);
      }
    }
  }

  private async launchQueuedDispatches(): Promise<void> {
    const slots = this.maxConcurrentLaunches - this.inFlightLaunches.size;
    if (slots <= 0) return;
    const queued = this.store.listQueuedDispatches(slots);
    if (queued.length === 0) return;

    const tasks: Promise<void>[] = [];
    for (const dispatch of queued) {
      if (this.stopping) break;
      const attemptId = dispatch.current_attempt_id ?? randomUUID();
      const claimed = this.store.claimDispatch(dispatch.dispatch_id, attemptId);
      if (!claimed) continue;
      const snapshot = this.store.getRun(claimed.run_id);
      if (!snapshot) continue;

      const task = this.launchSingleDispatch(claimed, snapshot.run, attemptId)
        .finally(() => { this.inFlightLaunches.delete(task); });
      this.inFlightLaunches.add(task);
      tasks.push(task);
    }
    await Promise.allSettled(tasks);
  }

  private async launchSingleDispatch(dispatch: DispatchRecord, run: RunRecord, attemptId: string): Promise<void> {
    if (!dispatch.repo_path) {
      this.store.settleDispatch(
        dispatch.dispatch_id, attemptId, "failed",
        JSON.stringify({ close_status: "dispatch_failed", reason: "missing_repo_path" }),
      );
      return;
    }
    try {
      const worker = await this.dispatcher.dispatch({
        chatId: run.origin_chat_id,
        source: "run",
        externalId: dispatch.dispatch_id,
        repoPath: dispatch.repo_path,
        agent: dispatch.target_agent ?? "codex",
        taskSpec: dispatch.task_spec,
        title: dispatch.title,
        attemptId,
        botId: run.initiator_bot_id,
        runTag: run.run_id,
      });
      this.store.bindWorker(dispatch.dispatch_id, attemptId, worker.workId);
    } catch (error) {
      this.onError(error);
      const message = redactText(error instanceof Error ? error.message : String(error), this.secrets).slice(0, 500);
      this.store.settleDispatch(
        dispatch.dispatch_id, attemptId, "failed",
        JSON.stringify({ close_status: "dispatch_failed", error: message }),
      );
    }
  }

  private async scanActiveDispatchEvents(): Promise<void> {
    for (const dispatch of this.store.listActiveDispatches()) {
      if (!dispatch.work_id || !dispatch.current_attempt_id) continue;
      const attempt = readWorkerAttempt(this.db, dispatch.work_id);
      if (!attempt?.attempt_identity) continue;

      try {
        const scanned = scanWorkerEvents(attempt.attempt_path, attempt.attempt_identity, { secrets: this.secrets });
        for (const item of scanned.events) {
          const outcome = this.store.applyWorkerEvent(dispatch.dispatch_id, dispatch.current_attempt_id, item.event);
          if (outcome === "duplicate" && (item.event.kind === "question" || item.event.kind === "escalation")) {
            this.writeRejectedAnswerSafe(
              attempt.attempt_path, attempt.attempt_identity, item.event.event_id,
              "Another question is already open for this dispatch",
            );
          }
          consumeWorkerEventFile(attempt.attempt_path, attempt.attempt_identity, item.fileName, item.fileIdentity);
          if (item.event.kind === "done" && outcome === "applied") {
            this.nudgedAt.delete(dispatch.dispatch_id);
          }
        }
        for (const rejected of scanned.rejected) {
          if (
            rejected.eventId
            && (rejected.code === "limit_exceeded" || rejected.code === "invalid_schema"
              || rejected.code === "too_large" || rejected.code === "invalid_json")
          ) {
            this.writeRejectedAnswerSafe(attempt.attempt_path, attempt.attempt_identity, rejected.eventId, rejected.reason);
          }
          this.onError(new Error(`Rejected worker event ${rejected.fileName}: ${rejected.code} (${rejected.reason})`));
        }

        // Backward-compatible legacy reply.json bridge for older worker prompts.
        if (attempt.reply_identity === null && lstatSync(join(attempt.attempt_path, "reply.json"), { throwIfNoEntry: false })) {
          const legacy = readLegacyReplyForRun(attempt.attempt_path, attempt.attempt_identity, this.secrets);
          if (legacy) {
            const outcome = this.store.applyWorkerEvent(dispatch.dispatch_id, dispatch.current_attempt_id, legacy.event);
            this.db.run("UPDATE bot_worker_attempts SET reply_identity = ? WHERE work_id = ?", legacy.fileIdentity, dispatch.work_id);
            consumeLegacyReplyFile(attempt.attempt_path, attempt.attempt_identity, legacy.fileIdentity);
            if (legacy.event.kind === "done" && outcome === "applied") {
              this.nudgedAt.delete(dispatch.dispatch_id);
            }
          }
        }
      } catch (error) {
        this.onError(error);
      }
    }
  }

  private writeRejectedAnswerSafe(attemptDir: string, attemptIdentity: string, eventId: string, reason: string): void {
    try {
      writeWorkerAnswer(attemptDir, attemptIdentity, {
        event_id: eventId,
        status: "rejected",
        reason: reason.slice(0, 500),
        answered_at: this.clock(),
      }, this.secrets);
    } catch (error) {
      this.onError(error);
    }
  }

  async deliverPendingAnswers(): Promise<number> {
    let deliveredCount = 0;
    const pending = this.store.listUndeliveredAnswers();
    for (const question of pending) {
      const delivered = await this.deliverSingleAnswer(question);
      if (delivered) deliveredCount += 1;
    }
    return deliveredCount;
  }

  private async deliverSingleAnswer(question: QuestionRecord): Promise<boolean> {
    const dispatch = this.store.getDispatch(question.dispatch_id);
    if (!dispatch?.work_id) {
      this.store.recordAnswerDelivery(question.question_id, question.version, null);
      return false;
    }
    const attempt = readWorkerAttempt(this.db, dispatch.work_id);
    if (!attempt?.attempt_identity) {
      this.store.recordAnswerDelivery(question.question_id, question.version, null);
      return false;
    }

    const now = this.clock();
    const choices = parseChoices(question.choices_json);
    const answerText = question.answer_text ?? "";
    const isChoice = choices.length > 0 && choices.includes(answerText);
    const answerWire: WorkerAnswerWireInput = {
      protocol_version: 1,
      event_id: question.event_id,
      status: "answered",
      ...(isChoice ? { choice: answerText } : { text: answerText }),
      ...(question.answered_by ? { answered_by: question.answered_by } : {}),
      answered_at: question.answered_at ?? now,
    };

    try {
      writeWorkerAnswer(attempt.attempt_path, attempt.attempt_identity, answerWire, this.secrets);
    } catch (error) {
      this.onError(error);
      this.store.recordAnswerDelivery(question.question_id, question.version, null);
      return false;
    }

    const ptyPrompt = formatPtyAnswerPrompt(question.event_id, answerWire, this.secrets);
    const sent = await this.dispatcher.send(dispatch.work_id, ptyPrompt);
    if (sent.status === "ok") {
      this.nudgedAt.delete(dispatch.dispatch_id);
      this.store.recordAnswerDelivery(question.question_id, question.version, now);
      return true;
    }
    if (sent.status === "human_kept" || sent.status === "closed" || sent.status === "stale_session") {
      // Answer file is already atomically persisted on disk; stop retrying PTY wake for inactive/kept worker.
      this.store.recordAnswerDelivery(question.question_id, question.version, now);
      return true;
    }
    this.store.recordAnswerDelivery(question.question_id, question.version, null);
    return false;
  }

  private async handleExpirationsAndStalls(): Promise<void> {
    const now = this.clock();
    const expired = this.store.expireQuestions(now);
    for (const question of expired) {
      const dispatch = this.store.getDispatch(question.dispatch_id);
      const attempt = dispatch?.work_id ? readWorkerAttempt(this.db, dispatch.work_id) : null;
      if (attempt?.attempt_identity) {
        try {
          writeWorkerAnswer(attempt.attempt_path, attempt.attempt_identity, {
            event_id: question.event_id,
            status: "dismissed",
            reason: "Question expired before answer",
            answered_at: now,
          }, this.secrets);
        } catch (error) {
          this.onError(error);
        }
      }
      if (dispatch?.work_id) {
        await this.dispatcher.control(dispatch.work_id, { kind: "kill" }).catch((err) => this.onError(err));
      }
      this.nudgedAt.delete(question.dispatch_id);
    }

    for (const dispatch of this.store.listActiveDispatches()) {
      // waiting_for_input dispatches are governed by question expires_at, exempt from execution deadline & no_reply.
      if (dispatch.status !== "running" || !dispatch.work_id) continue;

      if (dispatch.deadline_at !== null && dispatch.deadline_at <= now) {
        await this.settleByControlOrTimeout(dispatch, "timed_out", { reason: "deadline_exceeded" });
        continue;
      }

      const attempt = readWorkerAttempt(this.db, dispatch.work_id);
      if (!attempt) continue;
      const inspected = await this.dispatcher.inspectWorker(dispatch.work_id);
      if (inspected.status === "stale_session") {
        this.nudgedAt.delete(dispatch.dispatch_id);
        continue;
      }
      if (inspected.status !== "ok") continue;

      const termState = typeof inspected.terminal.status === "string"
        ? inspected.terminal.status
        : inspected.terminal.status?.state;
      if (termState !== "idle" && termState !== "done") {
        this.nudgedAt.delete(dispatch.dispatch_id);
        continue;
      }

      const priorNudge = this.nudgedAt.get(dispatch.dispatch_id);
      if (priorNudge !== undefined) {
        if (now - priorNudge >= this.nudgeGraceMs) {
          await this.settleByControlOrTimeout(dispatch, "failed", {
            close_status: "no_reply",
            reason: "Worker remained idle without staging an event after nudge",
          });
        }
        continue;
      }

      const lastActive = Math.max(attempt.last_activity_at, inspected.terminal.status_ms ?? inspected.terminal.created_ms ?? 0);
      if (now - lastActive >= this.idleNoReplyMs) {
        const sent = await this.dispatcher.send(dispatch.work_id, NO_REPLY_NUDGE_PROMPT);
        if (sent.status === "ok") this.nudgedAt.set(dispatch.dispatch_id, now);
      }
    }
  }

  private async settleByControlOrTimeout(
    dispatch: DispatchRecord,
    terminalStatus: "failed" | "timed_out",
    details: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    this.nudgedAt.delete(dispatch.dispatch_id);
    if (dispatch.work_id) {
      const work = readWorkerAttempt(this.db, dispatch.work_id);
      if (work?.human_kept === 1 && work.terminal_id) {
        this.store.takeOverDispatch(work.work_id, work.terminal_id);
        return;
      }
    }
    // Settle the dispatch with the true terminal reason first so dispatcher.control(kill)->close('stopped')
    // preserves 'failed'/'timed_out' monotonicity while still guarding human_kept before killing the PTY.
    const settled = this.store.settleDispatch(
      dispatch.dispatch_id, dispatch.current_attempt_id, terminalStatus, JSON.stringify(details),
    );
    if (!settled || !dispatch.work_id) return;
    await this.dispatcher.control(dispatch.work_id, { kind: "kill" }).catch((err) => {
      this.onError(err);
    });
  }

  async wakePendingSummaries(): Promise<readonly string[]> {
    const woken: string[] = [];
    for (const run of this.store.listPendingSummaryRuns(MAX_SUMMARY_ATTEMPTS)) {
      const turn = this.store.ensureSummaryTurn(run.run_id);
      if (!turn || turn.status !== "queued") continue;
      const latestRun = this.store.getRun(run.run_id)?.run;
      const attemptCount = latestRun?.summary_attempts ?? run.summary_attempts;
      if (this.wokenSummaries.get(turn.turn_id) === attemptCount) continue;
      this.wokenSummaries.set(turn.turn_id, attemptCount);
      try {
        await this.wakeSummaryTurn(run.initiator_bot_id, turn.turn_id);
        woken.push(turn.turn_id);
      } catch (error) {
        this.wokenSummaries.delete(turn.turn_id);
        this.onError(error);
      }
    }
    return Object.freeze(woken);
  }
}
