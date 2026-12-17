import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { BotIdSchema, findBotDirectory } from "../core/bot-registry.ts";
import { loadBotConfig, type BotConfig } from "../core/config.ts";
import { readEpisodeScope, type EpisodeRow } from "../core/db.ts";
import { redactText } from "../core/redact.ts";
import type { RepositoryScope } from "../core/repo-id.ts";
import { repositoryScopeForBot } from "../memory/context.ts";
import { commitMemoryChanges, type MemoryContext } from "../memory/distiller.ts";
import { DAY, linkedFileAt, linkedFilePathSchema, repoIdSchema, repoSlugSchema, upsertMemoryItem,
  type MemoryItemInput } from "../memory/memory-items.ts";
import { readExecution } from "../memory/tool-evidence.ts";

type Stream = "episodes" | "episode_proposals" | "corrections";
type EpisodeChange = EpisodeRow & { readonly rowid: number };
type Correction = Readonly<{
  rowid: number; correction_id: string; chat_id: string; turn_id: string | null; note: string | null;
  quoted_text: string; bot_id: string | null; scope_repo: string | null;
}>;
type RepoScope = Readonly<{ bot_id: string; canonical_repo_id: string | null; repo_slug: string | null }>;

export interface ReflectionContext extends MemoryContext {
  readonly repositories?: (botId: string) => RepositoryScope | undefined;
}

export function reflectionContextForConfig(db: Database, config: BotConfig, secrets: readonly string[],
  env: NodeJS.ProcessEnv, cwd?: string): ReflectionContext & Required<Pick<ReflectionContext, "repositories">> {
  const scopes = new Map<string, RepositoryScope | undefined>();
  const repositories = (botId: string) => {
    if (!scopes.has(botId)) {
      const bot = botId === config.botId ? config : findBotDirectory(config.configDir, botId)
        ? loadBotConfig(botId, { ...env, HERDR_BOT_CONFIG_DIR: config.configDir, HERDR_BOT_STATE_DIR: config.stateDir }) : undefined;
      scopes.set(botId, bot && repositoryScopeForBot(bot, botId === config.botId ? cwd : undefined));
    }
    return scopes.get(botId);
  };
  return { db, memoryDir: config.memoryDir, secrets, repositories };
}

const cooldown = 30 * DAY;
const fingerprintSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const refId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const protectedTarget = /(?:soul\s*\.\s*md|routing\s*\.\s*toml)/iu;
const normalized = (text: string) => text.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/\s+/gu, " ").trim();
const markdown = (text: string) => text.replace(/[<>]/gu, (symbol) => symbol === "<" ? "&lt;" : "&gt;");
const cite = (text: string) => markdown(text).replaceAll("`", "'");
const mentionsProtectedTarget = (text: string) => protectedTarget.test(normalized(text));
const fingerprint = (scope: RepoScope, body: string) => createHash("sha256")
  .update(JSON.stringify([scope.bot_id, scope.canonical_repo_id, "workflow", normalized(body).toLowerCase()])).digest("hex");
const proposalSchema = z.object({
  source: z.literal("reflection"), fingerprint: fingerprintSchema, bot_id: BotIdSchema,
  canonical_repo_id: repoIdSchema.nullable(), repo_slug: repoSlugSchema.nullable(),
  summary: z.string().trim().min(1).max(1500), source_episodes: z.array(refId).max(1),
  correction_id: refId.optional(), source_chat_id: z.string().max(512).optional(), source_turn_id: z.string().max(512).optional(),
});
type Proposal = Readonly<z.infer<typeof proposalSchema>>;

function readCursor(db: Database, key: Stream): number {
  return db.query<{ last_rowid: number }>("SELECT last_rowid FROM reflection_cursors WHERE cursor_key = ?").get(key)?.last_rowid ?? 0;
}

function advance(db: Database, key: Stream, from: number, through: number, now: number): void {
  if (through === from) return;
  db.run(
    `INSERT INTO reflection_cursors(cursor_key, last_rowid, last_run_at) VALUES (?, ?, ?)
     ON CONFLICT(cursor_key) DO UPDATE SET last_rowid = excluded.last_rowid, last_run_at = excluded.last_run_at`,
    key, through, now,
  );
}

function readEpisodes(db: Database, after: number, limit: number): readonly EpisodeChange[] {
  return db.query<EpisodeChange>("SELECT rowid, * FROM episodes WHERE rowid > ? AND deleted_at IS NULL ORDER BY rowid LIMIT ?").all(after, limit);
}

