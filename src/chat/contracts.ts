import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { TurnKindSchema, type TurnKind } from "../core/bot-context.ts";
import { BotIdSchema } from "../core/bot-registry.ts";
import { ModelNameSchema } from "../core/config.ts";
import { migrateDatabase } from "../core/migrate.ts";
import { ModelEffortSchema, type ModelEffort } from "../core/model-effort.ts";
import { redactJson, redactText, type JsonValue } from "../core/redact.ts";

export const ChannelIdSchema = z.string().min(1).max(64);
export type ChannelId = z.infer<typeof ChannelIdSchema>;
export const TurnStatusSchema = z.enum(["queued", "running", "needs_you", "succeeded", "failed", "interrupted"]);
export type TurnStatus = z.infer<typeof TurnStatusSchema>;
export const ChatEventKindSchema = z.enum([
  "user_msg", "turn_status", "thinking_delta", "tool_event", "delta", "worker_card", "proposal_card",
  "system_notice", "turn_done", "board_item_updated", "run_update", "run_summary",
]);
export type ChatEventKind = z.infer<typeof ChatEventKindSchema>;

export const ContextRefSchema = z.object({
  kind: z.enum(["space", "agent", "repo", "terminal"]),
  id: z.string().min(1).max(256),
  label: z.string().min(1).max(256).optional(),
  cwd: z.string().max(1024).optional(),
  branch: z.string().max(256).nullable().optional(),
});
export type ContextRef = z.infer<typeof ContextRefSchema>;

const requestedModelFields = {
  provider: z.string().min(1).max(64).optional(),
  model: ModelNameSchema.optional(),
  effort: ModelEffortSchema.optional(),
};

export const SendChatRequestSchema = z.object({
  chat_id: z.string().min(1).max(128).default("default"),
  client_msg_id: z.string().min(1).max(128),
  text: z.string().min(1).max(64_000),
  channel: ChannelIdSchema.default("herdr_local"),
  external_thread_id: z.string().min(1).max(256).optional(),
  scope_space_id: z.string().max(256).optional(),
  scope_repo: z.string().max(256).optional(),
  context_refs: z.array(ContextRefSchema).max(32).optional(),
  ...requestedModelFields,
});
export type SendChatRequest = z.infer<typeof SendChatRequestSchema>;
export type SendChatInput = z.input<typeof SendChatRequestSchema>;

export const ChatCancelRequestSchema = z.object({
  chat_id: z.string().min(1).max(128),
  turn_id: z.string().min(1).max(128).optional(),
});

export const EventsQuerySchema = z.object({
  chat_id: z.string().min(1).max(128).optional(),
  after_seq: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
});
export type EventsQuery = z.infer<typeof EventsQuerySchema>;

export const WorkerKeepRequestSchema = z.object({
  terminal_id: z.string().min(1).max(256),
  work_id: z.string().min(1).max(256).optional(),
  reason: z.string().max(500).optional(),
});
export type WorkerKeepRequest = z.infer<typeof WorkerKeepRequestSchema>;

export const CorrectionRequestSchema = z.object({
  chat_id: z.string().min(1).max(128).default("default"),
  turn_id: z.string().min(1).max(128).optional(),
  message_id: z.string().min(1).max(128).optional(),
  quoted_text: z.string().min(1).max(16_000),
  note: z.string().max(8_000).optional(),
  repo_slug: z.string().max(256).optional(),
  source_range: z.object({ start: z.number().int().min(0), end: z.number().int().min(0) }).optional(),
});
export type CorrectionRequest = z.infer<typeof CorrectionRequestSchema>;

export const ProposalActionRequestSchema = z.object({
  proposal_id: z.string().min(1).max(256),
  action: z.enum(["adopt", "edit", "ignore"]),
  edited_content: z.string().max(32_000).optional(),
});
export type ProposalActionRequest = z.infer<typeof ProposalActionRequestSchema>;

export const WsAuthFrameSchema = z.object({
  type: z.literal("auth"),
  token: z.string().min(1),
  chat_id: z.string().min(1).max(128).optional(),
  after_seq: z.number().int().min(0).default(0),
});
export type WsAuthFrame = z.infer<typeof WsAuthFrameSchema>;

