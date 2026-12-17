import type { Database } from "bun:sqlite";
import { z } from "zod";
import { episodeScopesCte, memoryTokens, type EpisodeRow } from "../core/db.ts";
import { BotIdSchema } from "../core/bot-registry.ts";
import { memoryIndexPath, repoKnowledgePath } from "./compiler.ts";
import { DAY, refreshItemEvidence, rememberRecall, repoIdSchema, verifiedWeight, type MemoryItem } from "./memory-items.ts";

export { forgetEpisode as forget } from "./distiller.ts";

export interface MemoryAccess {
  readonly botId: string;
  readonly repoIds?: ReadonlySet<string>;
}
const optionsSchema = z.object({
  query: z.string().max(2048).default(""),
  repoSlug: z.string().min(1).max(512).optional(),
  canonicalRepoId: repoIdSchema.optional(),
  limit: z.number().int().min(1).max(500).default(20),
  now: z.number().safe().int().nonnegative().default(Date.now),
  onlyRepo: z.boolean().default(false),
  pitfallsOnly: z.boolean().default(false),
  trackRecall: z.boolean().default(false),
});
export type MemorySearchOptions = Readonly<z.input<typeof optionsSchema>>;
export interface MemoryHit extends EpisodeRow {
  readonly score: number;
  readonly memory_item_id?: string;
}

// Numbered bindings work on both strict and legacy Bun SQLite connections.
const repoGate = "(?2 IS NULL OR canonical IN (SELECT value FROM json_each(?2)))";
const repoMatches = "((?3 IS NOT NULL AND e.canonical = ?3) OR (?3 IS NULL AND e.repo_slug = ?4))";
const repoFilter = "(?3 IS NULL AND ?4 IS NULL) OR " + repoMatches;
const confidence = "CASE verified_level WHEN 'verified' THEN 1.5 WHEN 'pitfall' THEN 1.3 ELSE 0.5 END";

// Episodes predate scoped memory. Keep legacy entries visible to the unrestricted local owner only.
const visibleEpisodes = episodeScopesCte + ","
  + " visible_episodes AS (SELECT * FROM episode_scopes e WHERE deleted_at IS NULL AND (?5 = 0 OR " + repoFilter + ") AND "
  + " ((memory_scope = 'bot_private' AND owner = ?1 AND (canonical IS NULL OR " + repoGate + "))"
  + " OR (memory_scope = 'repo_shared' AND canonical IS NOT NULL AND " + repoGate + ")"
  + " OR (memory_scope IS NULL AND ?1 = 'main' AND ?2 IS NULL))"
  + " AND (?6 = 0 OR verified_level = 'pitfall' OR coalesce(pitfalls_md, '') <> '' OR coalesce(user_corrections_json, '[]') <> '[]'))";

const episodeRank = "(CASE WHEN " + repoMatches + " THEN 1.6 ELSE 1 END) * (" + confidence + ") * "
  + "pow(2.0, -max(0, ?7 - created_at) / " + (30 * DAY) + ".0)";

function matching(terms: readonly string[], text: string): number {
  const indexed = new Set(memoryTokens(text, true));
  return terms.reduce((score, token) => score + (indexed.has(token) ? token.startsWith("p") ? 6 : 1 : 0), 0);
}

function itemHit(item: MemoryItem, terms: readonly string[], currentRepo: string | undefined, slug: string | undefined, now: number): MemoryHit | null {
  const matched = matching(terms, item.title + " " + item.content_md);
  if (terms.length && matched === 0) return null;
  const longLived = item.pinned === 1 || item.kind === "arch_invariant" || item.kind === "preference";
  const decay = longLived ? 1 : 2 ** (-Math.max(0, now - item.updated_at) / ((item.kind === "pitfall" ? 30 : 90) * DAY));
  const local = currentRepo ? item.canonical_repo_id === currentRepo : slug !== undefined && item.repo_slug === slug;
  return {
    episode_id: item.item_id, memory_item_id: item.item_id, host_id: "local", space_id: null, repo_slug: item.repo_slug,
    harness: "memory", title: item.title, goal: "", verified_level: item.verified_level, summary_md: item.content_md,
    pitfalls_md: item.kind === "pitfall" ? item.content_md : null, user_corrections_json: null, git_commits_json: null,
    md_path: item.status !== "active" || (item.scope === "bot_private" && item.canonical_repo_id !== null) ? "items/" + item.item_id + ".json"
      : item.scope === "user_global" ? "USER.md" : item.scope === "repo_shared"
        ? repoKnowledgePath(item.canonical_repo_id!) : memoryIndexPath(item.bot_id),
    deleted_at: null, created_at: item.created_at,
    score: (terms.length ? matched / terms.length : 1) * (local ? 1.6 : 1) * decay
      * verifiedWeight[item.verified_level] * (item.status === "stale" ? 0.25 : 1),
  };
}