function allowedRepository(context: ReflectionContext, bot: string, repo: string | null): boolean {
  if (!context.repositories) return true;
  const allowed = context.repositories(bot);
  return allowed !== undefined && (repo === null || allowed.permits(repo));
}

function verifiedFacts(context: ReflectionContext, episode: EpisodeRow): readonly MemoryItemInput[] {
  const scope = readEpisodeScope(episode);
  const execution = readExecution(episode);
  if (episode.verified_level !== "verified" || scope?.source !== "transcript" || !execution
    || !allowedRepository(context, scope.bot_id, scope.canonical_repo_id) || !refId.safeParse(episode.episode_id).success) return [];
  const sharedRepo = scope.scope === "repo_shared" ? scope.canonical_repo_id : null;
  if (sharedRepo !== null && execution.trustedRepoId !== sharedRepo) return [];

  const slug = repoSlugSchema.safeParse(episode.repo_slug);
  const base = { bot_id: scope.bot_id, scope: scope.scope, canonical_repo_id: scope.canonical_repo_id,
    repo_slug: slug.success ? slug.data : null, verified_level: "verified" as const, evidence_episodes: [episode.episode_id] };
  const repo = scope.canonical_repo_id && context.repositories?.(scope.bot_id)?.directories().get(scope.canonical_repo_id);
  const newFacts = execution.observations.filter(({ repoId }) => sharedRepo === null || repoId === sharedRepo)
    .map(({ command, output }): MemoryItemInput => ({ ...base,
    kind: "decision", title: "Observed environment: " + command, content_md: "Observed output of `" + cite(command) + "`: `" + cite(output) + "`.",
  }));
  const verifiedFixes = execution.fixes.flatMap(({ command, failed, files, repoId }): readonly MemoryItemInput[] => {
    const linked = files.filter((file) => linkedFilePathSchema.safeParse(file).success);
    if ((sharedRepo !== null && repoId !== sharedRepo) || !linked.length || [command, ...files].some(mentionsProtectedTarget)) return [];
    return [{ ...base, kind: "pitfall", title: "Observed recovery: " + command.slice(0, 200),
      content_md: "`" + cite(command) + "` exited " + failed + " before edits to "
        + linked.map((file) => "`" + cite(file) + "`").join(", ").slice(0, 6500) + ". The same command subsequently exited 0.",
      linked_files: linked.map((file) => repo ? linkedFileAt(repo, file) : file),
    }];
  });
  return [...newFacts, ...verifiedFixes];
}

function correctionProposal(context: ReflectionContext, row: Correction): Proposal | null {
  if (!row.bot_id || !BotIdSchema.safeParse(row.bot_id).success || !refId.safeParse(row.correction_id).success) return null;
  const repositories = context.repositories?.(row.bot_id);
  if (context.repositories && !repositories) return null;
  const repo = repositories?.resolve(row.scope_repo) ?? (repositories ? undefined : repoIdSchema.safeParse(row.scope_repo).data);
  if (row.scope_repo && !repo) return null;
  const slug = repoSlugSchema.safeParse(row.scope_repo);
  return makeProposal(context, { bot_id: row.bot_id, canonical_repo_id: repo ?? null, repo_slug: slug.success && !repoIdSchema.safeParse(row.scope_repo).success
    ? slug.data : null }, row.note?.trim() || row.quoted_text, { source_episodes: [], correction_id: row.correction_id,
    source_chat_id: row.chat_id, source_turn_id: row.turn_id ?? undefined });
}

function episodeProposal(context: ReflectionContext, row: EpisodeRow): Proposal | null {
  const scope = readEpisodeScope(row);
  if (scope?.source !== "transcript" || !allowedRepository(context, scope.bot_id, scope.canonical_repo_id)
    || !refId.safeParse(row.episode_id).success) return null;
  const corrections = z.array(z.string()).safeParse(parseJson(row.user_corrections_json));
  const correction = corrections.success ? corrections.data.find((value) => !!value.trim() && !mentionsProtectedTarget(value)) : undefined;
  if (!correction) return null;
  const slug = repoSlugSchema.safeParse(row.repo_slug);
  return makeProposal(context, { bot_id: scope.bot_id, canonical_repo_id: scope.canonical_repo_id,
    repo_slug: slug.success ? slug.data : null }, correction, { source_episodes: [row.episode_id] });
}

function parseJson(value: string | null): unknown {
  try { return value === null ? null : JSON.parse(value); } catch { return null; }
}