export const WsClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("chat_send"), chat_id: z.string().min(1).max(128).optional(),
    client_msg_id: z.string().min(1).max(128), text: z.string().min(1).max(64_000),
    scope_space_id: z.string().max(256).optional(), scope_repo: z.string().max(256).optional(),
    context_refs: z.array(ContextRefSchema).max(32).optional(),
    ...requestedModelFields,
  }),
  z.object({
    type: z.literal("subscribe"), chat_id: WsAuthFrameSchema.shape.chat_id, after_seq: WsAuthFrameSchema.shape.after_seq,
  }),
  ChatCancelRequestSchema.partial({ chat_id: true }).extend({ type: z.literal("chat_cancel") }),
  z.object({
    type: z.literal("worker_keep"), terminal_id: z.string().min(1).max(256),
    work_id: z.string().min(1).max(256).optional(), reason: z.string().max(500).optional(),
  }),
  z.object({
    type: z.literal("proposal_action"), proposal_id: z.string().min(1).max(256),
    action: z.enum(["adopt", "edit", "ignore"]), edited_content: z.string().max(32_000).optional(),
  }),
  z.object({
    type: z.literal("correction"), chat_id: z.string().min(1).max(128).optional(),
    turn_id: z.string().min(1).max(128).optional(), message_id: z.string().min(1).max(128).optional(),
    quoted_text: z.string().min(1).max(16_000), note: z.string().max(8_000).optional(), repo_slug: z.string().max(256).optional(),
  }),
  z.object({ type: z.literal("ping") }),
]);
export type WsClientMessage = z.infer<typeof WsClientMessageSchema>;

export const EndpointFileSchema = z.object({
  port: z.number().int().min(1).max(65_535),
  token: z.string().min(16),
  pid: z.number().int().positive(),
  generation: z.number().int().positive(),
});
export type EndpointFile = z.infer<typeof EndpointFileSchema>;

export interface ChatRecord {
  readonly chat_id: string; readonly bot_id: string; readonly channel: string; readonly external_thread_id: string | null;
  readonly scope_space_id: string | null; readonly scope_repo: string | null;
  readonly frozen_memory_epoch: number; readonly created_at: number; readonly updated_at: number;
  readonly archived_at?: number | null;
}
export interface ChatTurnRecord {
  readonly turn_id: string; readonly chat_id: string; readonly client_msg_id: string;
  readonly user_text: string; readonly turn_kind: TurnKind; readonly status: TurnStatus; readonly reply_md: string | null;
  readonly started_at: number | null; readonly completed_at: number | null;
}
export type ChatEventPayload = Readonly<Record<string, unknown> & { turn_kind?: TurnKind }>;
export interface ChatEventRecord {
  readonly seq: number; readonly chat_id: string; readonly turn_id: string | null;
  readonly kind: ChatEventKind; readonly payload: ChatEventPayload; readonly created_at: number;
}
export interface CorrectionRecord {
  readonly correction_id: string; readonly chat_id: string; readonly turn_id: string | null;
  readonly message_id: string | null; readonly quoted_text: string; readonly note: string | null;
  readonly repo_slug: string | null; readonly created_at: number;
}
export interface WorkerKeepResult {
  readonly terminal_id: string; readonly work_id: string | null; readonly human_kept: 1; readonly updated: number;
}
export interface ProposalActionResult {
  readonly proposal_id: string; readonly action: "adopt" | "edit" | "ignore"; readonly accepted: boolean;
}
export interface MemorySnippet {
  readonly episode_id: string; readonly title: string; readonly summary: string;
  readonly verified_level: "verified" | "pitfall" | "unverified"; readonly md_path: string;
  readonly verified_at?: string; readonly repo_slug?: string;
}
export interface MemoryRecallQuery {
  readonly query: string; readonly chatId: string; readonly repoSlug?: string | null;
  readonly spaceId?: string | null; readonly contextRefs: readonly ContextRef[]; readonly limit?: number;
}
export interface MemoryRecallProvider {
  recall(query: MemoryRecallQuery): Promise<readonly MemorySnippet[]>;
}
export interface PromptFilesProvider {
  loadSoul(): Promise<string>;
  loadMemorySnapshot(epoch: number): Promise<{ readonly epoch: number; readonly content: string }>;
  loadUserProfile(): Promise<string>;
}
export interface FrozenPrefixSnapshot {
  readonly chatId: string; readonly epoch: number; readonly content: string;
  readonly hash: string; readonly createdAt: number;
}
export interface ConversationMessage { readonly role: "user" | "assistant"; readonly content: string; }
export interface ModelStreamRequest {
  readonly chatId: string; readonly turnId: string; readonly frozenPrefix: string;
  readonly prefixHash: string; readonly frozenMemoryEpoch: number; readonly dynamicContext: string;
  readonly history: readonly ConversationMessage[]; readonly userText: string;
  readonly contextRefs: readonly ContextRef[]; readonly recalledMemories: readonly MemorySnippet[];
  readonly model?: string;
  readonly effort?: ModelEffort;
}
export interface ToolEventPayload {
  readonly id?: string;
  readonly tool: string;
  readonly tool_kind?: "command_execution";
  readonly summary?: string;
  readonly state: "running" | "done" | "error";
  readonly detail?: string;
}
export type SessionState = "cold_start" | "reused" | "restarting" | "ready" | "stateless";
export type ThinkingSource = "summary" | "content";
export type ModelStreamChunk =
  | { readonly kind: "delta"; readonly text: string }
  | { readonly kind: "thinking_delta"; readonly text: string; readonly source?: ThinkingSource }
  | { readonly kind: "session_status"; readonly state: SessionState; readonly reason?: string }
  | { readonly kind: "meta"; readonly provider: string; readonly model: string }
  | { readonly kind: "tool_event"; readonly payload: ToolEventPayload }
  | { readonly kind: "worker_card"; readonly payload: Readonly<Record<string, unknown>> }
  | { readonly kind: "proposal_card"; readonly payload: Readonly<Record<string, unknown>> };
