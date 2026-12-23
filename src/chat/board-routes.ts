import type { Database } from "bun:sqlite";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { redactJson, redactText, type JsonValue } from "../core/redact.ts";
import { adoptCandidate, type AutonomyGrantRow } from "../evolution/autonomy.ts";
import { applyReflectionProposal, updatePendingReflectionProposal, type ReflectionContext } from "../evolution/reflection.ts";
import type { SkillRegistryRow } from "../evolution/proposer.ts";
import { computeEvolutionStats, type EvolutionStatsReport } from "../evolution/stats.ts";
import type { ModelCatalog } from "./brain.ts";
import type { ChatStore } from "./contracts.ts";
import type { HerdrLocalChannelAdapter } from "./channel.ts";

export const OrcaItemActionSchema = z.object({
  item_id: z.string().min(1),
  action: z.enum(["approve", "adopt", "start", "defer", "close", "cancel"]),
  expected_version: z.number().int().positive().optional(),
  choice: z.string().max(200).optional(),
  note: z.string().max(1000).optional(),
});

export type OrcaItemActionRequest = z.infer<typeof OrcaItemActionSchema>;

export interface OrcaBoardItem {
  readonly item_id: string;
  readonly short_id: string;
  readonly version: number;
  readonly kind: string;
  readonly status: string;
  readonly title: string;
  readonly terminal_id: string | null;
  readonly chat_id: string | null;
  readonly payload: Record<string, unknown>;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface BoardRoutesContext {
  readonly db?: Database;
  readonly store: ChatStore;
  readonly localAdapter: HerdrLocalChannelAdapter;
  readonly botDir?: string;
  readonly memoryDir?: string;
  readonly secrets?: readonly string[];
  readonly reflectionRepositories?: ReflectionContext["repositories"];
}

interface BotDescriptor {
  readonly id: string;
  readonly name: string;
}

interface ThreadRuntime {
  readonly terminal_id: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly term_status: "running" | "starting" | "stopped" | "failed" | null;
}

function threadRuntime(row?: ThreadRuntime): ThreadRuntime {
  return {
    terminal_id: row?.term_status === "running" ? row.terminal_id : null,
    provider: row?.provider ?? null,
    model: row?.model ?? null,
    term_status: row?.term_status ?? null,
  };
}

function safeJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function readRegularFileText(filePath: string): string | null {
  try {
    const st = lstatSync(filePath, { throwIfNoEntry: false });
    if (!st || !st.isFile()) return null;
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function readDocPreview(
  filePath: string,
  secrets?: readonly string[],
): { readonly path: string; readonly exists: boolean; readonly preview: string } {
  const raw = readRegularFileText(filePath);
  if (raw === null) return { path: filePath, exists: false, preview: "" };
  const clean = redactText(raw.trim(), secrets);
  return {
    path: filePath,
    exists: true,
    preview: clean.length > 1200 ? `${clean.slice(0, 1200)}...` : clean,
  };
}

function readBotName(dirPath: string, fallback: string, secrets?: readonly string[]): string {
  const toml = readRegularFileText(join(dirPath, "bot.toml"));
  if (toml) {
    const m = /^\s*name\s*=\s*["']([^"'\r\n]+)["']/m.exec(toml);
    if (m?.[1]?.trim()) return redactText(m[1].trim(), secrets);
  }
  const soul = readRegularFileText(join(dirPath, "SOUL.md"));
  if (soul) {
    const h = /^\s*#\s+(.+)$/m.exec(soul);
    if (h?.[1]?.trim() && h[1].trim().toLowerCase() !== "soul") {
      return redactText(h[1].trim(), secrets);
    }
  }
  return fallback;
}

function discoverBots(botDir: string, secrets?: readonly string[]): readonly BotDescriptor[] {
  const mainName = readBotName(botDir, "Herdr Bot", secrets);
  const bots: BotDescriptor[] = [{ id: "main", name: mainName }];
  const botsRoot = dirname(botDir);
  try {
    const rootStat = lstatSync(botsRoot, { throwIfNoEntry: false });
    if (!rootStat || !rootStat.isDirectory()) return bots;
    const entries = readdirSync(botsRoot).sort((a, b) => a.localeCompare(b));
    for (const name of entries) {
      if (name === "main" || name.startsWith(".")) continue;
      const full = join(botsRoot, name);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st || !st.isDirectory()) continue;
      bots.push({ id: name, name: readBotName(full, name, secrets) });
    }
  } catch { /* ignore unreadable bots root */ }
  return bots;
}

function resolveBotIdForChat(chatId: string | null, botIds: ReadonlySet<string>): string {
  if (!chatId) return "main";
  const colon = chatId.indexOf(":");
  if (colon > 0) {
    const prefix = chatId.slice(0, colon);
    if (botIds.has(prefix)) return prefix;
  }
  return "main";
}

function resolveDocDirs(ctx: BoardRoutesContext): { botDir: string; memoryDir: string } {
  const defaultBase = join(homedir(), ".config", "herdr-core");
  const memoryDir = ctx.memoryDir ?? join(defaultBase, "memory");
  const botDir = ctx.botDir ?? join(dirname(memoryDir), "bots", "main");
  return { botDir, memoryDir };
}

function emptyStats(): EvolutionStatsReport {
  return {
    totalRuns: 0, independentCompletionRate: 0, avgHumanInterventions: 0,
    firstPassAcceptanceRate: 0, topBlockers: [], byCategory: [],
  };
}

export function buildOrcaBoardPayload(
  ctx: BoardRoutesContext,
  options?: { readonly repoScope?: string; readonly closedLimit?: number; readonly modelConfig?: ModelCatalog },
): Record<string, unknown> {
  const { botDir, memoryDir } = resolveDocDirs(ctx);
  const secrets = ctx.secrets ?? [];
  const files = {
    soul: readDocPreview(join(botDir, "SOUL.md"), secrets),
    memory: readDocPreview(join(botDir, "MEMORY.md"), secrets),
    user: readDocPreview(join(memoryDir, "USER.md"), secrets),
  };
  const closedLimit = Math.max(1, Math.min(200, options?.closedLimit ?? 5));
  const discovered = discoverBots(botDir, secrets);
  const botIdSet = new Set(discovered.map((b) => b.id));

  if (!ctx.db) {
    return {
      ok: true,
      model_config: options?.modelConfig,
      bots: discovered.map((b) => ({
        id: b.id, name: b.name, status: "idle", needs_you_count: 0, working_count: 0, badge_count: 0,
        summary_line: "0 记忆 · 0 技能",
        home_chat: {
          chat_id: b.id === "main" ? "default" : `${b.id}:home`, title: "Home Chat", updated_at: Date.now(), workers: [],
          ...threadRuntime(),
        },
        threads: [],
      })),
      board: { needs_you: [], in_progress: [], planned: [], closed: [], remaining_closed: 0 },
      skills: [],
      episodes_summary: { total: 0, verified: 0, pitfall: 0, unverified: 0 },
      recent_episodes: [],
      files,
      stats: emptyStats(),
    };
  }

  const db = ctx.db;
  const stats = computeEvolutionStats(db, { repoScope: options?.repoScope });

  const rawItems = db
    .query<{
      rowid: number; item_id: string; chat_id: string | null; kind: string; status: string;
      title: string; payload_json: string; version: number; created_at: number; updated_at: number;
    }>(
      `SELECT rowid, item_id, chat_id, kind, status, title, payload_json, version, created_at, updated_at
       FROM bot_items ORDER BY updated_at DESC`,
    )
    .all();

  const needsYou: OrcaBoardItem[] = [];
  const inProgress: OrcaBoardItem[] = [];
  const planned: OrcaBoardItem[] = [];
  const allClosed: OrcaBoardItem[] = [];

  for (const row of rawItems) {
    const rawPayload = safeJsonObject(row.payload_json);
    const cleanPayload = redactJson(rawPayload as JsonValue, secrets) as Record<string, unknown>;
    const term = cleanPayload.terminal_id ?? cleanPayload.terminal;
    const item: OrcaBoardItem = {
      item_id: row.item_id,
      short_id: `#${row.rowid}`,
      version: row.version,
      kind: row.kind,
      status: row.status,
      title: redactText(row.title, secrets),
      terminal_id: typeof term === "string" && term.length > 0 ? term : null,
      chat_id: row.chat_id,
      payload: cleanPayload,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
    if (row.status === "needs_you") needsYou.push(item);
    else if (row.status === "working") inProgress.push(item);
    else if (row.status === "waiting") planned.push(item);
    else allClosed.push(item);
  }

  const closed = allClosed.slice(0, closedLimit);
  const remainingClosed = Math.max(0, allClosed.length - closed.length);

  const rawWorkers = db
    .query<{
      work_id: string; run_id: string; terminal_id: string | null; human_kept: number; created_at: number; agent: string;
      chat_id: string | null; repo_path: string | null; close_status: string | null;
      reply_identity: string | null; item_title: string | null; item_status: string | null;
    }>(
      `SELECT w.work_id, w.run_id, w.terminal_id, w.human_kept, w.created_at,
              CASE WHEN json_type(i.payload_json, '$.agent') = 'text'
                   THEN COALESCE(NULLIF(json_extract(i.payload_json, '$.agent'), ''), w.source)
                   ELSE w.source END AS agent,
              COALESCE(a.chat_id, i.chat_id) AS chat_id, a.repo_path, a.close_status, a.reply_identity,
              i.title AS item_title, i.status AS item_status
       FROM bot_work w LEFT JOIN bot_worker_attempts a USING(work_id)
       LEFT JOIN bot_items i ON i.item_id = w.work_id
       WHERE w.current = 1 AND w.closed_at IS NULL ORDER BY w.created_at DESC LIMIT 12`,
    )
    .all();

  const workers = rawWorkers.map((w) => ({
    work_id: w.work_id,
    chat_id: w.chat_id,
    terminal_id: w.terminal_id,
    agent: w.agent,
    title: w.item_title ? redactText(w.item_title, secrets) : w.terminal_id ? `worker-${w.terminal_id}` : w.work_id,
    repo: w.repo_path === null ? null : redactText(basename(w.repo_path), secrets),
    repo_path: w.repo_path === null ? null : redactText(w.repo_path, secrets),
    branch: w.run_id ? `bot/${w.run_id}` : null,
    status: w.close_status ?? (w.reply_identity ? w.item_status ?? "done" : "working"),
    close_status: w.close_status,
    human_kept: w.human_kept,
    created_at: w.created_at,
  }));

  const rawChats = db
    .query<{
      chat_id: string; channel: string; scope_repo: string | null; updated_at: number;
      title: string | null; bot_id: string | null; last_user_text: string | null; last_turn_status: string | null;
      archived_at: number | null;
    } & ThreadRuntime>(
      `SELECT c.chat_id, c.channel, c.scope_repo, c.title, c.updated_at, c.archived_at,
              s.bot_id, s.terminal_id, s.provider, s.model, s.status AS term_status,
              t.user_text AS last_user_text, t.status AS last_turn_status
       FROM chats c LEFT JOIN bot_thread_sessions s USING(chat_id)
       LEFT JOIN chat_turns t ON t.rowid = (SELECT rowid FROM chat_turns WHERE chat_id = c.chat_id ORDER BY rowid DESC LIMIT 1)
       ORDER BY c.updated_at DESC, c.chat_id`,
    )
    .all();
  const owners = new Map(rawChats.map((row) => [row.chat_id, row.bot_id ?? resolveBotIdForChat(row.chat_id, botIdSet)]));
  const owner = (chatId: string | null) => (chatId && owners.get(chatId)) || resolveBotIdForChat(chatId, botIdSet);

  const skillRows = db.query<SkillRegistryRow>("SELECT * FROM skills_registry ORDER BY created_at DESC LIMIT 30").all();
  const grantRows = db.query<AutonomyGrantRow>("SELECT * FROM autonomy_grants ORDER BY updated_at DESC").all();
  const grantMap = new Map<string, AutonomyGrantRow>();
  for (const g of grantRows) grantMap.set(`${g.skill_slug}::${g.repo_scope}`, g);

  const skills = skillRows.map((sk) => {
    const grant = grantMap.get(`${sk.skill_slug}::${sk.repo_scope}`) ?? grantMap.get(`${sk.skill_slug}::*`);
    return {
      skill_slug: sk.skill_slug, version: sk.version, artifact_kind: sk.artifact_kind,
      repo_scope: sk.repo_scope, status: sk.status, level: grant?.level ?? 1,
      total_runs: grant?.total_runs ?? 0, consecutive_clean_passes: grant?.consecutive_clean_passes ?? 0,
      created_at: sk.created_at,
    };
  });

  const epCounts = db
    .query<{ verified_level: string; cnt: number }>(
      "SELECT verified_level, COUNT(*) AS cnt FROM episodes WHERE deleted_at IS NULL GROUP BY verified_level",
    )
    .all();
  const summaryMap = { verified: 0, pitfall: 0, unverified: 0 };
  for (const row of epCounts) {
    if (row.verified_level === "verified") summaryMap.verified = row.cnt;
    else if (row.verified_level === "pitfall") summaryMap.pitfall = row.cnt;
    else summaryMap.unverified = row.cnt;
  }
  const totalEpisodes = summaryMap.verified + summaryMap.pitfall + summaryMap.unverified;

  const recentEpisodes = db
    .query<{
      episode_id: string; repo_slug: string | null; title: string; verified_level: string;
      summary_md: string; pitfalls_md: string | null; created_at: number;
    }>(
      `SELECT episode_id, repo_slug, title, verified_level, summary_md, pitfalls_md, created_at
       FROM episodes WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 8`,
    )
    .all()
    .map((ep) => ({
      ...ep,
      title: redactText(ep.title, secrets),
      summary_md: redactText(ep.summary_md, secrets),
      pitfalls_md: ep.pitfalls_md === null ? null : redactText(ep.pitfalls_md, secrets),
    }));

  const activeSkillsCount = skills.filter((s) => s.status === "active").length;

  const bots = discovered.map((bot) => {
    const isMain = bot.id === "main";
    const defaultHomeId = isMain ? "default" : `${bot.id}:home`;
    const botChats = rawChats.filter((c) => owner(c.chat_id) === bot.id);
    const homeRow = botChats.find((c) => c.chat_id === defaultHomeId) ?? (isMain ? botChats.find((c) => c.chat_id === "main") : undefined);
    const threads = botChats
      .filter((c) => c.archived_at === null && c.chat_id !== defaultHomeId && !(isMain && c.chat_id === "main"))
      .slice(0, 8)
      .map((c) => {
        const cleanText = redactText((c.last_user_text ?? "").replace(/\s+/g, " ").trim(), secrets);
        const title = c.title ?? (cleanText.length > 0
          ? (cleanText.length > 36 ? `${cleanText.slice(0, 36)}...` : cleanText)
          : c.scope_repo ? `#${c.scope_repo}` : c.chat_id);
        return {
          chat_id: c.chat_id, title: redactText(title, secrets), channel: c.channel,
          scope_repo: c.scope_repo, updated_at: c.updated_at, last_turn_status: c.last_turn_status,
          ...threadRuntime(c),
        };
      });

    const botWorkers = workers.filter((w) => owner(w.chat_id) === bot.id);
    const botNeedsYou = needsYou.filter((i) => owner(i.chat_id) === bot.id);
    const botInProgress = inProgress.filter((i) => owner(i.chat_id) === bot.id);
    const wipTerms = new Set(botInProgress.map((i) => i.terminal_id).filter(Boolean));
    const extraWorkers = botWorkers.filter((w) => w.status === "working" && (!w.terminal_id || !wipTerms.has(w.terminal_id))).length;
    const workingCount = botInProgress.length + extraWorkers;
    const status = botNeedsYou.length > 0 ? "needs_you" : workingCount > 0 ? "working" : "idle";
    const summaryLine = botNeedsYou.length > 0
      ? `${botNeedsYou.length} needs you`
      : workingCount > 0
        ? `${workingCount} working`
        : `${totalEpisodes} 记忆 · ${activeSkillsCount} 技能`;

    return {
      id: bot.id, name: bot.name, status,
      needs_you_count: botNeedsYou.length, working_count: workingCount,
      badge_count: botNeedsYou.length + botInProgress.length, summary_line: summaryLine,
      home_chat: {
        chat_id: homeRow?.chat_id ?? defaultHomeId,
        title: homeRow?.title ? redactText(homeRow.title, secrets) : "Home Chat",
        updated_at: homeRow?.updated_at ?? Date.now(),
        workers: botWorkers,
        ...threadRuntime(homeRow),
      },
      threads,
    };
  });

  return {
    ok: true,
    model_config: options?.modelConfig,
    bots,
    board: { needs_you: needsYou, in_progress: inProgress, planned, closed, remaining_closed: remainingClosed },
    skills,
    episodes_summary: { total: totalEpisodes, ...summaryMap },
    recent_episodes: recentEpisodes,
    files,
    stats,
  };
}

const ProposalPayloadSchema = z.object({
  skill_slug: z.string().min(1),
  version: z.number().int().positive(),
  repo_scope: z.string().min(1).default("*"),
});

export function performOrcaItemAction(
  ctx: BoardRoutesContext,
  input: OrcaItemActionRequest,
): {
  readonly statusCode: number;
  readonly body: Record<string, unknown>;
  readonly notification?: { readonly chatId: string; readonly message: string };
} {
  if (!ctx.db) return { statusCode: 404, body: { ok: false, error: "database_unavailable" } };
  const db = ctx.db;
  const row = db
    .query<{
      rowid: number; item_id: string; chat_id: string | null; kind: string; status: string;
      title: string; payload_json: string; version: number;
    }>("SELECT rowid, item_id, chat_id, kind, status, title, payload_json, version FROM bot_items WHERE item_id = ?")
    .get(input.item_id);

  if (!row) return { statusCode: 404, body: { ok: false, error: "item_not_found", item_id: input.item_id } };
  if (input.expected_version !== undefined && row.version !== input.expected_version) {
    return {
      statusCode: 409,
      body: { ok: false, error: "version_conflict", expected_version: input.expected_version, actual_version: row.version },
    };
  }

  const now = Date.now();
  const payload = safeJsonObject(row.payload_json);
  const reflected = row.kind === "skill_proposal" && payload.source === "reflection";
  const adoptedReflection = reflected && (input.action === "adopt" || input.action === "approve");
  if (reflected && !adoptedReflection && input.action !== "defer" && input.action !== "cancel") {
    return { statusCode: 409, body: { ok: false, error: "invalid_proposal_action" } };
  }
  let nextStatus: "working" | "waiting" | "done" | "canceled";

  if (adoptedReflection) {
    if (!ctx.memoryDir) return { statusCode: 503, body: { ok: false, error: "memory_unavailable" } };
    if (row.status !== "needs_you" && row.status !== "waiting") {
      return { statusCode: 409, body: { ok: false, error: "proposal_not_pending" } };
    }
    try {
      applyReflectionProposal({ db, memoryDir: ctx.memoryDir, secrets: ctx.secrets, repositories: ctx.reflectionRepositories },
        { itemId: row.item_id, version: row.version });
    } catch (error) {
      return { statusCode: 400, body: { ok: false, error: "adopt_failed", message: redactText(String(error), ctx.secrets) } };
    }
    nextStatus = "done";
  } else if (row.kind === "skill_proposal" && (input.action === "adopt" || input.action === "approve")) {
    const parsed = ProposalPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      return { statusCode: 400, body: { ok: false, error: "invalid_proposal_payload" } };
    }
    if (ctx.memoryDir) {
      try {
        adoptCandidate(
          { db, memoryDir: ctx.memoryDir, secrets: ctx.secrets },
          { skillSlug: parsed.data.skill_slug, version: parsed.data.version, repoScope: parsed.data.repo_scope },
        );
      } catch (err) {
        return {
          statusCode: 400,
          body: { ok: false, error: "adopt_failed", message: err instanceof Error ? err.message : String(err) },
        };
      }
    }
    nextStatus = "done";
  } else if (input.action === "start") {
    nextStatus = "working";
  } else if (input.action === "approve") {
    nextStatus = row.kind === "task" ? "working" : "done";
  } else if (input.action === "adopt" || input.action === "close") {
    nextStatus = "done";
  } else if (input.action === "defer") {
    nextStatus = "waiting";
  } else {
    nextStatus = "canceled";
  }

  if (!adoptedReflection) {
    const nextPayload = { ...payload,
      ...(input.choice === undefined ? {} : { choice: redactText(input.choice, ctx.secrets) }),
      ...(input.note === undefined ? {} : { note: redactText(input.note, ctx.secrets) }),
      ...(row.kind === "skill_proposal" && nextStatus === "canceled" && (input.note ?? input.choice) !== undefined
        ? { rejection_reason: redactText((input.note ?? input.choice)!, ctx.secrets) } : {}),
    };
    const updated = reflected ? updatePendingReflectionProposal({ db, secrets: ctx.secrets }, {
      itemId: row.item_id, version: row.version, status: input.action === "cancel" ? "canceled" : "waiting",
      payload: nextPayload, reason: input.note ?? input.choice,
    }) : db.run(
      "UPDATE bot_items SET status = ?, payload_json = ?, version = version + 1, updated_at = max(?, updated_at + 1) WHERE item_id = ? AND version = ?",
      nextStatus, JSON.stringify(nextPayload), now, row.item_id, row.version,
    ).changes > 0;
    if (!updated) return { statusCode: 409, body: { ok: false, error: "version_conflict" } };
  }

  const nextVersion = row.version + 1;
  const chatId = row.chat_id ?? "default";
  ctx.store.ensureChat({ chat_id: chatId, channel: ctx.localAdapter.id });
  const ev = ctx.store.appendEvent({
    chat_id: chatId,
    kind: "board_item_updated",
    payload: {
      item_id: row.item_id, action: input.action, status: nextStatus, version: nextVersion,
      title: redactText(row.title, ctx.secrets),
      ...(input.choice ? { choice: redactText(input.choice, ctx.secrets) } : {}),
      ...(input.note ? { note: redactText(input.note, ctx.secrets) } : {}),
    },
  });
  void ctx.localAdapter.deliver({ channel: ctx.localAdapter.id, chat_id: chatId, event: ev });

  const message = [
    `[Herdr board] Item #${row.rowid} ${input.action} → ${nextStatus}: ${row.title}`,
    input.choice ? "Choice: " + input.choice : "",
    input.note ? "Note: " + input.note : "",
  ].filter(Boolean).join(" ");
  return {
    statusCode: 200,
    body: { ok: true, item_id: row.item_id, action: input.action, status: nextStatus, version: nextVersion, updated: true },
    ...(row.chat_id && input.action !== "start" ? { notification: { chatId: row.chat_id, message: redactText(message, ctx.secrets) } } : {}),
  };
}