export function searchMemory(db: Database, options: MemorySearchOptions = {}, access: MemoryAccess = { botId: "main" }): readonly MemoryHit[] {
  if (db.inTransaction) return search(db, options, access);
  const transaction = db.transaction(() => search(db, options, access));
  return options.trackRecall ? transaction.immediate() : transaction();
}

function search(db: Database, options: MemorySearchOptions, access: MemoryAccess): readonly MemoryHit[] {
  const { query, repoSlug, canonicalRepoId, limit, now, onlyRepo, pitfallsOnly, trackRecall } = optionsSchema.parse(options);
  const terms = [...new Set(memoryTokens(query))].slice(0, 64);
  if (!terms.length && query.trim()) return [];
  const repoIds = access.repoIds ?? (access.botId === "main" ? undefined : []);
  const args = [BotIdSchema.parse(access.botId), repoIds === undefined ? null : JSON.stringify([...repoIds]),
    canonicalRepoId ?? null, repoSlug ?? null, Number(onlyRepo), Number(pitfallsOnly)];
  const episodeArgs = [...args, now, limit];
  const match = terms.map((term) => '"' + term + '"').join(" OR ");
  const exact = terms.filter((term) => term.startsWith("p"));
  const exactScore = exact.map((_, index) => "CASE WHEN instr(' ' || f.title || ' ' || f.summary_md || ' ' || coalesce(f.pitfalls_md, '')"
    + " || ' ' || f.user_corrections_text || ' ', ' ' || ?" + (10 + index) + " || ' ') > 0 THEN 6 ELSE 0 END").join(" + ");
  const episodes = match ? db.query<MemoryHit>("WITH " + visibleEpisodes + " SELECT e.*, (0.1 "
    + "+ min(1.0, -bm25(episodes_fts, 0.0, 0.3, 4.0, 1.0, 2.0, 6.0))" + (exactScore ? " + " + exactScore : "")
    + ") / " + terms.length + ".0 * " + episodeRank + " AS score FROM episodes_fts f JOIN visible_episodes e USING(episode_id)"
    + " WHERE episodes_fts MATCH ?9 ORDER BY score DESC, created_at DESC, episode_id LIMIT ?8")
    .all(...episodeArgs, match, ...exact) : db.query<MemoryHit>("WITH " + visibleEpisodes + " SELECT e.*, " + episodeRank
      + " AS score FROM visible_episodes e ORDER BY score DESC, created_at DESC, episode_id LIMIT ?8").all(...episodeArgs);
  const items = db.query<MemoryItem>("WITH scoped AS (SELECT *, canonical_repo_id AS canonical FROM memory_items WHERE status IN ('active','stale'))"
    + " SELECT e.* FROM scoped e WHERE ((scope = 'bot_private' AND bot_id = ?1 AND (canonical IS NULL OR " + repoGate + "))"
    + " OR (scope = 'repo_shared' AND canonical IS NOT NULL AND " + repoGate + ") OR (scope = 'user_global' AND kind = 'preference'))"
    + " AND (scope = 'user_global' OR ?5 = 0 OR " + repoFilter + ") AND (?6 = 0 OR kind = 'pitfall')").all(...args)
    .map((item) => refreshItemEvidence(db, item))
    .flatMap((item) => item.status === "forgotten" ? [] : itemHit(item, terms, canonicalRepoId, repoSlug, now) ?? []);
  const hits = [...episodes, ...items].sort((a, b) => b.score - a.score || b.created_at - a.created_at
    || (a.episode_id < b.episode_id ? -1 : Number(a.episode_id > b.episode_id))).slice(0, limit);
  if (trackRecall) rememberRecall(db, hits.flatMap((hit) => hit.memory_item_id ? [hit.memory_item_id] : []), now);
  return hits;
}