export interface ModelProvider {
  readonly id: string;
  readonly persistentSession?: boolean;
  stream(request: ModelStreamRequest, signal?: AbortSignal): AsyncIterable<ModelStreamChunk>;
}
export interface WorkerActionHandler {
  markHumanKept(input: WorkerKeepRequest): Promise<WorkerKeepResult>;
  handleProposalAction?(input: ProposalActionRequest): Promise<ProposalActionResult>;
  recordCorrection?(input: CorrectionRequest): Promise<CorrectionRecord>;
}
export interface EnsureChatInput {
  readonly chat_id: string; readonly bot_id?: string; readonly channel?: string; readonly external_thread_id?: string | null;
  readonly scope_space_id?: string | null; readonly scope_repo?: string | null;
}
export interface SubmitTurnInput {
  readonly chat_id: string; readonly client_msg_id: string; readonly user_text: string; readonly turn_kind?: TurnKind;
}
export interface SubmitTurnResult { readonly turn: ChatTurnRecord; readonly duplicate: boolean; }
export interface AppendEventInput {
  readonly chat_id: string; readonly turn_id?: string | null;
  readonly kind: ChatEventKind; readonly payload: ChatEventPayload;
}
export interface TurnStatusPatch {
  readonly reply_md?: string | null; readonly started_at?: number | null; readonly completed_at?: number | null;
}

export interface ChatStore {
  ensureChat(input: EnsureChatInput): ChatRecord;
  getChat(chatId: string): ChatRecord | null;
  rotateFrozenMemoryEpoch(chatId: string): ChatRecord;
  submitTurn(input: SubmitTurnInput): SubmitTurnResult;
  updateTurnStatus(turnId: string, status: TurnStatus, patch?: TurnStatusPatch): ChatTurnRecord;
  getTurn(turnId: string): ChatTurnRecord | null;
  listTurns(chatId: string, limit?: number): readonly ChatTurnRecord[];
  latestEventSeq(chatId: string): number;
  readTurnSnapshot(chatId: string, limit: number): {
    readonly bot_id: string; readonly last_seq: number; readonly turns: readonly ChatTurnRecord[];
  };
  interruptChatTurns(chatId: string): readonly ChatEventRecord[];
  appendEvent(input: AppendEventInput): ChatEventRecord;
  listEventsAfter(chatId: string | undefined, afterSeq: number, limit?: number): readonly ChatEventRecord[];
  recoverInterruptedTurns(): number;
  markWorkerHumanKept(terminalId: string, workId?: string): WorkerKeepResult;
  saveCorrection(input: CorrectionRequest): CorrectionRecord;
  listCorrections(chatId?: string): readonly CorrectionRecord[];
}

