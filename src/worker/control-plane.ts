import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { BotContext } from "../core/bot-context.ts";
import { BotIdSchema } from "../core/bot-registry.ts";
import { ChatLedger } from "../core/db.ts";
import { redactText } from "../core/redact.ts";
import type { WorkerDispatcher } from "./dispatcher.ts";
import { workerAgent } from "./instance-guard.ts";
import {
  RunCancelRequestSchema,
  RunDispatchRequestSchema,
  RunStatusQuerySchema,
} from "./run-contracts.ts";
import { SqliteRunStore } from "./run-store.ts";

const id = z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/u);
const title = z.string().trim().min(1).max(256);

export class OrchestrationForbiddenError extends Error {
  constructor(message = "Orchestration tools are disabled during a run_summary turn") {
    super(message);
    this.name = "OrchestrationForbiddenError";
  }
}

export function assertCanOrchestrate(
  db: Database,
  chatId: string,
  origin?: Pick<BotContext, "turnKind">,
): void {
  if (origin?.turnKind === "run_summary") {
    throw new OrchestrationForbiddenError();
  }
  const running = db.query<{ turn_id: string; turn_kind: string }>(
    "SELECT turn_id, turn_kind FROM chat_turns WHERE chat_id = ? AND status = 'running' LIMIT 1",
  ).get(chatId);
  if (running?.turn_kind === "run_summary") {
    throw new OrchestrationForbiddenError();
  }
}

export const BoardUpsertSchema = z.object({
  item_id: id.optional(),
  chat_id: id.optional(),
  kind: z.enum(["task", "approval", "promotion_gate"]),
  status: z.enum(["working", "waiting", "needs_you", "done", "canceled"]),
  title,
  summary: z.string().max(32_000).optional(),
  choices: z.array(z.string().trim().min(1).max(256)).max(20).optional(),
});

export const WorkerDispatchSchema = z.object({
  chat_id: id.default("default"),
  repo_path: z.string().max(4096).regex(/^[^\x00-\x1f\x7f]+$/u).refine(isAbsolute, "Expected an absolute repository path"),
  task_spec: z.string().trim().min(1).max(128_000).regex(/^[^\x00]*$/u),
  agent: workerAgent.default("codex"),
  title: title.optional(),
  external_id: id.optional(),
  space_id: id.optional(),
});

export const WorkerStatusSchema = z.object({
  work_id: id.optional(),
  chat_id: id.optional(),
  limit: z.number().int().min(1).max(100).default(20),
}).default({});

export const WorkerStopSchema = z.object({ work_id: id });

export class ControlPlane {
  private readonly runStore: SqliteRunStore;

  constructor(
    private readonly db: Database,
    private readonly dispatcher?: Pick<WorkerDispatcher, "dispatch" | "control">,
    private readonly secrets: readonly string[] = [],
    runStore?: SqliteRunStore,
  ) {
    this.runStore = runStore ?? new SqliteRunStore(db, { secrets });
  }

  upsertItem(input: unknown) {
    const item = BoardUpsertSchema.parse(input);
    const itemId = item.item_id ?? randomUUID();
    const payload = JSON.stringify({
      ...(item.summary === undefined ? {} : { summary: this.clean(item.summary) }),
      ...(item.choices === undefined ? {} : { choices: item.choices.map((choice) => this.clean(choice)) }),
    });
    return this.db.transaction(() => {
      if (item.chat_id) this.ensureChat(item.chat_id);
      const now = Date.now();
      const row = this.db.query<{ item_id: string; chat_id: string | null; status: string; version: number }>(`
        INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(item_id) DO UPDATE SET chat_id = COALESCE(excluded.chat_id, bot_items.chat_id),
          kind = excluded.kind, status = excluded.status, title = excluded.title,
          payload_json = json_patch(bot_items.payload_json, excluded.payload_json),
          version = bot_items.version + 1, updated_at = excluded.updated_at
        WHERE bot_items.kind <> 'skill_proposal'
        RETURNING item_id, chat_id, status, version`)
        .get(itemId, item.chat_id ?? null, item.kind, item.status, this.clean(item.title), payload, now, now);
      if (!row) throw new Error("Skill proposals require a Board approval action");
      return { ok: true, ...row };
    }).immediate();
  }

