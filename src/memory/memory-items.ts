import type { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { BotIdSchema } from "../core/bot-registry.ts";
import { readEpisodeScope, type EpisodeRow } from "../core/db.ts";
import { canonicalRepoId } from "../core/repo-id.ts";

export const repoIdSchema = z.string().regex(/^[a-f0-9]{16}$/u);
export const repoSlugSchema = BotIdSchema;
const itemId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const epoch = z.number().int().safe().nonnegative();
const level = z.enum(["verified", "pitfall", "unverified"]);
const scope = z.enum(["bot_private", "repo_shared", "user_global"]);
const kind = z.enum(["preference", "arch_invariant", "pitfall", "decision", "workflow"]);
export const linkedFilePathSchema = z.string().min(1).max(1024).refine((path) => !/^[A-Za-z]:|[\\\x00-\x1f\x7f]/u.test(path)
  && !path.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git"));
const link = z.object({ path: linkedFilePathSchema, blob: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u).optional() });
const links = z.array(z.union([linkedFilePathSchema.transform((path) => ({ path, blob: undefined })), link])).max(128);
const evidence = z.array(itemId);
const validJson = <T extends z.ZodTypeAny>(schema: T) => z.string().refine((value) => {
  try { return schema.safeParse(JSON.parse(value)).success; } catch { return false; }
});

const identity = z.object({
  bot_id: BotIdSchema, scope, canonical_repo_id: repoIdSchema.nullable(), repo_slug: repoSlugSchema.nullable(), kind,
  title: z.string().trim().min(1).refine((text) => Array.from(text).length <= 256),
  content_md: z.string().trim().min(1).refine((text) => Array.from(text).length <= 8000),
  verified_level: level, pinned: z.union([z.literal(0), z.literal(1)]),
});
export const memoryItemSchema = identity.extend({
  item_id: itemId, status: z.enum(["active", "superseded", "stale", "archived", "forgotten"]),
  supersedes_id: itemId.nullable(), evidence_episodes_json: validJson(evidence), linked_files_json: validJson(links),
  recall_count: epoch, helpful_score: z.number().finite(), last_recalled_at: epoch.nullable(), created_at: epoch, updated_at: epoch,
});
export type MemoryItem = Readonly<z.infer<typeof memoryItemSchema>>;
export type LinkedFile = Readonly<z.infer<typeof link>>;
const inputSchema = identity.extend({
  bot_id: BotIdSchema.default("main"), canonical_repo_id: repoIdSchema.nullable().default(null),
  repo_slug: repoSlugSchema.nullable().default(null), pinned: z.union([z.literal(0), z.literal(1)]).default(0),
  item_id: itemId.optional(), supersedes_id: itemId.optional(), verified_level: level.default("unverified"),
  evidence_episodes: evidence.default([]), linked_files: links.default([]),
  operation: z.enum(["ADD", "UPDATE", "SUPERSEDE", "NOOP"]).optional(),
}).strict();
export type MemoryItemInput = Readonly<z.input<typeof inputSchema>>;
type Operation = NonNullable<MemoryItemInput["operation"]>;
const sameTitle = (title: string) => title.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
const unique = (values: readonly string[]) => [...new Set(values)].sort();
export const verifiedWeight = Object.freeze({ verified: 1.5, pitfall: 1.3, unverified: 0.5 });
export const DAY = 86_400_000;

export function getMemoryItem(db: Database, id: string): MemoryItem | null {
  return db.query<MemoryItem>("SELECT * FROM memory_items WHERE item_id = ?").get(itemId.parse(id));
}

export function memoryEvidence(item: MemoryItem): readonly string[] { return evidence.parse(JSON.parse(item.evidence_episodes_json)); }
export function memoryLinks(item: MemoryItem): readonly LinkedFile[] { return links.parse(JSON.parse(item.linked_files_json)); }

function supportsItem(item: MemoryItem, episode: Pick<EpisodeRow, "git_commits_json">): boolean {
  const binding = readEpisodeScope(episode);
  if (!binding) return item.bot_id === "main" && item.scope === "bot_private" && item.canonical_repo_id === null;
  if (item.scope === "repo_shared") return binding.scope === "repo_shared" && item.canonical_repo_id === binding.canonical_repo_id;
  return (binding.scope === "repo_shared" || item.bot_id === binding.bot_id)
    && (item.canonical_repo_id === binding.canonical_repo_id || item.scope === "user_global");
}

function liveEvidence(db: Database, item: MemoryItem) {
  return db.query<Pick<EpisodeRow, "episode_id" | "verified_level" | "git_commits_json">>(
    `SELECT e.episode_id, e.verified_level, e.git_commits_json FROM json_each(?) AS refs
    JOIN episodes e ON e.episode_id = refs.value WHERE e.deleted_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM forgotten_episodes f WHERE f.episode_id = e.episode_id)`)
    .all(item.evidence_episodes_json).filter((episode) => supportsItem(item, episode));
}

export function refreshItemEvidence(db: Database, item: MemoryItem, withdrawn?: ReadonlySet<string>): MemoryItem {
  const hasReferences = memoryEvidence(item).length > 0;
  if (!hasReferences && item.verified_level !== "verified") return item;
  const evidence = hasReferences ? liveEvidence(db, item).filter(({ episode_id }) => !withdrawn?.has(episode_id)) : [];
  const verified_level = item.verified_level !== "verified" || evidence.some((row) => row.verified_level === "verified")
    ? item.verified_level : item.kind === "pitfall" || evidence.some((row) => row.verified_level === "pitfall") ? "pitfall" : "unverified";
  return { ...item, verified_level, evidence_episodes_json: JSON.stringify(unique(evidence.map(({ episode_id }) => episode_id))),
    status: hasReferences && !evidence.length ? "forgotten" : item.status };
}

export function refreshEpisodeDependents(db: Database, ids: ReadonlySet<string>, options: {
  readonly withdraw?: boolean; readonly restoredItems?: ReadonlySet<string>;
} = {}): readonly MemoryItem[] {
  if (!ids.size) return [];
  const affected = db.query<MemoryItem>(`SELECT * FROM memory_items AS item WHERE EXISTS (
    SELECT 1 FROM json_each(item.evidence_episodes_json) AS refs JOIN json_each(?) AS changed ON refs.value = changed.value
  ) ORDER BY item_id`).all(JSON.stringify([...ids]));
  return persistEvidence(db, affected.filter(({ item_id }) => !options.restoredItems?.has(item_id)), options.withdraw ? ids : undefined);
}

export function reconcileItemEvidence(db: Database): readonly MemoryItem[] {
  const items = db.query<MemoryItem>(`SELECT * FROM memory_items WHERE verified_level = 'verified'
    OR (status <> 'forgotten' AND evidence_episodes_json <> '[]') ORDER BY item_id`).all();
  return persistEvidence(db, items);
}

function persistEvidence(db: Database, items: readonly MemoryItem[], withdrawn?: ReadonlySet<string>): readonly MemoryItem[] {
  const now = Date.now();
  return items.flatMap((item) => {
    const refreshed = refreshItemEvidence(db, item, withdrawn);
    if (refreshed.verified_level === item.verified_level && refreshed.status === item.status
      && refreshed.evidence_episodes_json === item.evidence_episodes_json) return [];
    storeMemoryItem(db, { ...refreshed, updated_at: now });
    return [item];
  });
}

export function storeMemoryItem(db: Database, unknownRow: MemoryItem): void {
  const row = memoryItemSchema.parse(unknownRow);
  if ((row.scope === "repo_shared" && !row.canonical_repo_id) || (row.scope === "user_global"
    && (row.kind !== "preference" || row.canonical_repo_id !== null || row.repo_slug !== null))) {
    throw new Error("Invalid memory scope");
  }
  db.run(
    `INSERT INTO memory_items(item_id, bot_id, scope, canonical_repo_id, repo_slug, kind, title, content_md, verified_level,
      status, supersedes_id, evidence_episodes_json, linked_files_json, pinned, recall_count, helpful_score, last_recalled_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(item_id) DO UPDATE SET repo_slug=excluded.repo_slug, title=excluded.title, content_md=excluded.content_md,
      verified_level=excluded.verified_level, status=excluded.status, supersedes_id=excluded.supersedes_id,
      evidence_episodes_json=excluded.evidence_episodes_json, linked_files_json=excluded.linked_files_json, pinned=excluded.pinned,
      recall_count=excluded.recall_count, helpful_score=excluded.helpful_score, last_recalled_at=excluded.last_recalled_at, updated_at=excluded.updated_at`,
    row.item_id, row.bot_id, row.scope, row.canonical_repo_id, row.repo_slug, row.kind, row.title, row.content_md, row.verified_level,
    row.status, row.supersedes_id, row.evidence_episodes_json, row.linked_files_json, row.pinned, row.recall_count, row.helpful_score,
    row.last_recalled_at, row.created_at, row.updated_at);
}

export function upsertMemoryItem(db: Database, input: MemoryItemInput,
  options: { readonly now?: number; readonly confirmedGlobal?: boolean } = {}): { readonly operation: Operation; readonly item: MemoryItem | null } {
  const { item_id, supersedes_id, operation, evidence_episodes, linked_files, ...value } = inputSchema.parse(input);
  const now = epoch.parse(options.now ?? Date.now());
  if (value.scope === "user_global" && !options.confirmedGlobal && operation !== "NOOP") throw new Error("Global preferences require confirmation");
  return db.transaction((): { readonly operation: Operation; readonly item: MemoryItem | null } => {
    const scoped = (row: MemoryItem) => row.scope === value.scope && row.kind === value.kind && row.canonical_repo_id === value.canonical_repo_id
      && (value.scope !== "bot_private" || row.bot_id === value.bot_id);
    const targetId = supersedes_id ?? item_id;
    const target = targetId ? getMemoryItem(db, targetId) : null;
    if (target && !scoped(target)) throw new Error("Memory item belongs to a different scope");
    const prior = target ?? db.query<MemoryItem>(`SELECT * FROM memory_items WHERE scope = ? AND canonical_repo_id IS ? AND kind = ?
      AND (scope <> 'bot_private' OR bot_id = ?) AND status IN ('active','stale') ORDER BY updated_at DESC, item_id`)
      .all(value.scope, value.canonical_repo_id, value.kind, value.bot_id).find((row) => sameTitle(row.title) === sameTitle(value.title));
    if (operation === "NOOP") return { operation, item: prior ?? null };
    if (targetId && !target && (supersedes_id || operation === "UPDATE" || operation === "SUPERSEDE")) throw new Error("Memory item not found");
    if (prior && prior.status !== "active" && prior.status !== "stale") throw new Error("Memory item is no longer current");
    const changed = prior && prior.content_md !== value.content_md;
    if (changed && verifiedWeight[value.verified_level] < verifiedWeight[prior.verified_level]) return { operation: "NOOP", item: prior };
    const replace = !!prior && (operation === "SUPERSEDE" || (!!changed && operation !== "UPDATE"));
    const update = replace ? undefined : prior;
    const previousVersion = changed ? undefined : prior;
    const allEvidence = unique([...(previousVersion ? memoryEvidence(previousVersion) : []), ...evidence_episodes]);
    const allLinks = [...new Map([...(previousVersion ? memoryLinks(previousVersion) : []), ...linked_files].map((entry) => [entry.path, entry])).values()]
      .sort((a, b) => a.path < b.path ? -1 : Number(a.path > b.path));
    const row: MemoryItem = { ...value, bot_id: update?.bot_id ?? value.bot_id, item_id: update?.item_id ?? (!prior && item_id ? item_id : "mem-" + randomUUID()),
      status: "active", supersedes_id: replace ? prior!.item_id : update?.supersedes_id ?? null,
      verified_level: prior && verifiedWeight[prior.verified_level] > verifiedWeight[value.verified_level] ? prior.verified_level : value.verified_level,
      pinned: prior?.pinned === 1 ? 1 : value.pinned, evidence_episodes_json: JSON.stringify(allEvidence), linked_files_json: JSON.stringify(allLinks),
      recall_count: update?.recall_count ?? 0, helpful_score: update?.helpful_score ?? 0, last_recalled_at: update?.last_recalled_at ?? null,
      created_at: update?.created_at ?? now, updated_at: now };
    // An incoming verification label cannot supersede a stronger item without live evidence.
    const next = refreshItemEvidence(db, row);
    if (changed && verifiedWeight[next.verified_level] < verifiedWeight[prior.verified_level]) return { operation: "NOOP", item: prior };
    if (prior && operation === "ADD" && changed) throw new Error("An active memory item already has this title");
    if (update && Object.entries(next).every(([key, val]) => key === "updated_at" || update[key as keyof MemoryItem] === val)) {
      return { operation: "NOOP", item: update };
    }
    if (replace) db.run("UPDATE memory_items SET status = 'superseded', updated_at = ? WHERE item_id = ?", now, prior!.item_id);
    storeMemoryItem(db, next);
    return { operation: replace ? "SUPERSEDE" : update ? "UPDATE" : "ADD", item: next };
  }).immediate();
}

export function setMemoryItemStatus(db: Database, id: string, status: "stale" | "archived" | "forgotten", now = Date.now()): boolean {
  const parsedStatus = z.enum(["stale", "archived", "forgotten"]).parse(status);
  return db.run(`UPDATE memory_items SET status = ?, updated_at = ? WHERE item_id = ? AND status <> ?
    AND (status IN ('active','stale') OR ? = 'forgotten') AND status <> 'forgotten'`,
    parsedStatus, epoch.parse(now), itemId.parse(id), parsedStatus, parsedStatus).changes > 0;
}

export function rememberRecall(db: Database, ids: readonly string[], now: number): void {
  if (ids.length) db.run(`UPDATE memory_items SET recall_count = recall_count + 1, last_recalled_at = max(coalesce(last_recalled_at, 0), ?)
    WHERE item_id IN (SELECT value FROM json_each(?)) AND status IN ('active','stale')`, now, JSON.stringify(ids));
}

function git(root: string, args: readonly string[]): string {
  return execFileSync("git", ["--no-optional-locks", "--literal-pathspecs", "-C", root, "-c", "core.fsmonitor=false", ...args], {
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2500,
  }).trimEnd();
}

export function linkedFileAt(repo: string, path: string): LinkedFile {
  const safe = linkedFilePathSchema.parse(path);
  const file = join(repo, safe);
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info || !info.isFile()) return { path: safe };
  const location = relative(realpathSync(repo), realpathSync(file));
  if (isAbsolute(location) || location === ".." || location.startsWith(".." + sep)) throw new Error("Linked file escaped the repository");
  return link.parse({ path: safe, blob: git(repo, ["hash-object", "--no-filters", "--", safe]) });
}