export class IdempotencyConflictError extends Error {
  readonly chatId: string;
  readonly clientMsgId: string;
  constructor(chatId: string, clientMsgId: string) {
    super(`Idempotency conflict for (${chatId}, ${clientMsgId}): payload mismatch`);
    this.name = "IdempotencyConflictError";
    this.chatId = chatId;
    this.clientMsgId = clientMsgId;
  }
}

function chatOwner(input: EnsureChatInput, existing: ChatRecord | null | undefined): string {
  if (input.bot_id === undefined) return existing?.bot_id ?? "main";
  if (existing && input.bot_id !== existing.bot_id) throw new Error("chats.bot_id is immutable");
  return BotIdSchema.parse(input.bot_id);
}

export class InMemoryChatStore implements ChatStore {
  private readonly chats = new Map<string, ChatRecord>();
  private readonly turns = new Map<string, ChatTurnRecord>();
  private readonly turnByKey = new Map<string, string>();
  private readonly events: ChatEventRecord[] = [];
  private readonly keptTerminals = new Map<string, { readonly workId: string | null; readonly at: number }>();
  private readonly corrections: CorrectionRecord[] = [];
  private seqCounter = 0;

  ensureChat(input: EnsureChatInput): ChatRecord {
    const existing = this.chats.get(input.chat_id);
    const botId = chatOwner(input, existing);
    const now = Date.now();
    const record: ChatRecord = existing
      ? { ...existing, scope_space_id: input.scope_space_id ?? existing.scope_space_id, scope_repo: input.scope_repo ?? existing.scope_repo, updated_at: now }
      : { chat_id: input.chat_id, bot_id: botId, channel: input.channel ?? "herdr_local", external_thread_id: input.external_thread_id ?? null, scope_space_id: input.scope_space_id ?? null, scope_repo: input.scope_repo ?? null, frozen_memory_epoch: 1, created_at: now, updated_at: now };
    this.chats.set(input.chat_id, record);
    return record;
  }

  getChat(chatId: string): ChatRecord | null { return this.chats.get(chatId) ?? null; }

  rotateFrozenMemoryEpoch(chatId: string): ChatRecord {
    const chat = this.ensureChat({ chat_id: chatId });
    const next: ChatRecord = { ...chat, frozen_memory_epoch: chat.frozen_memory_epoch + 1, updated_at: Date.now() };
    this.chats.set(chatId, next);
    return next;
  }

  submitTurn(input: SubmitTurnInput): SubmitTurnResult {
    const turnKind = TurnKindSchema.parse(input.turn_kind ?? "user");
    this.ensureChat({ chat_id: input.chat_id });
    const key = `${input.chat_id}\u0000${input.client_msg_id}`;
    const existingId = this.turnByKey.get(key);
    const existing = existingId ? this.turns.get(existingId) : undefined;
    if (existing) {
      if (existing.user_text !== input.user_text || existing.turn_kind !== turnKind) {
        throw new IdempotencyConflictError(input.chat_id, input.client_msg_id);
      }
      return { turn: existing, duplicate: true };
    }
    const turn: ChatTurnRecord = {
      turn_id: `turn_${randomUUID()}`, chat_id: input.chat_id, client_msg_id: input.client_msg_id,
      user_text: input.user_text, turn_kind: turnKind, status: "queued", reply_md: null, started_at: null, completed_at: null,
    };
    this.turns.set(turn.turn_id, turn);
    this.turnByKey.set(key, turn.turn_id);
    return { turn, duplicate: false };
  }

  updateTurnStatus(turnId: string, status: TurnStatus, patch?: TurnStatusPatch): ChatTurnRecord {
    const existing = this.turns.get(turnId);
    if (!existing) throw new Error(`Turn not found: ${turnId}`);
    const updated: ChatTurnRecord = {
      ...existing, status,
      reply_md: patch?.reply_md !== undefined ? patch.reply_md : existing.reply_md,
      started_at: patch?.started_at !== undefined ? patch.started_at : existing.started_at,
      completed_at: patch?.completed_at !== undefined ? patch.completed_at : existing.completed_at,
    };
    this.turns.set(turnId, updated);
    return updated;
  }

  getTurn(turnId: string): ChatTurnRecord | null { return this.turns.get(turnId) ?? null; }
  listTurns(chatId: string, limit = 50): readonly ChatTurnRecord[] {
    return Array.from(this.turns.values()).filter((t) => t.chat_id === chatId).slice(-limit);
  }

  latestEventSeq(chatId: string): number {
    return this.events.findLast((event) => event.chat_id === chatId)?.seq ?? 0;
  }