  async dispatchWorker(input: unknown, origin?: BotContext) {
    const raw = input !== null && typeof input === "object" && !Array.isArray(input)
      ? { ...(input as Record<string, unknown>), ...(origin ? { chat_id: origin.chatId } : {}) }
      : input;
    const task = WorkerDispatchSchema.parse(raw);
    assertCanOrchestrate(this.db, task.chat_id, origin);
    if (!statSync(task.repo_path, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error("repo_path must identify an existing directory");
    }
    const dispatcher = this.requireDispatcher();
    const botId = this.db.transaction(() => this.ensureChat(task.chat_id, origin?.botId)).immediate();
    const worker = await dispatcher.dispatch({
      chatId: task.chat_id,
      externalId: task.external_id ?? randomUUID(),
      repoPath: task.repo_path,
      taskSpec: task.task_spec,
      agent: task.agent,
      title: task.title,
      botId,
      spaceId: task.space_id,
    });
    return { work_id: worker.workId, terminal_id: worker.terminalId, branch: "bot/" + worker.runId, worktree_path: worker.worktreePath };
  }

  dispatchRun(input: unknown, origin?: BotContext) {
    const rawObj = input !== null && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
    const { chat_id: rawChatId, bot_id: _rawBotId, turn_id: rawTurnId, ...runPayload } = rawObj;
    const parsed = RunDispatchRequestSchema.parse(runPayload);

    const chatId = origin?.chatId ?? (typeof rawChatId === "string" && rawChatId.trim() ? rawChatId.trim() : "default");
    assertCanOrchestrate(this.db, chatId, origin);

    for (const target of parsed.dispatches) {
      if (!statSync(target.repo_path, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error(`repo_path must identify an existing directory: ${target.repo_path}`);
      }
    }

    const { botId, turnId } = this.db.transaction(() => {
      const resolvedBotId = this.ensureChat(chatId, origin?.botId);

      let resolvedTurnId = origin?.turnId ?? (typeof rawTurnId === "string" && rawTurnId.trim() ? rawTurnId.trim() : undefined);
      if (!resolvedTurnId) {
        resolvedTurnId = this.db.query<{ turn_id: string }>(
          "SELECT turn_id FROM chat_turns WHERE chat_id = ? AND status = 'running' LIMIT 1",
        ).get(chatId)?.turn_id;
      }
      if (!resolvedTurnId) {
        resolvedTurnId = this.db.query<{ turn_id: string }>(
          "SELECT turn_id FROM chat_turns WHERE chat_id = ? AND turn_kind = 'user' ORDER BY rowid DESC LIMIT 1",
        ).get(chatId)?.turn_id;
      }
      if (!resolvedTurnId) {
        resolvedTurnId = new ChatLedger(this.db, Date.now, this.secrets).submitTurn({
          chatId,
          clientMsgId: `run_origin:${randomUUID()}`,
          userText: parsed.objective.slice(0, 2_000),
          turnKind: "user",
        });
      }
      return { botId: resolvedBotId, turnId: resolvedTurnId };
    }).immediate();

    const snapshot = this.runStore.createRun({
      origin: {
        botId,
        chatId,
        turnId,
        turnKind: origin?.turnKind ?? "user",
        principal: origin?.principal ?? "bot",
      },
      objective: parsed.objective,
      delegationDepth: 0,
      dispatches: parsed.dispatches,
    });

    return Object.freeze({
      ok: true,
      run_id: snapshot.run.run_id,
      status: snapshot.run.status,
      dispatches: Object.freeze(snapshot.dispatches.map((d) => Object.freeze({
        dispatch_id: d.dispatch_id,
        seq: d.seq,
        title: d.title,
        status: d.status,
        attempt_id: d.current_attempt_id,
      }))),
    });
  }

  runStatus(input: unknown, origin?: Pick<BotContext, "botId" | "chatId">) {
    const query = RunStatusQuerySchema.parse(input ?? {});
    if (query.run_id) {
      const view = this.runStore.getRunView(query.run_id);
      if (!view || (origin?.botId && view.run.initiator_bot_id !== origin.botId)) {
        return Object.freeze({ ok: false, error: "run_not_found", run: null });
      }
      return Object.freeze({ ok: true, run: view });
    }
    const runs = this.runStore.readRunSnapshots({
      botId: origin?.botId,
      status: query.status,
      limit: query.limit,
    });
    return Object.freeze({ ok: true, runs });
  }

  async cancelRun(input: unknown, origin?: Pick<BotContext, "botId" | "chatId">) {
    const parsed = RunCancelRequestSchema.parse(input);
    const before = this.runStore.getRun(parsed.run_id);
    if (!before || (origin?.botId && before.run.initiator_bot_id !== origin.botId)) {
      return Object.freeze({ ok: false, error: "run_not_found", run_id: parsed.run_id });
    }
    const result = this.runStore.cancelRun(parsed);
    if (!result.ok) {
      return Object.freeze({ ok: false, error: result.reason, run_id: parsed.run_id });
    }
    const after = this.runStore.getRun(parsed.run_id);
    const takenOver: string[] = [];
    for (const dispatch of after?.dispatches ?? []) {
      if (dispatch.status === "taken_over") {
        takenOver.push(dispatch.dispatch_id);
      } else if (dispatch.status === "canceled" && dispatch.work_id && this.dispatcher) {
        await this.dispatcher.control(dispatch.work_id, { kind: "kill" }).catch(() => undefined);
      }
    }
    return Object.freeze({
      ok: true,
      run: result.value,
      taken_over_dispatches: Object.freeze(takenOver),
    });
  }

  workerStatus(input: unknown) {
    const { work_id, chat_id, limit } = WorkerStatusSchema.parse(input);
    const rows = this.db.query<{
      work_id: string; chat_id: string | null; terminal_id: string | null; branch: string | null;
      status: string; human_kept: number; reply_summary: string | null;
    }>(`
      SELECT w.work_id, COALESCE(a.chat_id, i.chat_id) AS chat_id, w.terminal_id,
             'bot/' || w.run_id AS branch,
             CASE WHEN w.closed_at IS NOT NULL OR w.current = 0 THEN COALESCE(a.close_status, 'closed')
                  WHEN a.reply_identity IS NOT NULL THEN COALESCE(i.status, 'done')
                  WHEN a.work_id IS NOT NULL AND w.terminal_id IS NULL THEN 'starting'
                  ELSE 'working' END AS status,
             w.human_kept,
             CASE WHEN a.reply_identity IS NOT NULL THEN json_extract(i.payload_json, '$.text') END AS reply_summary
        FROM bot_work w LEFT JOIN bot_worker_attempts a USING(work_id)
        LEFT JOIN bot_items i ON i.item_id = w.work_id
       WHERE (? IS NULL OR w.work_id = ?) AND (? IS NULL OR COALESCE(a.chat_id, i.chat_id) = ?)
       ORDER BY (w.current = 1 AND w.closed_at IS NULL) DESC, COALESCE(w.closed_at, w.created_at) DESC, w.rowid DESC LIMIT ?`)
      .all(work_id ?? null, work_id ?? null, chat_id ?? null, chat_id ?? null, limit);
    return { workers: rows.map((row) => ({
      ...row, reply_summary: typeof row.reply_summary === "string" ? this.clean(row.reply_summary) : null,
    })) };
  }

  async stopWorker(input: unknown) {
    const { work_id } = WorkerStopSchema.parse(input);
    const result = await this.requireDispatcher().control(work_id, { kind: "kill" });
    return { ok: result.status === "ok", work_id, stopped: result.status === "ok", ...result };
  }

  private requireDispatcher() {
    if (!this.dispatcher) throw new Error("Worker dispatcher unavailable");
    return this.dispatcher;
  }

  private ensureChat(chatId: string, expectedBotId?: string): string {
    const existing = this.db.query<{ bot_id: string }>("SELECT bot_id FROM chats WHERE chat_id = ?").get(chatId);
    if (existing && expectedBotId !== undefined && existing.bot_id !== expectedBotId) {
      throw new Error("Worker Bot does not match the chat owner");
    }
    const botId = BotIdSchema.parse(existing?.bot_id ?? expectedBotId ?? "main");
    if (!existing) new ChatLedger(this.db).createChat({ chatId, botId, channel: "herdr_local" });
    return botId;
  }

  private clean(text: string): string { return redactText(text, this.secrets); }
}