function makeProposal(context: ReflectionContext, scope: RepoScope, raw: string,
  evidence: Pick<Proposal, "source_episodes" | "correction_id" | "source_chat_id" | "source_turn_id">): Proposal | null {
  if (mentionsProtectedTarget(raw)) return null;
  const summary = normalized(redactText(raw, context.secrets)).slice(0, 1500);
  return summary ? proposalSchema.parse({ source: "reflection", ...scope, summary, fingerprint: fingerprint(scope, summary), ...evidence }) : null;
}

const proposalKey = (fingerprint: string) => "reflection_proposal:" + fingerprint;
const dailyKey = (time: number) => "reflection_daily_proposals:" + (time - time % DAY);
const rejectionCounter = "reflection_unreported_rejections";
type ProposalState = "pending" | "approved" | "rejected";
type ProposalRow = { item_id: string; bot_id: string; payload_json: string; status: string; created_at: number; updated_at: number };
type ProposalLedger = { item_id: string; state: ProposalState };

function countEvent(db: Database, key: string, time: number): void {
  db.run(`INSERT INTO reflection_cursors(cursor_key, last_rowid, last_run_at) VALUES (?, 1, ?)
    ON CONFLICT(cursor_key) DO UPDATE SET last_rowid = last_rowid + 1, last_run_at = excluded.last_run_at`, key, time);
}

function readProposalLedger(db: Database, proposal: Proposal): ProposalLedger | null {
  return db.query<ProposalLedger>(`SELECT json_extract(meta_json, '$.item_id') AS item_id,
    json_extract(meta_json, '$.state') AS state FROM reflection_cursors WHERE cursor_key = ?`).get(proposalKey(proposal.fingerprint));
}

function writeProposalLedger(db: Database, proposal: Proposal, itemId: string, state: ProposalState, time: number): void {
  db.run(`INSERT INTO reflection_cursors(cursor_key, last_run_at, meta_json) VALUES (?, ?, ?)
    ON CONFLICT(cursor_key) DO UPDATE SET last_run_at = excluded.last_run_at, meta_json = excluded.meta_json`,
    proposalKey(proposal.fingerprint), time, JSON.stringify({ item_id: itemId, state }));
}

function saveRejection(db: Database, proposal: Proposal, reason: string | null, time: number): void {
  db.run(`INSERT INTO evolution_rejections(fingerprint, bot_id, kind, reason, cooldown_until, created_at)
    VALUES (?, ?, 'skill_proposal', ?, ?, ?) ON CONFLICT(fingerprint) DO UPDATE SET reason = excluded.reason,
      cooldown_until = excluded.cooldown_until, created_at = excluded.created_at
    WHERE excluded.created_at >= evolution_rejections.created_at`,
  proposal.fingerprint, proposal.bot_id, reason, time + cooldown, time);
}

function parseProposal(row: ProposalRow): Proposal | undefined {
  const parsed = proposalSchema.safeParse(parseJson(row.payload_json));
  if (!parsed.success) return undefined;
  const proposal = parsed.data;
  return row.bot_id === proposal.bot_id && proposal.fingerprint === fingerprint(proposal, proposal.summary)
    && !mentionsProtectedTarget(proposal.summary) ? proposal : undefined;
}

function initializeProposalLedger(db: Database, now: number, secrets?: readonly string[]): void {
  const key = "reflection_proposal_ledger_initialized";
  if (db.query("SELECT 1 FROM reflection_cursors WHERE cursor_key = ?").get(key)) return;
  // Import existing Level B proposals once when upgrading an existing database.
  const legacy = db.query<ProposalRow>(`SELECT i.*, c.bot_id FROM bot_items i JOIN chats c USING(chat_id)
    WHERE i.kind = 'skill_proposal' AND i.item_id GLOB 'reflection-*' ORDER BY i.created_at, i.rowid`).all();
  for (const row of legacy) {
    const proposal = parseProposal(row);
    if (!proposal || !z.string().uuid().safeParse(row.item_id.slice("reflection-".length)).success) continue;
    const state = row.status === "canceled" ? "rejected" : row.status === "done" ? "approved" : "pending";
    countEvent(db, dailyKey(row.created_at), row.created_at);
    writeProposalLedger(db, proposal, row.item_id, state, row.updated_at);
    if (state === "rejected") {
      const { rejection_reason, note, choice } = JSON.parse(row.payload_json);
      const reason = [rejection_reason, note, choice].find((value) => typeof value === "string");
      saveRejection(db, proposal, reason === undefined ? null : redactText(reason.slice(0, 1000), secrets), row.updated_at);
    }
  }
  db.run("INSERT INTO reflection_cursors(cursor_key, last_run_at) VALUES (?, ?)", key, now);
}