  readTurnSnapshot(chatId: string, limit: number) {
    return { bot_id: this.getChat(chatId)?.bot_id ?? "main", last_seq: this.latestEventSeq(chatId), turns: this.listTurns(chatId, limit) };
  }

  interruptChatTurns(chatId: string): readonly ChatEventRecord[] {
    const completedAt = Date.now();
    const events: ChatEventRecord[] = [];
    for (const turn of this.turns.values()) {
      if (turn.chat_id !== chatId || (turn.status !== "queued" && turn.status !== "running" && turn.status !== "needs_you")) continue;
      this.updateTurnStatus(turn.turn_id, "interrupted", { completed_at: completedAt });
      events.push(this.appendEvent({ chat_id: chatId, turn_id: turn.turn_id, kind: "turn_done", payload: { status: "interrupted" } }));
    }
    return events;
  }

  appendEvent(input: AppendEventInput): ChatEventRecord {
    this.ensureChat({ chat_id: input.chat_id });
    this.seqCounter += 1;
    const record: ChatEventRecord = {
      seq: this.seqCounter, chat_id: input.chat_id, turn_id: input.turn_id ?? null,
      kind: input.kind, payload: { ...input.payload }, created_at: Date.now(),
    };
    this.events.push(record);
    return record;
  }

  listEventsAfter(chatId: string | undefined, afterSeq: number, limit = 500): readonly ChatEventRecord[] {
    return this.events.filter((e) => e.seq > afterSeq && (chatId === undefined || e.chat_id === chatId)).slice(0, limit);
  }

  recoverInterruptedTurns(): number {
    let count = 0;
    const now = Date.now();
    for (const [id, turn] of this.turns.entries()) {
      if (turn.status === "running") {
        this.turns.set(id, { ...turn, status: "interrupted", completed_at: now });
        count += 1;
      }
    }
    return count;
  }

  markWorkerHumanKept(terminalId: string, workId?: string): WorkerKeepResult {
    this.keptTerminals.set(terminalId, { workId: workId ?? null, at: Date.now() });
    return { terminal_id: terminalId, work_id: workId ?? null, human_kept: 1, updated: 1 };
  }

  saveCorrection(input: CorrectionRequest): CorrectionRecord {
    const record: CorrectionRecord = {
      correction_id: `corr_${randomUUID()}`, chat_id: input.chat_id, turn_id: input.turn_id ?? null,
      message_id: input.message_id ?? null, quoted_text: input.quoted_text, note: input.note ?? null,
      repo_slug: input.repo_slug ?? null, created_at: Date.now(),
    };
    this.corrections.push(record);
    return record;
  }

  listCorrections(chatId?: string): readonly CorrectionRecord[] {
    return chatId ? this.corrections.filter((c) => c.chat_id === chatId) : [...this.corrections];
  }
}

function toJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (Array.isArray(value)) return value.map((item) => toJsonValue(item));
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, toJsonValue(v)]),
    );
  }
  return String(value);
}

export class SqliteChatStore implements ChatStore {
  private readonly db: Database;
  private readonly secrets: readonly string[];

  constructor(dbOrPath: Database | string, options?: { readonly secrets?: readonly string[] }) {
    this.db = typeof dbOrPath === "string" ? new Database(dbOrPath, { create: true, strict: true }) : dbOrPath;
    this.secrets = options?.secrets ?? [];
    try {
      migrateDatabase(this.db);
    } catch (error) {
      if (typeof dbOrPath === "string") this.db.close();
      throw error;
    }
  }

  private clean(text: string): string {
    return redactText(text, this.secrets);
  }

  ensureChat(input: EnsureChatInput): ChatRecord {
    const existing = this.getChat(input.chat_id);
    const botId = chatOwner(input, existing);
    const now = Date.now();
    const spaceId = input.scope_space_id != null ? this.clean(input.scope_space_id) : null;
    const repo = input.scope_repo != null ? this.clean(input.scope_repo) : null;
    if (existing) {
      const nextSpace = spaceId ?? existing.scope_space_id;
      const nextRepo = repo ?? existing.scope_repo;
      this.db.query("UPDATE chats SET scope_space_id = ?, scope_repo = ?, updated_at = ? WHERE chat_id = ?")
        .run(nextSpace, nextRepo, now, input.chat_id);
      return { ...existing, scope_space_id: nextSpace, scope_repo: nextRepo, updated_at: now };
    }
    this.db.query("INSERT INTO chats (chat_id, bot_id, channel, external_thread_id, scope_space_id, scope_repo, frozen_memory_epoch, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)")
      .run(input.chat_id, botId, this.clean(input.channel ?? "herdr_local"), input.external_thread_id ?? null, spaceId, repo, now, now);
    return this.getChat(input.chat_id)!;
  }

