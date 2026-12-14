import { isAbsolute } from "node:path";
import { z } from "zod";
import type { ChatTurnRecord } from "../chat/contracts.ts";
import type { BotContext } from "../core/bot-context.ts";
import type { BotId } from "../core/bot-registry.ts";
import type { WorkerEventWire } from "./attempt-protocol.ts";
import { workerAgent } from "./instance-guard.ts";

export { WorkerEventWireSchema, WorkerAnswerWireSchema } from "./attempt-protocol.ts";
export type { WorkerEventWire, WorkerAnswerWire } from "./attempt-protocol.ts";

export const RunStatusSchema = z.enum(["running", "synthesizing", "completed", "partial", "failed", "canceled"]);
export const TerminalDispatchStatusSchema = z.enum(["done", "failed", "canceled", "timed_out", "taken_over"]);
export const DispatchStatusSchema = z.enum([
  "queued", "starting", "running", "waiting_for_input", ...TerminalDispatchStatusSchema.options,
]);
export const QuestionStatusSchema = z.enum(["open", "answered", "dismissed", "expired"]);
export type RunStatus = z.infer<typeof RunStatusSchema>;
export type DispatchStatus = z.infer<typeof DispatchStatusSchema>;
export type TerminalDispatchStatus = z.infer<typeof TerminalDispatchStatusSchema>;
export type QuestionStatus = z.infer<typeof QuestionStatusSchema>;

// Idle reaping settles the dispatch even when the user's worktree is retained.
export const TerminalCloseMapping = Object.freeze({
  dispatch_failed: "failed",
  stale_session: "failed",
  no_reply: "failed",
  closed: "failed",
  stopped: "canceled",
  reaped: "timed_out",
  worktree_retained: "timed_out",
  human_kept: "taken_over",
} as const satisfies Record<string, TerminalDispatchStatus>);

const id = z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/u);
const title = z.string().trim().min(1).max(256);
const taskSpec = z.string().trim().min(1).max(128_000).regex(/^[^\x00]*$/u);
const workerTarget = z.object({
  target_kind: z.literal("worker").default("worker"),
  target_agent: workerAgent.default("codex"),
  repo_path: z.string().max(4096).regex(/^[^\x00-\x1f\x7f]+$/u).refine(isAbsolute, "Expected an absolute repository path"),
  title,
  task_spec: taskSpec,
}).strict().readonly();

// Origin and delegation depth are supplied by the trusted caller of RunStore.
export const RunDispatchRequestSchema = z.object({
  objective: taskSpec,
  dispatches: z.array(workerTarget).min(1).max(32).readonly(),
}).strict().readonly();

const answerFields = {
  question_id: id,
  version: z.number().int().safe().positive(),
};
export const RunAnswerRequestSchema = z.union([
  z.object({ ...answerFields, choice: z.string().trim().min(1).max(256) }).strict(),
  z.object({ ...answerFields, text: z.string().trim().min(1).max(8_000) }).strict(),
]).readonly();

export const RunCancelRequestSchema = z.object({ run_id: id }).strict().readonly();
export const RunStatusQuerySchema = z.object({
  run_id: id.optional(),
  status: RunStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
}).strict().readonly();

export type RunDispatchRequest = z.infer<typeof RunDispatchRequestSchema>;
export type RunAnswerRequest = z.infer<typeof RunAnswerRequestSchema>;
export type RunCancelRequest = z.infer<typeof RunCancelRequestSchema>;
export type RunStatusQuery = z.infer<typeof RunStatusQuerySchema>;

export interface RunRecord {
  readonly run_id: string;
  readonly initiator_bot_id: BotId;
  readonly origin_chat_id: string;
  readonly origin_turn_id: string;
  readonly origin_channel: string;
  readonly objective: string;
  readonly delegation_depth: 0 | 1;
  readonly status: RunStatus;
  readonly summary_turn_id: string | null;
  readonly summary_attempts: number;
  readonly created_at: number;
  readonly updated_at: number;
  readonly completed_at: number | null;
}

export interface DispatchRecord {
  readonly dispatch_id: string;
  readonly run_id: string;
  readonly seq: number;
  readonly target_kind: "worker" | "bot";
  readonly target_bot_id: BotId | null;
  readonly target_agent: z.infer<typeof workerAgent> | null;
  readonly repo_path: string | null;
  readonly title: string;
  readonly task_spec: string;
  readonly status: DispatchStatus;
  readonly attempt_no: number;
  readonly current_attempt_id: string | null;
  readonly work_id: string | null;
  readonly child_chat_id: string | null;
  readonly child_turn_id: string | null;
  readonly result_json: string | null;
  readonly deadline_at: number | null;
  readonly settled_at: number | null;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface QuestionRecord {
  readonly question_id: string;
  readonly dispatch_id: string;
  readonly attempt_id: string;
  readonly event_id: string;
  readonly kind: "question" | "escalation";
  readonly prompt: string;
  readonly choices_json: string | null;
  readonly allow_text: 0 | 1;
  readonly status: QuestionStatus;
  readonly answer_text: string | null;
  readonly answered_by: string | null;
  readonly version: number;
  readonly delivered_at: number | null;
  readonly delivery_attempts: number;
  readonly expires_at: number | null;
  readonly created_at: number;
  readonly answered_at: number | null;
}

export interface RunSnapshot {
  readonly run: RunRecord;
  readonly dispatches: readonly DispatchRecord[];
  readonly questions: readonly QuestionRecord[];
}

type DispatchTarget = z.infer<typeof workerTarget> | Readonly<{
  target_kind: "bot"; target_bot_id: BotId; title: string; task_spec: string;
}>;

export interface CreateRunInput {
  readonly origin: BotContext & { readonly turnId: string };
  readonly objective: string;
  readonly delegationDepth: 0 | 1;
  readonly dispatches: readonly DispatchTarget[];
}

export type RunMutation<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: "not_found" | "conflict" | "invalid_answer" };

export interface RunStore {
  createRun(input: CreateRunInput): RunSnapshot;
  getRun(runId: string): RunSnapshot | null;
  listRuns(query: RunStatusQuery, origin?: Pick<BotContext, "botId" | "chatId">): readonly RunRecord[];

  // Claim persists the attempt ID before any PTY side effect. Bind also supports restart reattachment.
  claimDispatch(dispatchId: string, attemptId: string): DispatchRecord | null;
  bindWorker(dispatchId: string, attemptId: string, workId: string): DispatchRecord | null;
  applyWorkerEvent(dispatchId: string, attemptId: string, event: WorkerEventWire): "applied" | "duplicate" | "audit_late";
  settleDispatch(dispatchId: string, attemptId: string | null, status: TerminalDispatchStatus, resultJson?: string): DispatchRecord | null;
  takeOverDispatch(workId: string, terminalId: string): RunMutation<DispatchRecord>;

  answerQuestion(input: RunAnswerRequest, answeredBy: string): RunMutation<QuestionRecord>;
  listUndeliveredAnswers(): readonly QuestionRecord[];
  recordAnswerDelivery(questionId: string, version: number, deliveredAt: number | null): boolean;
  cancelRun(input: RunCancelRequest): RunMutation<RunRecord>;

  // Creates or reuses the one persisted summary turn once all dispatches are settled.
  ensureSummaryTurn(runId: string): ChatTurnRecord | null;
  finishSummary(runId: string, turnId: string, status: "completed" | "partial" | "failed"): RunRecord | null;
}