function pendingProposal(db: Database, itemId: string, version: number): Proposal | undefined {
  const row = db.query<ProposalRow>(`SELECT i.*, c.bot_id FROM bot_items i JOIN chats c USING(chat_id)
    WHERE i.item_id = ? AND i.version = ? AND i.kind = 'skill_proposal' AND i.status IN ('needs_you','waiting')`).get(itemId, version);
  const proposal = row && parseProposal(row);
  if (!proposal) return undefined;
  const entry = readProposalLedger(db, proposal);
  return entry?.item_id === itemId && entry.state === "pending" ? proposal : undefined;
}

export function updatePendingReflectionProposal(context: Pick<MemoryContext, "db" | "secrets">, input: {
  readonly itemId: string; readonly version: number; readonly status: "waiting" | "canceled";
  readonly payload: Record<string, unknown>; readonly reason?: string;
}): boolean {
  const { db } = context;
  return db.transaction(() => {
    const now = Date.now();
    initializeProposalLedger(db, now, context.secrets);
    const proposal = pendingProposal(db, input.itemId, input.version);
    if (!proposal) return false;
    const updated = db.query<{ updated_at: number }>(`UPDATE bot_items SET status = ?, payload_json = ?, version = version + 1,
      updated_at = max(?, updated_at + 1) WHERE item_id = ? AND version = ? RETURNING updated_at`)
      .get(input.status, JSON.stringify(input.payload), now, input.itemId, input.version);
    if (!updated) return false;
    if (input.status === "canceled") {
      writeProposalLedger(db, proposal, input.itemId, "rejected", updated.updated_at);
      saveRejection(db, proposal, input.reason === undefined ? null : redactText(input.reason, context.secrets), updated.updated_at);
      countEvent(db, rejectionCounter, updated.updated_at);
    }
    return true;
  }).immediate();
}

function recordProposal(db: Database, proposal: Proposal, now: number, remaining: number): "queued" | "skipped" | "limited" {
  const entry = readProposalLedger(db, proposal);
  if (db.query("SELECT 1 FROM evolution_rejections WHERE fingerprint = ? AND cooldown_until > ?").get(proposal.fingerprint, now)
    || (entry && entry.state !== "rejected")) return "skipped";
  if (remaining <= 0) return "limited";
  const chatId = proposal.bot_id === "main" ? "default" : proposal.bot_id + ":home";
  db.run(`INSERT OR IGNORE INTO chats(chat_id, bot_id, channel, created_at, updated_at)
    VALUES (?, ?, 'herdr_local', ?, ?)`, chatId, proposal.bot_id, now, now);
  if (!db.query("SELECT 1 FROM chats WHERE chat_id = ? AND bot_id = ?").get(chatId, proposal.bot_id)) throw new Error("Invalid proposal Home Chat owner");
  const itemId = "reflection-" + randomUUID();
  const payload = { ...proposal, proposal_id: itemId, target: "workflow memory", diff: "+ " + markdown(proposal.summary) };
  db.run(`INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, mail_state, created_at, updated_at)
    VALUES (?, ?, 'skill_proposal', 'needs_you', ?, ?, 'owed', ?, ?)`,
    itemId, chatId, "工作流规则提案 · " + proposal.summary.slice(0, 96), JSON.stringify(payload), now, now);
  writeProposalLedger(db, proposal, itemId, "pending", now);
  countEvent(db, dailyKey(now), now);
  return "queued";
}

export interface ReflectionReport {
  readonly episodes: number;
  readonly corrections: number;
  readonly rejections: number;
  readonly memory_changes: number;
  readonly memory_changes_by_bot: readonly { readonly bot_id: string; readonly count: number }[];
  readonly proposals: number;
  readonly commit: string | null;
}