function changedFile(repo: string, file: LinkedFile, since: number): boolean {
  const current = linkedFileAt(repo, file.path);
  if (!current.blob || file.blob) return current.blob !== file.blob || current.blob === undefined;
  const revised = Number(git(repo, ["log", "-1", "--format=%ct", "--", file.path]));
  return revised > Math.floor(since / 1000) || !!git(repo, ["status", "--porcelain", "--", file.path]);
}

export function runMemoryGc(db: Database, options: {
  readonly now?: number; readonly archiveAfterDays?: number; readonly repositories?: ReadonlyMap<string, string>;
} = {}): { readonly archived: readonly string[]; readonly stale: readonly string[] } {
  const now = epoch.parse(options.now ?? Date.now());
  const maxAge = z.number().int().min(1).max(36_500).parse(options.archiveAfterDays ?? 90) * DAY;
  const repositories = new Map([...options.repositories ?? []].filter(([id, path]) => canonicalRepoId(path) === id));
  return db.transaction(() => {
    const stale = db.query<MemoryItem>(`SELECT * FROM memory_items WHERE status = 'active' AND canonical_repo_id IS NOT NULL
      AND linked_files_json <> '[]' ORDER BY item_id`).all().filter((row) => {
      const repo = repositories.get(row.canonical_repo_id!);
      return repo !== undefined && memoryLinks(row).some((file) => changedFile(repo, file, row.updated_at));
    }).map(({ item_id }) => item_id);
    const archived = db.query<{ item_id: string }>(`UPDATE memory_items SET status = 'archived', updated_at = ?
      WHERE status IN ('active','stale') AND pinned = 0 AND kind NOT IN ('arch_invariant','preference') AND helpful_score <= 0
      AND max(updated_at, coalesce(last_recalled_at, 0)) <= ? RETURNING item_id`).all(now, now - maxAge).map(({ item_id }) => item_id).sort();
    const marked = stale.filter((id) => setMemoryItemStatus(db, id, "stale", now));
    return { archived, stale: marked };
  }).immediate();
}