  getChat(chatId: string): ChatRecord | null { return this.db.query<ChatRecord>("SELECT * FROM chats WHERE chat_id = ?").get(chatId); }

  rotateFrozenMemoryEpoch(chatId: string): ChatRecord {
    this.ensureChat({ chat_id: chatId });
    this.db.query("UPDATE chats SET frozen_memory_epoch = frozen_memory_epoch + 1, updated_at = ? WHERE chat_id = ?").run(Date.now(), chatId);
    return this.getChat(chatId)!;
  }

  submitTurn(input: SubmitTurnInput): SubmitTurnResult {
    const turnKind = TurnKindSchema.parse(input.turn_kind ?? "user");
    const fingerprint = createHash("sha256").update(input.user_text, "utf16le").digest("hex");
    const redactedText = this.clean(input.user_text);
    return this.db.transaction(() => {
      this.ensureChat({ chat_id: input.chat_id });
      const existing = this.db.query<ChatTurnRecord & { readonly fingerprint: string | null }>(
        "SELECT t.*, f.fingerprint FROM chat_turns t LEFT JOIN chat_turn_fingerprints f USING(turn_id) WHERE t.chat_id = ? AND t.client_msg_id = ?",
      ).get(input.chat_id, input.client_msg_id);
      if (existing) {
        const mismatch = existing.fingerprint !== null ? existing.fingerprint !== fingerprint : existing.user_text !== redactedText;
        if (mismatch || existing.turn_kind !== turnKind) throw new IdempotencyConflictError(input.chat_id, input.client_msg_id);
        const { fingerprint: _fp, ...turn } = existing;
        return { turn, duplicate: true };
      }
      const turnId = `turn_${randomUUID()}`;
      this.db.query("INSERT INTO chat_turns (turn_id, chat_id, client_msg_id, user_text, turn_kind, status) VALUES (?, ?, ?, ?, ?, 'queued')")
        .run(turnId, input.chat_id, input.client_msg_id, redactedText, turnKind);
      this.db.query("INSERT INTO chat_turn_fingerprints (turn_id, fingerprint) VALUES (?, ?)").run(turnId, fingerprint);
      this.db.run("UPDATE chats SET archived_at = NULL WHERE chat_id = ? AND archived_at IS NOT NULL", input.chat_id);
      return { turn: this.getTurn(turnId)!, duplicate: false };
    }).immediate();
  }

  updateTurnStatus(turnId: string, status: TurnStatus, patch?: TurnStatusPatch): ChatTurnRecord {
    const existing = this.getTurn(turnId);
    if (!existing) throw new Error(`Turn not found: ${turnId}`);
    const nextReply = patch?.reply_md === undefined ? existing.reply_md : patch.reply_md === null ? null : this.clean(patch.reply_md);
    this.db.query("UPDATE chat_turns SET status = ?, reply_md = ?, started_at = ?, completed_at = ? WHERE turn_id = ?").run(
      status, nextReply,
      patch?.started_at !== undefined ? patch.started_at : existing.started_at,
      patch?.completed_at !== undefined ? patch.completed_at : existing.completed_at,
      turnId,
    );
    return this.getTurn(turnId)!;
  }

  getTurn(turnId: string): ChatTurnRecord | null { return this.db.query<ChatTurnRecord>("SELECT * FROM chat_turns WHERE turn_id = ?").get(turnId); }
  listTurns(chatId: string, limit = 50): readonly ChatTurnRecord[] {
    return [...this.db.query<ChatTurnRecord>("SELECT * FROM chat_turns WHERE chat_id = ? ORDER BY rowid DESC LIMIT ?").all(chatId, limit)].reverse();
  }

  latestEventSeq(chatId: string): number {
    return this.db.query<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM chat_events WHERE chat_id = ?").get(chatId)!.seq;
  }

