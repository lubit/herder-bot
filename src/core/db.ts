import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { TurnKindSchema, type TurnKind } from "./bot-context.ts";
import { BotIdSchema } from "./bot-registry.ts";
import { migrateDatabase } from "./migrate.ts";
import { redactJson, redactText } from "./redact.ts";
import type { JsonValue } from "./redact.ts";

export { ensureWorkerStorage } from "./migrate.ts";

export function openDatabase(path: string, options: { readonly recoverRunning?: boolean } = {}): Database {
  const db = new Database(path, { create: true, strict: true });
  try {
    migrateDatabase(db);
    if (options.recoverRunning ?? true) recoverInterruptedTurns(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const id = z.string().min(1).max(512);
const chatInput = z.object({
  chatId: id.optional(), botId: BotIdSchema.default("main"), channel: id, externalThreadId: id.optional(), scopeSpaceId: id.optional(), scopeRepo: id.optional(),
});
const submitInput = z.object({ chatId: id, clientMsgId: id, userText: z.string(), turnKind: TurnKindSchema.default("user") });
const statusInput = z.object({
  status: z.enum(["running", "needs_you", "succeeded", "failed", "interrupted"]),
  replyMd: z.string().optional(),
});
const json: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.string(), z.number().finite(), z.boolean(), z.null(), z.array(json), z.record(json),
]));
const eventInput = z.object({ chatId: id, turnId: id.optional(), kind: id, payload: json });

export type TurnStatus = "queued" | z.infer<typeof statusInput>["status"];
export interface ChatTurn {
  readonly turn_id: string;
  readonly chat_id: string;
  readonly client_msg_id: string;
  readonly user_text: string;
  readonly turn_kind: TurnKind;
  readonly status: TurnStatus;
  readonly reply_md: string | null;
  readonly started_at: number | null;
  readonly completed_at: number | null;
}
export interface ChatEvent {
  readonly seq: number;
  readonly chat_id: string;
  readonly turn_id: string | null;
  readonly kind: string;
  readonly payload_json: string;
  readonly created_at: number;
}

export class IdempotencyConflictError extends Error {
  constructor() {
    super("Idempotency conflict for (chat_id, client_msg_id)");
    this.name = "IdempotencyConflictError";
  }
}

function addEvent(db: Database, event: z.infer<typeof eventInput>, now: number): number {
  const result = db.run("INSERT INTO chat_events(chat_id, turn_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?)",
    event.chatId, event.turnId ?? null, event.kind, JSON.stringify(event.payload), now);
  return Number(result.lastInsertRowid);
}

export function recoverInterruptedTurns(db: Database, now = Date.now()): number {
  return db.transaction(() => {
    const turned = db.query<Pick<ChatTurn, "turn_id" | "chat_id">>(
      "UPDATE chat_turns SET status = 'interrupted', completed_at = ? WHERE status = 'running' RETURNING turn_id, chat_id",
    ).all(now);
    for (const { chat_id, turn_id } of turned) {
      db.run("UPDATE chats SET updated_at = ? WHERE chat_id = ?", now, chat_id);
      addEvent(db, { chatId: chat_id, turnId: turn_id, kind: "turn_done", payload: { status: "interrupted" } }, now);
    }
    return turned.length;
  }).immediate();
}

const transitions: Readonly<Record<TurnStatus, readonly TurnStatus[]>> = {
  queued: ["interrupted"], running: ["needs_you", "succeeded", "failed", "interrupted"],
  needs_you: ["running", "failed", "interrupted"], succeeded: [], failed: [], interrupted: [],
};

export class ChatLedger {
  constructor(private readonly db: Database, private readonly clock = Date.now, private readonly secrets: readonly string[] = []) {}

