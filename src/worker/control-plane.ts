import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { ChatLedger } from "../core/db.ts";
import { redactText } from "../core/redact.ts";
import type { WorkerDispatcher } from "./dispatcher.ts";
import { workerAgent } from "./instance-guard.ts";

const id = z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/u);
const title = z.string().trim().min(1).max(256);

export const BoardUpsertSchema = z.object({
  item_id: id.optional(),
  chat_id: id.optional(),
  kind: z.enum(["task", "approval", "skill_proposal", "promotion_gate"]),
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
});

export const WorkerStatusSchema = z.object({
  work_id: id.optional(),
  chat_id: id.optional(),
  limit: z.number().int().min(1).max(100).default(20),
}).default({});

export const WorkerStopSchema = z.object({ work_id: id });

export class ControlPlane {
  constructor(private readonly db: Database, private readonly dispatcher?: Pick<WorkerDispatcher, "dispatch" | "control">,
    private readonly secrets: readonly string[] = []) {}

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
        RETURNING item_id, chat_id, status, version`)
        .get(itemId, item.chat_id ?? null, item.kind, item.status, this.clean(item.title), payload, now, now)!;
      return { ok: true, ...row };
    }).immediate();
  }

  async dispatchWorker(input: unknown) {
    const task = WorkerDispatchSchema.parse(input);
    if (!statSync(task.repo_path, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error("repo_path must identify an existing directory");
    }
    const dispatcher = this.requireDispatcher();
    this.db.transaction(() => this.ensureChat(task.chat_id)).immediate();
    const worker = await dispatcher.dispatch({
      chatId: task.chat_id, externalId: task.external_id ?? randomUUID(),
      repoPath: task.repo_path, taskSpec: task.task_spec, agent: task.agent, title: task.title,
    });
    return { work_id: worker.workId, terminal_id: worker.terminalId, branch: "bot/" + worker.runId, worktree_path: worker.worktreePath };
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

  private ensureChat(chatId: string): void {
    if (!this.db.query("SELECT 1 FROM chats WHERE chat_id = ?").get(chatId)) {
      new ChatLedger(this.db).createChat({ chatId, channel: "herdr_local" });
    }
  }

  private clean(text: string): string { return redactText(text, this.secrets); }
}