export function runReflection(context: ReflectionContext,
  options: { readonly now?: number; readonly batchSize?: number; readonly dailyLimit?: number } = {}): ReflectionReport {
  const now = z.number().int().nonnegative().safe().parse(options.now ?? Date.now());
  const size = z.number().int().min(1).max(500).parse(options.batchSize ?? 50);
  const cap = z.number().int().min(1).max(100).parse(options.dailyLimit ?? 2);
  const { db } = context;
  const { value, commit } = commitMemoryChanges(context, "memory: reflect on verified execution", () => {
    initializeProposalLedger(db, now, context.secrets);
    const rejections = db.query<{ last_rowid: number }>("DELETE FROM reflection_cursors WHERE cursor_key = ? RETURNING last_rowid")
      .get(rejectionCounter)?.last_rowid ?? 0;
    const from = readCursor(db, "episodes");
    const episodes = readEpisodes(db, from, size);
    const changesByBot = new Map<string, number>();
    let memoryChanges = 0;
    for (const fact of episodes.flatMap((row) => verifiedFacts(context, row))) {
      const change = upsertMemoryItem(db, fact, { now });
      if (change.operation === "NOOP") continue;
      const bot = fact.bot_id ?? "main";
      changesByBot.set(bot, (changesByBot.get(bot) ?? 0) + 1);
      memoryChanges++;
    }
    advance(db, "episodes", from, episodes.at(-1)?.rowid ?? from, now);

    const used = db.query<{ last_rowid: number }>("SELECT last_rowid FROM reflection_cursors WHERE cursor_key = ?")
      .get(dailyKey(now))?.last_rowid ?? 0;
    let proposals = 0;
    const consume = <T extends { readonly rowid: number }>(key: Stream, rows: (after: number) => readonly T[], make: (row: T) => Proposal | null) => {
      const cursor = readCursor(db, key);
      let through = cursor;
      let consumed = 0;
      for (const row of rows(cursor)) {
        const proposal = make(row);
        const result = proposal && recordProposal(db, proposal, now, cap - used - proposals);
        if (result === "limited") break;
        proposals += Number(result === "queued");
        through = row.rowid;
        consumed++;
      }
      advance(db, key, cursor, through, now);
      return consumed;
    };
    const corrections = consume("corrections", (after) => db.query<Correction>(`
      SELECT r.rowid, r.correction_id, r.chat_id, r.turn_id, r.quoted_text, r.note, c.bot_id, c.scope_repo
      FROM chat_corrections r LEFT JOIN chats c USING(chat_id) WHERE r.rowid > ? ORDER BY r.rowid LIMIT ?`).all(after, size),
    (row) => correctionProposal(context, row));
    consume("episode_proposals", (after) => readEpisodes(db, after, size), (row) => episodeProposal(context, row));
    return { dirty: memoryChanges > 0, value: { episodes: episodes.length, corrections, rejections, memory_changes: memoryChanges,
      memory_changes_by_bot: Array.from(changesByBot, ([bot_id, count]) => ({ bot_id, count })), proposals } };
  });
  return { ...value, commit };
}

export function applyReflectionProposal(context: ReflectionContext,
  input: { readonly itemId: string; readonly version: number }): void {
  const { db } = context;
  commitMemoryChanges(context, "memory: adopt workflow proposal", () => {
    const now = Date.now();
    initializeProposalLedger(db, now, context.secrets);
    const proposal = pendingProposal(db, input.itemId, input.version);
    if (!proposal) throw new Error("Proposal is no longer pending");
    if (!allowedRepository(context, proposal.bot_id, proposal.canonical_repo_id)) {
      throw new Error("Invalid workflow proposal");
    }
    if (proposal.correction_id && !db.query("SELECT 1 FROM chat_corrections WHERE correction_id = ? AND chat_id = ?")
      .get(proposal.correction_id, proposal.source_chat_id ?? "")) throw new Error("Source correction is no longer available");
    if (proposal.source_episodes.some((id) => !db.query("SELECT 1 FROM episodes WHERE episode_id = ? AND deleted_at IS NULL").get(id))) {
      throw new Error("Source episode is no longer available");
    }
    const item = upsertMemoryItem(db, { bot_id: proposal.bot_id, canonical_repo_id: proposal.canonical_repo_id, repo_slug: proposal.repo_slug,
      scope: "bot_private", kind: "workflow", verified_level: "unverified", title: "Approved workflow: " + proposal.summary.slice(0, 180),
      content_md: markdown(proposal.summary), evidence_episodes: proposal.source_episodes });
    db.run("UPDATE bot_items SET status = 'done', mail_state = 'sent', version = version + 1, updated_at = max(?, updated_at + 1) WHERE item_id = ?",
      now, input.itemId);
    writeProposalLedger(db, proposal, input.itemId, "approved", now);
    return { dirty: item.operation !== "NOOP", value: undefined };
  });
}
