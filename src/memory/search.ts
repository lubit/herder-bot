import type { Database } from "bun:sqlite";
import { z } from "zod";
import { memoryTokens } from "../core/db.ts";
import type { EpisodeRow } from "../core/db.ts";

export { forgetEpisode as forget } from "./distiller.ts";

const optionsSchema = z.object({
  query: z.string().max(2048).default(""),
  repoSlug: z.string().min(1).max(512).optional(),
  limit: z.number().int().min(1).max(500).default(20),
  now: z.number().safe().int().nonnegative().default(Date.now),
});

const HALF_LIFE_MS = 30 * 86_400_000;
const boost = "(CASE WHEN e.repo_slug = ?1 THEN 1.6 ELSE 1.0 END) * pow(2.0, -max(0, ?2 - e.created_at) / "
  + HALF_LIFE_MS + ".0)";

export interface MemoryHit extends EpisodeRow {
  readonly score: number;
}

export function searchMemory(db: Database, options: z.input<typeof optionsSchema> = {}): readonly MemoryHit[] {
  const { query, repoSlug, limit, now } = optionsSchema.parse(options);
  const terms = [...new Set(memoryTokens(query))].slice(0, 64);
  if (!terms.length) {
    if (query.trim()) return [];
    return db.query<MemoryHit>(`SELECT e.*, ${boost} AS score FROM episodes e WHERE e.deleted_at IS NULL
      ORDER BY score DESC, e.created_at DESC, e.episode_id LIMIT ?3`).all(repoSlug ?? null, now, limit);
  }
  // Encoded symbols must match exactly. Other terms can match a subset of a natural-language question.
  const quote = (term: string) => '"' + term + '"';
  const exact = terms.filter((term) => term.startsWith("p")).map(quote);
  const keywords = terms.filter((term) => !term.startsWith("p")).map(quote);
  const lookup = db.query<MemoryHit>(`SELECT e.*, -bm25(episodes_fts, 0.0, 0.3, 4.0, 1.0, 2.0, 6.0) * ${boost} AS score
    FROM episodes_fts JOIN episodes e USING(episode_id)
    WHERE e.deleted_at IS NULL AND episodes_fts MATCH ?4
    ORDER BY score DESC, e.created_at DESC, e.episode_id LIMIT ?3`);
  const run = (expression: string) => lookup.all(repoSlug ?? null, now, limit, expression);
  if (!exact.length) return run(keywords.join(" OR "));
  const required = exact.join(" AND ");
  if (!keywords.length) return run(required);
  const preferred = run(required + " AND (" + keywords.join(" OR ") + ")");
  return preferred.length ? preferred : run(required);
}
