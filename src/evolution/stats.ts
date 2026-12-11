import type { Database } from "bun:sqlite";
import { ensureEvolutionTables } from "./evaluator.ts";

export interface BlockerCount {
  readonly tag: string;
  readonly count: number;
}

export interface CategoryEvolutionStats {
  readonly category: string;
  readonly totalRuns: number;
  readonly independentCompletionRate: number;
  readonly avgHumanInterventions: number;
  readonly firstPassAcceptanceRate: number;
}

export interface EvolutionStatsReport {
  readonly totalRuns: number;
  readonly independentCompletionRate: number;
  readonly avgHumanInterventions: number;
  readonly firstPassAcceptanceRate: number;
  readonly topBlockers: readonly BlockerCount[];
  readonly byCategory: readonly CategoryEvolutionStats[];
}

interface RawRunRow {
  readonly category: string;
  readonly autonomous: number;
  readonly oracle_passed: number;
  readonly first_pass: number;
  readonly human_interventions: number;
  readonly blocker_tag: string | null;
}

function summarizeGroup(rows: readonly RawRunRow[]) {
  const totalRuns = rows.length;
  if (totalRuns === 0) {
    return {
      totalRuns: 0,
      independentCompletionRate: 0,
      avgHumanInterventions: 0,
      firstPassAcceptanceRate: 0,
    };
  }
  let independentSuccesses = 0;
  let totalInterventions = 0;
  let firstPassSuccesses = 0;

  for (const row of rows) {
    if (row.autonomous === 1 && row.oracle_passed === 1 && row.human_interventions === 0) {
      independentSuccesses += 1;
    }
    totalInterventions += row.human_interventions;
    if (row.first_pass === 1 && row.oracle_passed === 1) {
      firstPassSuccesses += 1;
    }
  }

  return {
    totalRuns,
    independentCompletionRate: independentSuccesses / totalRuns,
    avgHumanInterventions: totalInterventions / totalRuns,
    firstPassAcceptanceRate: firstPassSuccesses / totalRuns,
  };
}

/**
 * Computes Stage 5 evolution coverage & autonomy telemetry across runs:
 * independent completion rate, average human interventions, first-pass acceptance rate, and top 5 blockers.
 */
export function computeEvolutionStats(
  db: Database,
  options?: { readonly repoScope?: string; readonly sinceMs?: number },
): EvolutionStatsReport {
  ensureEvolutionTables(db);
  const since = options?.sinceMs ?? 0;

  const rows = options?.repoScope
    ? db
        .query<RawRunRow>(
          `SELECT category, autonomous, oracle_passed, first_pass, human_interventions, blocker_tag
           FROM evolution_runs WHERE repo_scope = ? AND created_at >= ?`,
        )
        .all(options.repoScope, since)
    : db
        .query<RawRunRow>(
          `SELECT category, autonomous, oracle_passed, first_pass, human_interventions, blocker_tag
           FROM evolution_runs WHERE created_at >= ?`,
        )
        .all(since);

  const overall = summarizeGroup(rows);

  const blockerCounts = new Map<string, number>();
  const byCategoryMap = new Map<string, RawRunRow[]>();
  for (const row of rows) {
    if (row.blocker_tag && row.blocker_tag.trim().length > 0) {
      blockerCounts.set(row.blocker_tag, (blockerCounts.get(row.blocker_tag) ?? 0) + 1);
    }
    const list = byCategoryMap.get(row.category);
    if (list) list.push(row);
    else byCategoryMap.set(row.category, [row]);
  }

  const topBlockers: BlockerCount[] = Array.from(blockerCounts.entries())
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : a.tag.localeCompare(b.tag)))
    .slice(0, 5);

  const byCategory: CategoryEvolutionStats[] = Array.from(byCategoryMap.entries())
    .map(([category, group]) => ({ category, ...summarizeGroup(group) }))
    .sort((a, b) => b.totalRuns - a.totalRuns || a.category.localeCompare(b.category));

  return {
    ...overall,
    topBlockers,
    byCategory,
  };
}

export interface SummaryPendingItem {
  readonly item_id: string;
  readonly kind: string;
  readonly status: string;
  readonly title: string;
  readonly payload: Record<string, unknown>;
  readonly updated_at: number;
}

export interface SummaryEpisodeDigest {
  readonly episode_id: string;
  readonly repo_slug: string | null;
  readonly title: string;
  readonly verified_level: string;
  readonly summary_md: string;
  readonly pitfalls_md: string | null;
  readonly created_at: number;
}

export interface SummaryChatDigest {
  readonly chat_id: string;
  readonly channel: string;
  readonly scope_repo: string | null;
  readonly updated_at: number;
}

export interface BotSummaryReport {
  readonly episodes_count: number;
  readonly active_skills_count: number;
  readonly pending_items: readonly SummaryPendingItem[];
  readonly recent_episodes: readonly SummaryEpisodeDigest[];
  readonly recent_chats: readonly SummaryChatDigest[];
  readonly stats: EvolutionStatsReport;
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function buildBotSummary(
  db: Database,
  options?: { readonly repoScope?: string },
): BotSummaryReport {
  const stats = computeEvolutionStats(db, { repoScope: options?.repoScope });
  const epCountRow = db
    .query<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM episodes WHERE deleted_at IS NULL")
    .get();
  const skillCountRow = db
    .query<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM skills_registry WHERE status = 'active'")
    .get();

  const rawItems = db
    .query<{
      item_id: string;
      kind: string;
      status: string;
      title: string;
      payload_json: string;
      updated_at: number;
    }>(
      `SELECT item_id, kind, status, title, payload_json, updated_at
       FROM bot_items
       WHERE status IN ('needs_you', 'working')
       ORDER BY CASE status WHEN 'needs_you' THEN 0 ELSE 1 END, updated_at DESC
       LIMIT 10`,
    )
    .all();

  const pending_items: SummaryPendingItem[] = rawItems.map((row) => ({
    item_id: row.item_id,
    kind: row.kind,
    status: row.status,
    title: row.title,
    payload: safeParseJsonObject(row.payload_json),
    updated_at: row.updated_at,
  }));

  const recent_episodes = db
    .query<SummaryEpisodeDigest>(
      `SELECT episode_id, repo_slug, title, verified_level, summary_md, pitfalls_md, created_at
       FROM episodes
       WHERE deleted_at IS NULL
       ORDER BY created_at DESC
       LIMIT 5`,
    )
    .all();

  const recent_chats = db
    .query<SummaryChatDigest>(
      `SELECT chat_id, channel, scope_repo, updated_at
       FROM chats
       ORDER BY updated_at DESC
       LIMIT 5`,
    )
    .all();

  return {
    episodes_count: epCountRow?.cnt ?? 0,
    active_skills_count: skillCountRow?.cnt ?? 0,
    pending_items,
    recent_episodes,
    recent_chats,
    stats,
  };
}