  createChat(input: z.input<typeof chatInput>): string {
    const chat = chatInput.parse(input);
    return this.db.transaction(() => {
      const channel = redactText(chat.channel, this.secrets);
      const externalThreadId = chat.externalThreadId ?? null;
      const existing = externalThreadId === null ? null : this.db.query<{ chat_id: string }>(
        "SELECT chat_id FROM chats WHERE bot_id = ? AND channel = ? AND external_thread_id = ?",
      ).get(chat.botId, channel, externalThreadId);
      if (existing) return existing.chat_id;
      const now = this.clock();
      const chatId = chat.chatId ?? randomUUID();
      this.db.run(`INSERT INTO chats(chat_id, bot_id, channel, external_thread_id, scope_space_id, scope_repo, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, chatId, chat.botId, channel, externalThreadId,
        chat.scopeSpaceId ? redactText(chat.scopeSpaceId, this.secrets) : null,
        chat.scopeRepo ? redactText(chat.scopeRepo, this.secrets) : null, now, now);
      return chatId;
    }).immediate();
  }

  submitTurn(input: z.input<typeof submitInput>): string {
    const { chatId, clientMsgId, userText, turnKind } = submitInput.parse(input);
    const fingerprint = createHash("sha256").update(userText, "utf16le").digest("hex");
    return this.db.transaction(() => {
      const existing = this.db.query<{ turn_id: string; user_text: string; turn_kind: TurnKind; fingerprint: string | null }>(`
        SELECT t.turn_id, t.user_text, t.turn_kind, f.fingerprint FROM chat_turns t
        LEFT JOIN chat_turn_fingerprints f USING(turn_id) WHERE t.chat_id = ? AND t.client_msg_id = ?
      `).get(chatId, clientMsgId);
      if (existing) {
        const mismatch = existing.fingerprint === null ? existing.user_text !== userText : existing.fingerprint !== fingerprint;
        if (mismatch || existing.turn_kind !== turnKind) {
          throw new IdempotencyConflictError();
        }
        return existing.turn_id;
      }
      const turnId = randomUUID();
      const now = this.clock();
      const text = redactText(userText, this.secrets);
      this.db.run("INSERT INTO chat_turns(turn_id, chat_id, client_msg_id, user_text, turn_kind, status) VALUES (?, ?, ?, ?, ?, 'queued')",
        turnId, chatId, clientMsgId, text, turnKind);
      this.db.run("INSERT INTO chat_turn_fingerprints VALUES (?, ?)", turnId, fingerprint);
      this.db.run("UPDATE chats SET archived_at = NULL, updated_at = ? WHERE chat_id = ?", now, chatId);
      addEvent(this.db, { chatId, turnId, kind: "user_msg", payload: { text, client_msg_id: clientMsgId } }, now);
      return turnId;
    }).immediate();
  }

  claimNextTurn(input: string): ChatTurn | null {
    const chatId = id.parse(input);
    return this.db.transaction(() => {
      const turn = this.db.query<ChatTurn>(`SELECT * FROM chat_turns WHERE chat_id = ? AND status = 'queued'
        AND rowid > (SELECT cleared_after_turn_rowid FROM chats WHERE chat_id = chat_turns.chat_id)
        AND NOT EXISTS (SELECT 1 FROM chat_turns WHERE chat_id = ? AND status IN ('running','needs_you'))
        ORDER BY rowid LIMIT 1`).get(chatId, chatId);
      return turn ? this.updateTurn(turn, "running") : null;
    }).immediate();
  }

  transitionTurn(turnId: string, input: z.input<typeof statusInput>): ChatTurn {
    const { status, replyMd } = statusInput.parse(input);
    return this.db.transaction(() => {
      const turn = this.getTurn(turnId);
      if (!turn) throw new Error("Turn is missing");
      if (!transitions[turn.status].includes(status)) throw new Error("Cannot transition turn from " + turn.status + " to " + status);
      return this.updateTurn(turn, status, replyMd);
    }).immediate();
  }

  getTurn(turnId: string): ChatTurn | null {
    return this.db.query<ChatTurn>("SELECT * FROM chat_turns WHERE turn_id = ?").get(id.parse(turnId));
  }

  private updateTurn(turn: ChatTurn, status: TurnStatus, replyMd?: string): ChatTurn {
    const now = this.clock();
    const done = status === "succeeded" || status === "failed" || status === "interrupted";
    const updated = {
      ...turn, status,
      reply_md: replyMd === undefined ? turn.reply_md : redactText(replyMd, this.secrets),
      started_at: turn.started_at ?? (status === "running" ? now : null),
      completed_at: done ? now : null,
    };
    this.db.run("UPDATE chat_turns SET status = ?, reply_md = ?, started_at = ?, completed_at = ? WHERE turn_id = ?",
      status, updated.reply_md, updated.started_at, updated.completed_at, turn.turn_id);
    this.db.run("UPDATE chats SET updated_at = ? WHERE chat_id = ?", now, turn.chat_id);
    if (done) addEvent(this.db, { chatId: turn.chat_id, turnId: turn.turn_id, kind: "turn_done",
      payload: { status, ...(updated.reply_md === null ? {} : { reply_md: updated.reply_md }) } }, now);
    return updated;
  }

  appendEvent(input: z.input<typeof eventInput>): number {
    const event = eventInput.parse(input);
    return this.db.transaction(() => {
      if (event.turnId && this.getTurn(event.turnId)?.chat_id !== event.chatId) {
        throw new Error("Event turn does not belong to the chat");
      }
      return addEvent(this.db, { ...event, kind: redactText(event.kind, this.secrets), payload: redactJson(event.payload, this.secrets) },
        this.clock());
    }).immediate();
  }

  eventsAfter(chatId: string, afterSeq = 0, limit = 500): readonly ChatEvent[] {
    return this.db.query<ChatEvent>("SELECT * FROM chat_events WHERE chat_id = ? AND seq > ? ORDER BY seq LIMIT ?")
      .all(id.parse(chatId), z.number().int().safe().nonnegative().parse(afterSeq), z.number().int().min(1).max(5000).parse(limit));
  }
}

export interface EpisodeRow {
  readonly episode_id: string;
  readonly host_id: string;
  readonly space_id: string | null;
  readonly repo_slug: string | null;
  readonly harness: string;
  readonly title: string;
  readonly goal: string;
  readonly verified_level: "verified" | "pitfall" | "unverified";
  readonly summary_md: string;
  readonly pitfalls_md: string | null;
  readonly user_corrections_json: string | null;
  readonly git_commits_json: string | null;
  readonly md_path: string;
  readonly deleted_at: number | null;
  readonly created_at: number;
}

export const EPISODE_SCOPE_PREFIX = "herdr-bot-scope ";
const episodeScopeSchema = z.object({
  bot_id: BotIdSchema, scope: z.enum(["bot_private", "repo_shared"]),
  canonical_repo_id: z.string().regex(/^[a-f0-9]{16}$/u).nullable(),
  source: z.enum(["transcript", "lesson"]),
}).refine((value) => value.scope !== "repo_shared" || value.canonical_repo_id !== null);
export type EpisodeScope = Readonly<z.infer<typeof episodeScopeSchema>>;

export function episodeScopeRecord(value: EpisodeScope): string {
  return EPISODE_SCOPE_PREFIX + JSON.stringify(episodeScopeSchema.parse(value));
}

export function readEpisodeScope(row: Pick<EpisodeRow, "git_commits_json">): EpisodeScope | null {
  try {
    const first: unknown = JSON.parse(row.git_commits_json ?? "[]")?.[0];
    if (typeof first !== "string" || !first.startsWith(EPISODE_SCOPE_PREFIX)) return null;
    const result = episodeScopeSchema.safeParse(JSON.parse(first.slice(EPISODE_SCOPE_PREFIX.length)));
    return result.success ? result.data : null;
  } catch { return null; }
}

const scopeRecord = "CASE WHEN json_valid(e.git_commits_json) THEN json_extract(e.git_commits_json, '$[0]') END";
const scopeBody = "substr(" + scopeRecord + ", " + (EPISODE_SCOPE_PREFIX.length + 1) + ")";
const scopeJson = "CASE WHEN substr(" + scopeRecord + ", 1, " + EPISODE_SCOPE_PREFIX.length + ") = '" + EPISODE_SCOPE_PREFIX
  + "' AND json_valid(" + scopeBody + ") THEN " + scopeBody + " END";
export const episodeScopesCte = "episode_scopes AS (SELECT e.*, json_extract(" + scopeJson + ", '$.scope') AS memory_scope,"
  + " json_extract(" + scopeJson + ", '$.bot_id') AS owner, json_extract(" + scopeJson + ", '$.canonical_repo_id') AS canonical FROM episodes e)";

const cjk = "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]";
const word = "(?:(?!" + cjk + ")[\\p{L}\\p{N}\\p{M}])";
const memoryWords = new RegExp("(" + cjk + "+)|" + word + "+(?:[-_.:/]+" + word + "+)*(?:\\+{1,2}|#)?", "gu");

export function memoryTokens(text: string, forIndex = false): readonly string[] {
  return [...text.normalize("NFKC").toLowerCase().matchAll(memoryWords)].flatMap(([full, asian]) => {
    if (asian) {
      const characters = [...asian];
      const pairs = characters.slice(1).map((character, i) => "c" + characters[i] + character);
      return [...pairs, ...(forIndex || characters.length === 1 ? characters.map((char) => "c" + char) : [])];
    }
    // Encoding retains punctuation as part of one FTS5 token (HTTP-503 and HTTP-5030 stay distinct).
    return /[-_.:/+#]/.test(full) ? ["p" + Buffer.from(full).toString("hex")] : ["w" + full];
  });
}

export function saveEpisode(db: Database, row: EpisodeRow): void {
  db.run(`INSERT INTO episodes(rowid, episode_id, host_id, space_id, repo_slug, harness, title, goal, verified_level,
      summary_md, pitfalls_md, user_corrections_json, git_commits_json, md_path, deleted_at, created_at)
    VALUES (max((SELECT coalesce(max(rowid), 0) FROM episodes),
      coalesce((SELECT max(last_rowid) FROM reflection_cursors WHERE cursor_key IN ('episodes', 'episode_proposals')), 0)) + 1,
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(episode_id) DO UPDATE SET rowid=excluded.rowid, host_id=excluded.host_id, space_id=excluded.space_id, repo_slug=excluded.repo_slug,
      harness=excluded.harness, title=excluded.title, goal=excluded.goal, verified_level=excluded.verified_level,
      summary_md=excluded.summary_md, pitfalls_md=excluded.pitfalls_md, user_corrections_json=excluded.user_corrections_json,
      git_commits_json=excluded.git_commits_json, md_path=excluded.md_path, deleted_at=excluded.deleted_at, created_at=excluded.created_at`,
    row.episode_id, row.host_id, row.space_id, row.repo_slug, row.harness, row.title, row.goal, row.verified_level,
    row.summary_md, row.pitfalls_md, row.user_corrections_json, row.git_commits_json, row.md_path, row.deleted_at, row.created_at);
  indexEpisode(db, row);
}

export function indexEpisode(db: Database, row: EpisodeRow): void {
  db.run("DELETE FROM episodes_fts WHERE episode_id = ?", row.episode_id);
  if (row.deleted_at !== null) return;
  const index = (text: string | null) => memoryTokens(text ?? "", true).join(" ");
  const corrections: string[] = row.user_corrections_json ? JSON.parse(row.user_corrections_json) : [];
  db.run(`INSERT INTO episodes_fts(episode_id, repo_slug, title, summary_md, pitfalls_md, user_corrections_text)
    VALUES (?, ?, ?, ?, ?, ?)`, row.episode_id, index(row.repo_slug), index(row.title), index(row.goal + " " + row.summary_md),
    index(row.pitfalls_md), index(corrections.join(" ")));
}