  readTurnSnapshot(chatId: string, limit: number) {
    return this.db.transaction(() => ({
      bot_id: this.getChat(chatId)?.bot_id ?? "main", last_seq: this.latestEventSeq(chatId), turns: this.listTurns(chatId, limit),
    }))();
  }

  interruptChatTurns(chatId: string): readonly ChatEventRecord[] {
    return this.db.transaction(() => {
      const turns = this.db.query<{ turn_id: string }>(
        "UPDATE chat_turns SET status = 'interrupted', completed_at = ? "
        + "WHERE chat_id = ? AND status IN ('queued', 'running', 'needs_you') RETURNING turn_id",
      ).all(Date.now(), chatId);
      return turns.map(({ turn_id }) => this.appendEvent({ chat_id: chatId, turn_id, kind: "turn_done", payload: { status: "interrupted" } }));
    }).immediate();
  }

  appendEvent(input: AppendEventInput): ChatEventRecord {
    this.ensureChat({ chat_id: input.chat_id });
    const now = Date.now();
    const safePayload = redactJson(toJsonValue(input.payload), this.secrets) as Record<string, unknown>;
    const res = this.db.query("INSERT INTO chat_events (chat_id, turn_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(input.chat_id, input.turn_id ?? null, input.kind, JSON.stringify(safePayload), now);
    return { seq: Number(res.lastInsertRowid), chat_id: input.chat_id, turn_id: input.turn_id ?? null, kind: input.kind, payload: safePayload, created_at: now };
  }

  listEventsAfter(chatId: string | undefined, afterSeq: number, limit = 500): readonly ChatEventRecord[] {
    interface RawRow { seq: number; chat_id: string; turn_id: string | null; kind: ChatEventKind; payload_json: string; created_at: number; }
    const rows = chatId !== undefined
      ? this.db.query<RawRow>("SELECT seq, chat_id, turn_id, kind, payload_json, created_at FROM chat_events WHERE chat_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?").all(chatId, afterSeq, limit)
      : this.db.query<RawRow>("SELECT seq, chat_id, turn_id, kind, payload_json, created_at FROM chat_events WHERE seq > ? ORDER BY seq ASC LIMIT ?").all(afterSeq, limit);
    return rows.map((r) => ({ seq: r.seq, chat_id: r.chat_id, turn_id: r.turn_id, kind: r.kind, payload: JSON.parse(r.payload_json) as Record<string, unknown>, created_at: r.created_at }));
  }

  recoverInterruptedTurns(): number {
    return this.db.query("UPDATE chat_turns SET status = 'interrupted', completed_at = ? WHERE status = 'running'").run(Date.now()).changes;
  }

  markWorkerHumanKept(terminalId: string, workId?: string): WorkerKeepResult {
    const hasBotWork = this.db.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'bot_work'").get();
    const updated = hasBotWork
      ? (workId
          ? this.db.query("UPDATE bot_work SET human_kept = 1 WHERE work_id = ? OR terminal_id = ?").run(workId, terminalId).changes
          : this.db.query("UPDATE bot_work SET human_kept = 1 WHERE terminal_id = ?").run(terminalId).changes)
      : 0;
    return { terminal_id: terminalId, work_id: workId ?? null, human_kept: 1, updated };
  }

  saveCorrection(input: CorrectionRequest): CorrectionRecord {
    const record: CorrectionRecord = {
      correction_id: `corr_${randomUUID()}`, chat_id: input.chat_id, turn_id: input.turn_id ?? null,
      message_id: input.message_id ?? null, quoted_text: this.clean(input.quoted_text),
      note: input.note != null ? this.clean(input.note) : null,
      repo_slug: input.repo_slug != null ? this.clean(input.repo_slug) : null, created_at: Date.now(),
    };
    this.db.query("INSERT INTO chat_corrections (correction_id, chat_id, turn_id, message_id, quoted_text, note, repo_slug, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(record.correction_id, record.chat_id, record.turn_id, record.message_id, record.quoted_text, record.note, record.repo_slug, record.created_at);
    return record;
  }

  listCorrections(chatId?: string): readonly CorrectionRecord[] {
    return chatId
      ? this.db.query<CorrectionRecord>("SELECT * FROM chat_corrections WHERE chat_id = ? ORDER BY created_at ASC").all(chatId)
      : this.db.query<CorrectionRecord>("SELECT * FROM chat_corrections ORDER BY created_at ASC").all();
  }

  close(): void { this.db.close(); }
}
