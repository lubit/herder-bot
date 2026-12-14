import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ChatRecord, ChatTurnRecord } from "../chat/contracts.ts";
import type { SkillRegistryRow } from "../evolution/proposer.ts";
import { computeEvolutionStats } from "../evolution/stats.ts";
import type { RunStatus } from "../worker/run-contracts.ts";
import { SqliteRunStore, type RunSnapshotView } from "../worker/run-store.ts";
import type { BotConfig } from "./config.ts";
import type { EpisodeRow } from "./db.ts";
import { redactText, type JsonValue } from "./redact.ts";

type JsonObject = Readonly<Record<string, JsonValue>>;
type Status = "working" | "waiting" | "needs_you" | "done" | "canceled";
type Kind = "task" | "approval" | "skill_proposal" | "promotion_gate";
type Action = "approve" | "defer" | "start" | "close" | "cancel";

type ItemRow = Readonly<{
  rowid: number; item_id: string; chat_id: string | null; kind: Kind; status: Status;
  title: string; payload_json: string; version: number; created_at: number; updated_at: number;
}>;

export interface OrcaItem {
  readonly itemId: string;
  readonly shortId: string;
  readonly chatId: string | null;
  readonly kind: Kind | "worker";
  readonly status: Status;
  readonly title: string;
  readonly workId: string | null;
  readonly terminalId: string | null;
  readonly payload: JsonObject;
  readonly choices: readonly string[];
  readonly proposal: JsonObject | null;
  readonly version: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

function freezeTree<T extends object>(value: T): Readonly<T> {
  for (const child of Object.values(value)) {
    if (child && typeof child === "object") freezeTree(child);
  }
  return Object.freeze(value);
}

function asObject(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function parseObject(json: string | null): JsonObject {
  return json ? asObject(JSON.parse(json)) ?? {} : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function truncate(value: string, length: number): string {
  if (value.length <= length) return value;
  return value.slice(0, length - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…";
}

function oneLine(value: string): string {
  return truncate(value.replace(/[\s\p{Cc}]+/gu, " ").trim(), 80);
}

function containedPath(root: string, path: string): string | null {
  const absolute = resolve(root, path);
  const tail = relative(root, absolute);
  return !tail || tail === ".." || tail.startsWith(".." + sep) || isAbsolute(tail) ? null : absolute;
}

function readDocument(root: string, path: string | null): string | undefined {
  if (!path || !containedPath(root, path)) return undefined;
  try {
    const canonical = join(realpathSync(root), relative(root, path));
    if (!lstatSync(root).isDirectory() || realpathSync(path) !== canonical) return undefined;
    const expected = lstatSync(path);
    if (!expected.isFile()) return undefined;
    const fd = openSync(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (info.dev !== expected.dev || info.ino !== expected.ino || info.size > 1024 * 1024 || realpathSync(path) !== canonical) return undefined;
      const buffer = Buffer.alloc(info.size + 1);
      const read = readSync(fd, buffer, 0, buffer.length, 0);
      return read === info.size ? buffer.toString("utf8", 0, read).trim() : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function readBotMetadata(config: BotConfig, botId: string, botDir: string) {
  const toml = readDocument(config.configDir, join(botDir, "bot.toml"));
  let metadata: JsonObject | null = null;
  if (toml) {
    try { metadata = asObject(Bun.TOML.parse(toml)); } catch { /* Fall back to SOUL.md. */ }
  }
  const soul = readDocument(config.configDir, join(botDir, "SOUL.md")) ?? "";
  const [first = "", second = ""] = soul.split(/\r?\n[ \t]*\r?\n/u);
  const heading = /^#{1,6}[ \t]+([^\r\n]+)(?:\r?\n)?/u.exec(first);
  const name = text(metadata?.name) ?? text(heading?.[1]) ?? (botId === "main" ? "Herdr Bot" : botId);
  const description = text(metadata?.description) ?? (heading ? first.slice(heading[0].length) || second : first);
  const secrets = config.bot.dlp.secrets;
  return Object.freeze({ botId, botDir, name: oneLine(redactText(name, secrets)), description: redactText(description, secrets).replace(/\s+/gu, " ").trim() });
}

export function discoverBots(config: BotConfig) {
  const directory = join(config.configDir, "bots");
  const entries = lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(directory, { withFileTypes: true }) : [];
  const ids = entries.filter((entry) => entry.isDirectory() && entry.name !== "main"
    && /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,63}$/u.test(entry.name)).map((entry) => entry.name).sort();
  return Object.freeze([readBotMetadata(config, "main", config.botDir), ...ids.map((id) => readBotMetadata(config, id, join(directory, id)))]);
}

function toItem(row: ItemRow): OrcaItem {
  const payload = parseObject(row.payload_json);
  const { choices, proposal, ...fields } = payload;
  return freezeTree({
    itemId: row.item_id, shortId: "#" + row.rowid, chatId: row.chat_id, kind: row.kind, status: row.status,
    title: row.title, workId: text(payload.work_id), terminalId: text(payload.terminal_id) ?? text(payload.terminal),
    payload, choices: Array.isArray(choices) ? choices.filter((choice): choice is string => typeof choice === "string") : [],
    proposal: asObject(proposal) ?? (row.kind === "skill_proposal" || row.kind === "promotion_gate" ? fields : null),
    version: row.version, createdAt: row.created_at, updatedAt: row.updated_at,
  });
}

export interface CreateOrcaItemInput {
  readonly title: string;
  readonly itemId?: string;
  readonly chatId?: string;
  readonly kind?: Kind;
  readonly status?: Status;
  readonly payload?: JsonObject;
  readonly now?: number;
}

export function createOrcaItem(db: Database, input: CreateOrcaItemInput): OrcaItem {
  const title = input.title.trim();
  if (!title) throw new Error("Item title is required");
  const now = input.now ?? Date.now();
  const row = db.query<ItemRow>(
    "INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, created_at, updated_at) "
      + "VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING rowid, *",
  ).get(input.itemId ?? randomUUID(), input.chatId ?? null, input.kind ?? "task", input.status ?? "waiting", title,
    JSON.stringify(input.payload ?? {}), now, now)!;
  return toItem(row);
}

function transition(row: ItemRow, action: Action): Status | undefined {
  if (row.status === "done" || row.status === "canceled") return undefined;
  switch (action) {
    case "approve": return row.status === "needs_you" ? (row.kind === "task" ? "working" : "done") : undefined;
    case "start": return row.status === "waiting" ? "working" : undefined;
    case "defer": return row.status === "working" || row.status === "needs_you" ? "waiting" : undefined;
    case "close": return "done";
    case "cancel": return "canceled";
  }
}

export function actOnOrcaItem(db: Database, input: Readonly<{
  itemId: string; action: Action; choice?: string; expectedVersion?: number;
}>): OrcaItem {
  const row = db.query<ItemRow>("SELECT rowid, * FROM bot_items WHERE item_id = ?").get(input.itemId);
  if (!row) throw new Error("Item not found: " + input.itemId);
  const expected = input.expectedVersion ?? row.version;
  if (row.version !== expected) throw new Error("Item version changed: " + input.itemId);
  const status = transition(row, input.action);
  if (!status) throw new Error("Invalid item transition from " + row.status + ": " + input.action);
  const { choices, payload } = toItem(row);
  if (input.choice !== undefined && choices.length && !choices.includes(input.choice)) throw new Error("Invalid item choice");
  const updated = db.query<ItemRow>(
    "UPDATE bot_items SET status = ?, payload_json = ?, version = version + 1, updated_at = ? "
      + "WHERE item_id = ? AND version = ? AND status = ? RETURNING rowid, *",
  ).get(status, input.choice === undefined ? row.payload_json : JSON.stringify({ ...payload, choice: input.choice }),
    Date.now(), row.item_id, expected, row.status);
  if (!updated) throw new Error("Item version changed: " + input.itemId);
  return toItem(updated);
}

type WorkRow = Readonly<{
  rowid: number; work_id: string; source: string; external_id: string; run_id: string; terminal_id: string | null;
  human_kept: number; current: number; created_at: number; closed_at: number | null;
  chat_id: string | null; fingerprint_json: string | null; close_status: string | null; last_activity_at: number | null;
}>;

function readWorkers(db: Database, items: readonly OrcaItem[], now: number) {
  const hasAttempts = db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'bot_worker_attempts'").get();
  const attempts = hasAttempts ? "a.chat_id, a.fingerprint_json, a.close_status, a.last_activity_at FROM bot_work w LEFT JOIN bot_worker_attempts a USING (work_id)"
    : "NULL AS chat_id, NULL AS fingerprint_json, NULL AS close_status, NULL AS last_activity_at FROM bot_work w";
  const rows = db.query<WorkRow>("SELECT w.rowid, w.*, " + attempts
    + " WHERE (w.current = 1 AND w.closed_at IS NULL) OR w.closed_at >= ? ORDER BY w.created_at DESC, w.rowid DESC").all(now - 86_400_000);
  const byWork = new Map(items.toReversed().map((item) => [item.workId ?? item.itemId, item]));
  const byTerminal = new Map(items.toReversed().filter((item) => !item.workId && item.terminalId).map((item) => [item.terminalId, item]));
  return rows.map((row) => {
    const terminalItem = byTerminal.get(row.terminal_id);
    const linked = byWork.get(row.work_id) ?? (!row.chat_id || row.chat_id === terminalItem?.chatId ? terminalItem : undefined);
    const active = row.current === 1 && row.closed_at === null;
    const worker = Object.freeze({
      workId: row.work_id, title: linked?.title ?? row.external_id, branch: "bot/" + row.run_id,
      agent: text(parseObject(row.fingerprint_json).expected_app) ?? row.source,
      terminalId: row.terminal_id, status: active ? "working" : row.close_status ?? "closed",
      humanKept: row.human_kept === 1, createdAt: row.created_at,
    });
    return { worker, active, chatId: row.chat_id ?? linked?.chatId ?? null, linkedItemId: linked?.itemId,
      rowid: row.rowid, updatedAt: row.closed_at ?? row.last_activity_at ?? row.created_at };
  });
}

type WorkerEntry = ReturnType<typeof readWorkers>[number];

function buildBoard(items: readonly OrcaItem[], workers: readonly WorkerEntry[], closedLimit: number) {
  const openWorkers = workers.filter((entry) => entry.active && !entry.linkedItemId).map((entry): OrcaItem => freezeTree({
    ...entry.worker, itemId: entry.worker.workId, shortId: "#W" + entry.rowid, chatId: entry.chatId,
    kind: "worker", status: "working", version: null, updatedAt: entry.updatedAt, choices: [], proposal: null,
    payload: { work_id: entry.worker.workId, terminal_id: entry.worker.terminalId },
  }));
  const allClosed = items.filter((item) => item.status === "done" || item.status === "canceled");
  return Object.freeze({
    needs_you: Object.freeze(items.filter((item) => item.status === "needs_you")),
    in_progress: Object.freeze([...items.filter((item) => item.status === "working"), ...openWorkers]
      .sort((a, b) => b.updatedAt - a.updatedAt)),
    planned: Object.freeze(items.filter((item) => item.status === "waiting")),
    closed: Object.freeze(allClosed.slice(0, closedLimit)), remainingClosedCount: Math.max(0, allClosed.length - closedLimit),
  });
}

type ThreadRow = Pick<ChatRecord, "chat_id" | "channel" | "updated_at" | "scope_repo">
  & Pick<ChatTurnRecord, "reply_md" | "user_text" | "status">;

function readThreads(db: Database, secrets: readonly string[]) {
  return db.query<ThreadRow>(
    "SELECT c.chat_id, c.channel, c.updated_at, c.scope_repo, t.reply_md, t.user_text, t.status "
      + "FROM chats c LEFT JOIN chat_turns t ON t.rowid = (SELECT rowid FROM chat_turns WHERE chat_id = c.chat_id AND turn_kind = 'user' ORDER BY rowid DESC LIMIT 1) "
      + "WHERE c.archived_at IS NULL ORDER BY c.updated_at DESC, c.chat_id",
  ).all().map((row) => Object.freeze({
    chatId: row.chat_id, channel: row.channel, repoSlug: row.scope_repo, updatedAt: row.updated_at, lastTurnStatus: row.status,
    summary: oneLine(redactText(text(row.reply_md) ?? row.user_text ?? "", secrets)),
  }));
}

type Thread = ReturnType<typeof readThreads>[number];
type Bot = ReturnType<typeof readBotMetadata>;

function buildBotTree(bot: Bot, threads: readonly Thread[], items: readonly OrcaItem[], workers: readonly WorkerEntry[],
  board: ReturnType<typeof buildBoard>, secrets: readonly string[]) {
  const chatId = bot.botId === "main" ? "default" : bot.botId + ":home";
  const isHome = (thread: Thread) => thread.chatId === chatId || (chatId === "default" && thread.chatId === "main");
  const needsYouCount = board.needs_you.length;
  const workingCount = board.in_progress.length;
  const subtitle = threads.find((thread) => thread.summary)?.summary
    ?? oneLine(redactText(items[0]?.title ?? workers[0]?.worker.title ?? bot.description, secrets));
  return Object.freeze({
    ...bot, needsYouCount, workingCount, badgeCount: needsYouCount + workingCount, subtitle,
    homeChat: Object.freeze({ chatId, updatedAt: threads.find(isHome)?.updatedAt ?? 0, workers: Object.freeze(workers.map((entry) => entry.worker)) }),
    threads: Object.freeze(threads.filter((thread) => !isHome(thread))),
  });
}

type ActiveSkill = Readonly<{
  skillSlug: string; version: number; repoScope: string; artifactKind: SkillRegistryRow["artifact_kind"]; level: 1 | 2 | 3 | 4;
}>;

function readSkillsAndStats(db: Database) {
  const stats = freezeTree(computeEvolutionStats(db));
  const skills = Object.freeze(db.query<ActiveSkill>(
    "SELECT s.skill_slug AS skillSlug, s.version, s.repo_scope AS repoScope, s.artifact_kind AS artifactKind, "
      + "COALESCE(g.level, global.level, 1) AS level FROM skills_registry s "
      + "LEFT JOIN autonomy_grants g ON g.skill_slug = s.skill_slug AND g.repo_scope = s.repo_scope AND g.active_version = s.version "
      + "LEFT JOIN autonomy_grants global ON global.skill_slug = s.skill_slug AND global.repo_scope = '*' AND global.active_version = s.version "
      + "WHERE s.status = 'active' ORDER BY level DESC, s.skill_slug, s.version DESC",
  ).all().map((skill) => Object.freeze(skill)));
  const episodes = Object.freeze(db.query<Readonly<{ total: number; verified: number; pitfall: number }>>(
    "SELECT COUNT(*) AS total, COUNT(CASE WHEN verified_level = 'verified' THEN 1 END) AS verified, "
      + "COUNT(CASE WHEN verified_level = 'pitfall' THEN 1 END) AS pitfall FROM episodes WHERE deleted_at IS NULL",
  ).get()!);
  return Object.freeze({ stats, skills, episodes });
}

function readTransparentFiles(db: Database, config: BotConfig, bot: Bot) {
  const secrets = config.bot.dlp.secrets;
  const preview = (root: string, path: string | null, fallback = "") => {
    const content = readDocument(root, path);
    return Object.freeze({ path, exists: content !== undefined, preview: truncate(redactText(content ?? fallback, secrets).trim(), 1200) });
  };
  const rows = db.query<Pick<EpisodeRow, "episode_id" | "md_path" | "title" | "summary_md" | "verified_level" | "created_at">>(
    "SELECT episode_id, md_path, title, summary_md, verified_level, created_at FROM episodes WHERE deleted_at IS NULL "
      + "ORDER BY created_at DESC, episode_id LIMIT 5",
  ).all();
  return Object.freeze({
    soul: preview(config.configDir, join(bot.botDir, "SOUL.md")),
    memory: preview(config.configDir, join(bot.botDir, "MEMORY.md")),
    user: preview(config.memoryDir, join(config.memoryDir, "USER.md")),
    episodes: Object.freeze(rows.map((row) => Object.freeze({
      episodeId: row.episode_id, title: oneLine(redactText(row.title, secrets)), verifiedLevel: row.verified_level, createdAt: row.created_at,
      ...preview(config.memoryDir, containedPath(config.memoryDir, row.md_path), row.summary_md),
    }))),
  });
}

export function buildOrcaBoardSnapshot(db: Database, config: BotConfig, options: Readonly<{
  botId?: string; closedLimit?: number; now?: number;
}> = {}) {
  const bots = discoverBots(config);
  const selected = bots.find((bot) => bot.botId === (options.botId ?? "main"));
  if (!selected) throw new Error("Unknown Bot: " + options.botId);
  const limit = options.closedLimit ?? 5;
  const closedLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 5;
  const secrets = config.bot.dlp.secrets;
  const botIds = new Set(bots.map((bot) => bot.botId));
  // Chat IDs predate multiple Bots. Only known prefixes establish ownership.
  const owner = (chatId: string | null) => {
    const prefix = chatId?.split(":", 1)[0];
    return prefix && chatId?.includes(":") && botIds.has(prefix) ? prefix : "main";
  };

  return db.transaction(() => {
    const skillsAndStats = readSkillsAndStats(db);
    const items = db.query<ItemRow>("SELECT rowid, * FROM bot_items ORDER BY updated_at DESC, rowid DESC").all().map(toItem);
    const workers = readWorkers(db, items, options.now ?? Date.now());
    const threadsByBot = Map.groupBy(readThreads(db, secrets), (thread) => owner(thread.chatId));
    const itemsByBot = Map.groupBy(items, (item) => owner(item.chatId));
    const workersByBot = Map.groupBy(workers, (entry) => owner(entry.chatId));
    const views = bots.map((bot) => {
      const botItems = itemsByBot.get(bot.botId) ?? [];
      const botWorkers = workersByBot.get(bot.botId) ?? [];
      const board = buildBoard(botItems, botWorkers, closedLimit);
      return { board, tree: buildBotTree(bot, threadsByBot.get(bot.botId) ?? [], botItems, botWorkers, board, secrets) };
    });
    return Object.freeze({
      bots: Object.freeze(views.map(({ tree }) => tree)), board: views.find(({ tree }) => tree.botId === selected.botId)!.board,
      skillsAndStats, transparentFiles: readTransparentFiles(db, config, selected),
    });
  })();
}

export function readRuns(
  db: Database,
  botId = "main",
  options: Readonly<{
    readonly status?: RunStatus;
    readonly openOnly?: boolean;
    readonly limit?: number;
    readonly secrets?: readonly string[];
  }> = {},
): readonly RunSnapshotView[] {
  const hasRuns = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_runs'").get();
  if (!hasRuns) return Object.freeze([]);
  return new SqliteRunStore(db, { secrets: options.secrets }).readRunSnapshots({
    botId,
    status: options.status,
    openOnly: options.openOnly,
    limit: options.limit,
  });
}
