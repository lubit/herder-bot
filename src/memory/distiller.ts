import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { indexEpisode, readEpisodeScope, saveEpisode } from "../core/db.ts";
import type { EpisodeRow } from "../core/db.ts";
import { redactText } from "../core/redact.ts";
import { compileMemory, memoryItemDocument, readMemoryItemDocument, redactMemoryMarkdown, truncateMemoryText, type MemoryFileEdit } from "./compiler.ts";
import { ensureMemoryRepo, gitHead, gitPaths, memoryPath, onlyPublishedIgnoreChanged, readMemoryFile as readFile,
  readPublishedRevision, stat, withMemoryLock, type MemoryGit } from "./git-publication.ts";
import { commitId, ensurePublishedBaseline, isPublication, publicationTrailer, publishMemoryWrite, reconcileMemoryWrite } from "./write-journal.ts";
import { memoryLinks, reconcileItemEvidence, refreshEpisodeDependents, refreshItemEvidence, runMemoryGc, storeMemoryItem, type MemoryItem } from "./memory-items.ts";

export interface MemoryContext {
  readonly db: Database;
  readonly memoryDir: string;
  readonly secrets?: readonly string[];
}

const episodeIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const repoSlugSchema = z.string().regex(/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,127}$/u);
const episodeSchema = z.object({
  episodeId: episodeIdSchema,
  hostId: z.string().min(1),
  spaceId: z.string().optional(),
  repoSlug: repoSlugSchema.optional(),
  harness: z.enum(["claude", "codex", "antigravity", "shell"]),
  title: z.string().min(1),
  goal: z.string(),
  summaryMd: z.string(),
  pitfallsMd: z.string().optional(),
  verifiedLevel: z.enum(["verified", "pitfall", "unverified"]),
  userCorrections: z.array(z.string()).readonly().optional(),
  gitCommits: z.array(z.string()).readonly().optional(),
  createdAt: z.number().int().min(0).max(Date.UTC(10000, 0, 1) - 1),
});
export type EpisodeInput = Readonly<z.input<typeof episodeSchema>>;

function cleanEpisode(context: MemoryContext, value: EpisodeInput): EpisodeRow {
  const item = episodeSchema.parse(value);
  const clean = (text: string) => redactText(text, context.secrets);
  const slug = repoSlugSchema.safeParse(item.repoSlug === undefined ? undefined : clean(item.repoSlug));
  return {
    episode_id: item.episodeId,
    host_id: clean(item.hostId), space_id: item.spaceId === undefined ? null : clean(item.spaceId),
    repo_slug: slug.success ? slug.data : null, harness: item.harness, title: clean(item.title), goal: clean(item.goal),
    summary_md: clean(item.summaryMd), pitfalls_md: item.pitfallsMd === undefined ? null : clean(item.pitfallsMd),
    verified_level: item.verifiedLevel, user_corrections_json: JSON.stringify(item.userCorrections?.map(clean) ?? []),
    git_commits_json: JSON.stringify(item.gitCommits?.map(clean) ?? []),
    md_path: "episodes/" + new Date(item.createdAt).toISOString().slice(0, 7) + "/" + item.episodeId + ".md",
    deleted_at: null, created_at: item.createdAt,
  };
}

const metadataStart = "<!-- herdr-bot-episode ";
const safeMarkdown = (text: string) => text.replace(/<!-- herdr-bot-/g, "&lt;!-- herdr-bot-");
const list = (json: string | null) => z.array(z.string()).parse(JSON.parse(json ?? "[]"));

function episodeDocument(row: EpisodeRow): string {
  const { title, goal, summary_md, pitfalls_md, user_corrections_json, git_commits_json } = row;
  const bullets = (values: readonly string[]) => values.map((text) => "- " + text).join("\n");
  const corrections = bullets(list(user_corrections_json));
  const commits = bullets(list(git_commits_json));
  const sections = ["# " + title, "Verification: " + row.verified_level + " · " + new Date(row.created_at).toISOString(),
    "## Goal\n\n" + goal, "## Summary\n\n" + summary_md,
    ...(pitfalls_md ? ["## Pitfalls\n\n" + pitfalls_md] : []),
    ...(corrections ? ["## User corrections\n\n" + corrections] : []), ...(commits ? ["## Git evidence\n\n" + commits] : [])];
  const json = JSON.stringify(row).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  return metadataStart + json + " -->\n\n" + safeMarkdown(sections.join("\n\n")) + "\n";
}

function readEpisodeDocument(context: MemoryContext, document: string): EpisodeRow | undefined {
  const first = document.split("\n", 1)[0];
  if (!first?.startsWith(metadataStart) || !first.endsWith(" -->")) return undefined;
  const row = z.object({
    episode_id: z.string(), host_id: z.string(), space_id: z.string().nullable(), repo_slug: z.string().nullable(),
    harness: episodeSchema.shape.harness, title: z.string(), goal: z.string(), summary_md: z.string(),
    pitfalls_md: z.string().nullable(), user_corrections_json: z.string().nullable(), git_commits_json: z.string().nullable(),
    verified_level: episodeSchema.shape.verifiedLevel, created_at: z.number(),
  }).parse(JSON.parse(first.slice(metadataStart.length, -4)));
  return cleanEpisode(context, {
    episodeId: row.episode_id, hostId: row.host_id, spaceId: row.space_id ?? undefined,
    repoSlug: row.repo_slug ?? undefined, harness: row.harness, title: row.title, goal: row.goal,
    summaryMd: row.summary_md, pitfallsMd: row.pitfalls_md ?? undefined, verifiedLevel: row.verified_level,
    userCorrections: list(row.user_corrections_json), gitCommits: list(row.git_commits_json), createdAt: row.created_at,
  });
}

function summarySection(text: string, id: string, body: string): string {
  const start = "<!-- herdr-bot-start " + id + " -->\n";
  const end = "<!-- herdr-bot-end " + id + " -->\n";
  const from = text.indexOf(start);
  const through = from < 0 ? -1 : text.indexOf(end, from + start.length);
  const section = body ? start + safeMarkdown(body) + "\n" + end : "";
  if (through !== -1) return text.slice(0, from) + section + text.slice(through + end.length);
  return section ? text.trimEnd() + "\n\n" + section : text;
}

function planFiles(root: string, id: string, previous?: EpisodeRow, next?: EpisodeRow): readonly MemoryFileEdit[] {
  const episodePaths = [...new Set([previous?.md_path, next?.md_path].filter((path) => path !== undefined))];
  const episodeEdits = episodePaths.map((path) => ({ path, before: readFile(root, path),
    after: next?.md_path === path ? episodeDocument(next) : undefined }));
  const user = readFile(root, "USER.md");
  const legacy = next && readEpisodeScope(next) === null && !user?.includes("<!-- herdr-bot-compiled -->");
  const corrections = legacy ? list(next.user_corrections_json) : [];
  const userEdits = user !== undefined || corrections.length ? [{ path: "USER.md", before: user,
    after: summarySection(user ?? "# User preferences\n", id, corrections.map((value) => "- " + value).join("\n")).trimStart() }] : [];
  const repos = [...new Set([previous?.repo_slug, next?.repo_slug].filter((slug) => slug != null))];
  const knowledgeEdits = repos.map((repo): MemoryFileEdit => {
    const path = "knowledge/" + repoSlugSchema.parse(repo) + ".md";
    const before = readFile(root, path);
    const body = legacy && next.repo_slug === repo ? "- [" + next.title.replace(/[\r\n\[\]]/g, " ") + "](../" + next.md_path + ") · "
      + next.verified_level + " · " + new Date(next.created_at).toISOString().slice(0, 10) + "\n\n" + next.summary_md : "";
    return { path, before, after: before !== undefined || body ? summarySection(before ?? "# " + repo + "\n", id, body) : undefined };
  });
  return [...episodeEdits, ...userEdits.filter(({ before, after }) => before !== after),
    ...knowledgeEdits.filter(({ before, after }) => before !== after)];
}

function activeEpisode(db: Database, id: string): EpisodeRow | undefined {
  return db.query<EpisodeRow>("SELECT * FROM episodes WHERE episode_id = ?").get(id) ?? undefined;
}

function episodeBody({ goal, summary_md, pitfalls_md, user_corrections_json }: EpisodeRow): string {
  return JSON.stringify([goal, summary_md, pitfalls_md ?? "", list(user_corrections_json)]);
}

export function distillEpisode(context: MemoryContext, input: EpisodeInput): EpisodeRow {
  const row = cleanEpisode(context, input);
  return publishWithLock(context, "memory: distill " + row.episode_id, (git) => {
    const { root } = git;
    const previous = activeEpisode(context.db, row.episode_id);
    const beforeScope = previous && readEpisodeScope(previous);
    const afterScope = readEpisodeScope(row);
    const narrows = beforeScope?.bot_id === afterScope?.bot_id && beforeScope?.source === afterScope?.source
      && afterScope?.scope === "bot_private" && afterScope.canonical_repo_id === null;
    if (previous && !narrows && JSON.stringify(beforeScope) !== JSON.stringify(afterScope)) throw new Error("Episode scope is immutable");
    if (previous && (Object.keys(row) as (keyof EpisodeRow)[]).every((key) => previous[key] === row[key])) return { value: row };
    if (context.db.query("SELECT 1 FROM forgotten_episodes WHERE episode_id = ?").get(row.episode_id)) {
      throw new Error("Episode was forgotten");
    }
    const withdraw = previous !== undefined && episodeBody(previous) !== episodeBody(row);
    const edits = planFiles(root, row.episode_id, previous, row);
    saveEpisode(context.db, row);
    const affected = previous ? refreshEpisodeDependents(context.db, new Set([row.episode_id]), { withdraw }) : [];
    if (narrows && beforeScope?.scope === "repo_shared") bumpMemoryEpoch(context.db, [beforeScope, ...affected], false);
    else if (affected.length) bumpMemoryEpoch(context.db, affected, false);
    return { value: row, edits: affected.length ? compileEpisodeEdits(context.db, git, edits) : edits };
  }).value;
}

function deleteEpisode(db: Database, id: string): void {
  db.run("DELETE FROM episodes WHERE episode_id = ?", id);
  db.run("DELETE FROM ingest_records WHERE episode_id = ?", id);
  db.run("DELETE FROM episodes_fts WHERE episode_id = ?", id);
}

const itemRows = (db: Database) => db.query<MemoryItem>("SELECT * FROM memory_items ORDER BY item_id").all();

function withRecoveredMemory<T>(context: MemoryContext, work: (git: MemoryGit) => T): T {
  if (context.db.inTransaction) throw new Error("Memory publication requires its own SQLite transaction");
  return withMemoryLock(context.memoryDir, context.secrets, (git) => {
    reconcileMemoryWrite(context.db, git);
    reconcileRollback(context, git);
    return work(git);
  });
}

export function reconcileMemory(context: MemoryContext): void {
  if (stat(context.memoryDir)) withRecoveredMemory(context, (git) => {
    const { db } = context;
    const needsRepair = db.query(`SELECT 1 FROM memory_items WHERE verified_level = 'verified'
      OR (status <> 'forgotten' AND evidence_episodes_json <> '[]') LIMIT 1`).get();
    if (needsRepair) {
      publishMemoryWrite(db, git, "memory: reconcile item evidence", () => {
        const affected = reconcileItemEvidence(db);
        if (!affected.length) return { value: undefined };
        bumpMemoryEpoch(db, affected, false);
        return { value: undefined, edits: checkedCompilerEdits(db, git) };
      });
    } else if (stat(join(git.root, ".git"))) ensurePublishedBaseline(db, git);
  });
}

export function publishWithLock<T>(context: MemoryContext, subject: string,
  prepare: (git: MemoryGit) => { readonly value: T; readonly edits?: readonly MemoryFileEdit[] }) {
  return withRecoveredMemory(context, (git) => publishMemoryWrite(context.db, git, subject, () => prepare(git)));
}

export function commitMemoryChanges<T>(context: MemoryContext, subject: string,
  mutate: () => { readonly dirty: boolean; readonly value: T }): { readonly value: T; readonly commit: string | null } {
  if (!stat(context.memoryDir)) {
    // Let a database-only reflection run without creating a repository. If publication
    // becomes necessary, roll back before taking the repository lock and retry under it.
    const needsRepository = new Error("Memory changes require a repository");
    try {
      if (context.db.inTransaction) throw new Error("Memory publication requires its own SQLite transaction");
      return context.db.transaction(() => {
        if (stat(context.memoryDir) || readRollback(context.db)?.status === "pending") throw needsRepository;
        const { dirty, value } = mutate();
        if (dirty) throw needsRepository;
        return { value, commit: null };
      }).immediate();
    } catch (error) {
      if (error !== needsRepository) throw error;
    }
  }
  return publishWithLock(context, subject, (git) => {
    const { dirty, value } = mutate();
    if (!dirty) return { value };
    const affected = reconcileItemEvidence(context.db);
    if (affected.length) bumpMemoryEpoch(context.db, affected, false);
    return { value, edits: checkedCompilerEdits(context.db, git) };
  });
}

function checkedCompilerEdits(db: Database, git: MemoryGit): readonly MemoryFileEdit[] {
  const trackedPaths = gitPaths(git, ["ls-files", "-z"]);
  const edits = compileMemory(db, { trackedPaths, read: (path) => readFile(git.root, path) });
  if (!edits.length) return edits;
  const paths = edits.map(({ path }) => path);
  const base = gitHead(git);
  const dirtyPaths = new Set([
    ...(base ? gitPaths(git, ["diff", "--name-only", "-z", base, "--", ...paths]) : []),
    ...gitPaths(git, ["diff", "--cached", "--name-only", "-z", "--", ...paths]),
  ]);
  for (const { path, before } of edits) {
    if (dirtyPaths.has(path) || (path !== "USER.md" && before !== undefined && !trackedPaths.includes(path))) {
      throw new Error("Memory file has uncommitted edits: " + path);
    }
  }
  return edits;
}

function bumpMemoryEpoch(db: Database, items: readonly Pick<MemoryItem, "scope" | "bot_id">[], legacySharedView: boolean): number {
  if (legacySharedView || items.some(({ scope }) => scope !== "bot_private")) {
    db.run("UPDATE chats SET frozen_memory_epoch = frozen_memory_epoch + 1");
  } else {
    const bots = [...new Set(items.map(({ bot_id }) => bot_id))];
    if (!bots.length) return 0;
    db.run("UPDATE chats SET frozen_memory_epoch = frozen_memory_epoch + 1 WHERE bot_id IN (SELECT value FROM json_each(?))",
      JSON.stringify(bots));
  }
  // Count only the chat update, excluding FTS writes flushed by SQLite in the same transaction.
  return db.query<{ count: number }>("SELECT changes() AS count").get()!.count;
}

function compileEpisodeEdits(db: Database, { root, ...git }: MemoryGit, edits: readonly MemoryFileEdit[]): readonly MemoryFileEdit[] {
  const pending = new Map(edits.map((edit) => [edit.path, edit]));
  const compiled = compileMemory(db, { trackedPaths: [...gitPaths({ root, ...git }, ["ls-files", "-z"]), ...pending.keys()],
    read: (path) => pending.has(path) ? pending.get(path)?.after : readFile(root, path) });
  const compiledPaths = new Set(compiled.map(({ path }) => path));
  return [...edits.filter(({ path }) => !compiledPaths.has(path)),
    ...compiled.map((edit) => ({ ...edit, before: readFile(root, edit.path) }))];
}

export function commitMemoryGc(context: MemoryContext, repositories: ReadonlyMap<string, string>) {
  const { value, commit } = commitMemoryChanges(context, "memory: archive or mark stale entries", () => {
    const result = runMemoryGc(context.db, { repositories });
    const ids = new Set([...result.archived, ...result.stale]);
    if (ids.size) bumpMemoryEpoch(context.db, itemRows(context.db).filter(({ item_id }) => ids.has(item_id)), false);
    return { dirty: ids.size > 0, value: result };
  });
  return { ...value, commit };
}

export function forgetEpisode(context: MemoryContext, episodeId: string): boolean {
  const id = episodeIdSchema.parse(episodeId);
  return publishWithLock(context, "memory: forget " + id, (git) => {
    const previous = activeEpisode(context.db, id);
    if (!previous) return { value: false };
    const { root } = git;
    const edits = planFiles(root, id, previous);
    deleteEpisode(context.db, id);
    context.db.run("INSERT OR IGNORE INTO forgotten_episodes VALUES (?)", id);
    const scope = readEpisodeScope(previous);
    const affected = refreshEpisodeDependents(context.db, new Set([id]));
    bumpMemoryEpoch(context.db, scope ? [...affected, scope] : affected, !scope);
    return { value: true, edits: affected.length ? compileEpisodeEdits(context.db, git, edits) : edits };
  }).value;
}

export function undoLastMemoryCommit(context: MemoryContext): boolean {
  if (!stat(context.memoryDir)) return false;
  return withRecoveredMemory(context, (git) => {
    if (!stat(join(context.memoryDir, ".git"))) return false;
    ensureMemoryRepo(git, false);
    const { root } = git;
    const subject = git.run(["log", "-1", "--format=%s"], true)?.trim();
    const id = subject?.match(/^memory: (?:distill|forget) ([A-Za-z0-9_-]{1,128})$/)?.[1];
    if (!id) return false;
    const parent = git.run(["rev-parse", "--verify", "HEAD^"], true)?.trim();
    const paths = gitPaths(git, ["diff-tree", "--root", "--no-commit-id", "-r", "-z", "--name-only", "HEAD"]);
    const targets = paths.map((path) => ({ path, before: readFile(root, path),
      after: parent ? git.run(["show", parent + ":" + path], true) : undefined,
      committed: git.run(["show", "HEAD:" + path], true) }));
    if (targets.some(({ before, committed }) => before !== committed)) throw new Error("Memory files have uncommitted edits");
    return publishMemoryWrite(context.db, git, "memory: undo " + id, () => {
      const restored = restoreMemoryProjection(context, git, targets);
      return { value: true, edits: restored.files.filter(({ before, after }) => before !== after) };
    }).value;
  });
}

function cleanRestoredItem(context: MemoryContext, item: MemoryItem): MemoryItem {
  const clean = (text: string) => redactText(text, context.secrets);
  const repo = repoSlugSchema.safeParse(item.repo_slug === null ? null : clean(item.repo_slug));
  const links = memoryLinks(item).filter(({ path }) => clean(path) === path);
  return refreshItemEvidence(context.db, { ...item, title: truncateMemoryText(clean(item.title), 256),
    content_md: truncateMemoryText(clean(item.content_md), 8000), repo_slug: repo.data ?? null, linked_files_json: JSON.stringify(links) });
}

function restoreMemoryProjection(context: MemoryContext, git: MemoryGit, source: readonly MemoryFileEdit[]) {
  const { db } = context;
  const byPath = new Map(source.map((edit) => [edit.path, edit]));
  const episodePaths = source.filter(({ path }) => path.startsWith("episodes/"));
  const episodeIds = new Set(episodePaths.map(({ path }) => path.split("/").at(-1)!.slice(0, -3)));
  const oldEpisodes = Array.from(episodeIds, (id) => activeEpisode(db, id)).filter((row) => row !== undefined);
  const newEpisodes = episodePaths.flatMap((edit) => {
    if (edit.after === undefined) return [];
    const row = readEpisodeDocument(context, edit.after);
    if (row?.md_path !== edit.path) throw new Error("Episode document ID does not match its path");
    const document = episodeDocument(row);
    if (document !== edit.after) byPath.set(edit.path, { ...edit, after: document });
    return [row];
  });
  const restored = new Set(newEpisodes.map(({ episode_id }) => episode_id));
  for (const id of episodeIds) {
    if (restored.has(id)) db.run("DELETE FROM forgotten_episodes WHERE episode_id = ?", id);
    else db.run("DELETE FROM episodes WHERE episode_id = ?", id);
  }
  for (const row of newEpisodes) saveEpisode(db, row);
  db.run("DELETE FROM episodes_fts");
  for (const row of db.query<EpisodeRow>("SELECT * FROM episodes WHERE deleted_at IS NULL").all()) indexEpisode(db, row);

  const itemPaths = source.filter(({ path }) => path.startsWith("items/"));
  const affected = itemRows(db).filter(({ item_id }) => byPath.has("items/" + item_id + ".json"));
  db.exec("PRAGMA defer_foreign_keys = ON");
  const items = itemPaths.flatMap((edit) => {
    const id = edit.path.slice(6, -5);
    if (edit.after === undefined) {
      db.run("DELETE FROM memory_items WHERE item_id = ?", id);
      return [];
    }
    const item = cleanRestoredItem(context, readMemoryItemDocument(edit.after));
    if (item.item_id !== id) throw new Error("Memory document ID does not match its path");
    const previous = affected.find(({ item_id }) => item_id === id);
    storeMemoryItem(db, { ...item, recall_count: previous?.recall_count ?? 0, last_recalled_at: previous?.last_recalled_at ?? null });
    const document = memoryItemDocument(item);
    if (document !== edit.after) byPath.set(edit.path, { ...edit, after: document });
    return [item];
  });
  for (const edit of source) {
    if (edit.after === undefined || !edit.path.endsWith(".md") || edit.path.startsWith("episodes/")) continue;
    const cleaned = redactMemoryMarkdown(edit.after, context.secrets);
    if (cleaned !== edit.after) byPath.set(edit.path, { ...edit, after: cleaned });
  }
  // Reverting a source changes the evidence version, even when the restored ID and level match.
  // Item documents restored by the same revert describe that earlier version and were checked above.
  const dependents = refreshEpisodeDependents(db, episodeIds, { withdraw: true, restoredItems: new Set(items.map(({ item_id }) => item_id)) });
  const restoredItemsChanged = itemPaths.some(({ path, after }) => byPath.get(path)?.after !== after);
  const files = dependents.length || restoredItemsChanged || episodeIds.size && itemPaths.length
    ? compileEpisodeEdits(db, git, [...byPath.values()]) : [...byPath.values()];
  const episodeScopes = [...oldEpisodes, ...newEpisodes].map(readEpisodeScope);
  const shared = episodeScopes.includes(null)
    || source.some(({ path }) => path === "USER.md" || path === "MEMORY.md" || path.startsWith("knowledge/"));
  const refreshedChats = bumpMemoryEpoch(db, [...affected, ...items, ...dependents, ...episodeScopes.filter((scope) => scope !== null)], shared);
  return { files, refreshedChats };
}

const rollbackKey = "memory_rollback_journal";
const rollbackSchema = z.object({
  id: z.string().uuid(), root: z.string(), target_commit: commitId, pre_head: commitId, expected_revert_parent: commitId,
  paths: z.array(z.string().refine((path) => memoryPath.test(path))),
  status: z.enum(["pending", "complete", "aborted"]), revert_commit: commitId.optional(),
  refreshed_chats: z.number().int().nonnegative().optional(),
});
type RollbackJournal = Readonly<z.infer<typeof rollbackSchema>>;

function writeRollback(db: Database, journal: RollbackJournal): void {
  db.run("INSERT INTO reflection_cursors(cursor_key, last_run_at, meta_json) VALUES (?, ?, ?) "
    + "ON CONFLICT(cursor_key) DO UPDATE SET last_run_at=excluded.last_run_at, meta_json=excluded.meta_json",
  rollbackKey, Date.now(), JSON.stringify(journal));
}

function readRollback(db: Database): RollbackJournal | undefined {
  const row = db.query<{ meta_json: string }>("SELECT meta_json FROM reflection_cursors WHERE cursor_key = ?").get(rollbackKey);
  return row ? rollbackSchema.parse(JSON.parse(row.meta_json)) : undefined;
}

function revertInProgress(root: string): boolean {
  return ["REVERT_HEAD", "sequencer"].some((name) => stat(join(root, ".git", name)));
}

function abortRollback(context: MemoryContext, git: MemoryGit, journal: RollbackJournal): void {
  if (revertInProgress(git.root)) git.run(["revert", "--abort"]);
  if (gitHead(git) !== journal.pre_head) throw new Error("Memory HEAD moved while aborting rollback");
  // A process can die after revert --no-commit updated the index and before git commit starts.
  const paths = gitPaths(git, ["diff", "--no-renames", "--name-only", "-z", journal.pre_head, "--", ...journal.paths]);
  if (paths.length) git.run(["restore", "--source=" + journal.pre_head, "--staged", "--worktree", "--", ...paths]);
  writeRollback(context.db, { ...journal, status: "aborted" });
}

function completeRollback(context: MemoryContext, git: MemoryGit, journal: RollbackJournal, commit: string) {
  const applied = gitPaths(git, ["diff", "--no-renames", "--name-only", "-z", journal.pre_head, commit]);
  if (applied.some((path) => !journal.paths.includes(path))) throw new Error("Revert modified unsupported files");
  const source = applied.map((path) => ({ path, before: readFile(git.root, path), after: git.run(["show", commit + ":" + path], true) }));
  const { value, commit: sanitized } = publishMemoryWrite(context.db, git, "memory: redact restored files", () => {
    const result = restoreMemoryProjection(context, git, source);
    writeRollback(context.db, { ...journal, status: "complete", revert_commit: commit, refreshed_chats: result.refreshedChats });
    return { value: result.refreshedChats, edits: result.files.filter(({ before, after }) => before !== after) };
  });
  return { commit: sanitized ?? commit, reverted: journal.target_commit, refreshed_chats: value };
}

function reconcileRollback(context: MemoryContext, git: MemoryGit): void {
  const journal = readRollback(context.db);
  if (journal?.status !== "pending") return;
  if (journal.root !== git.root) throw new Error("Pending memory rollback belongs to another repository");
  ensureMemoryRepo(git, false);
  if (readPublishedRevision(context.db) === undefined) {
    const legacy = journal.paths.map((path) => ({ path, after: git.run(["show", journal.pre_head + ":" + path], true) }));
    ensurePublishedBaseline(context.db, git, legacy);
  }
  const head = gitHead(git);
  if (head === journal.pre_head) return abortRollback(context, git, journal);
  if (!head || !isPublication(git, head, journal.expected_revert_parent, journal.id)) {
    throw new Error("Memory HEAD does not match the pending rollback");
  }
  completeRollback(context, git, journal, head);
}

export function rollbackMemoryCommit(db: Database, memoryDir: string, commitSha: string, secrets?: readonly string[]) {
  const sha = z.string().regex(/^[a-f0-9]{7,64}$/iu).parse(commitSha);
  const context = { db, memoryDir, secrets };
  return withRecoveredMemory(context, (git) => {
    ensureMemoryRepo(git, false);
    const before = gitHead(git);
    if (!before) throw new Error("Memory repository has no commits");
    const target = git.run(["rev-parse", "--verify", sha + "^{commit}"])!.trim();
    git.run(["merge-base", "--is-ancestor", target, "HEAD"]);
    const paths = gitPaths(git, ["diff-tree", "--root", "--no-commit-id", "--no-renames", "-r", "-z", "--name-only", target]);
    if (!paths.length || paths.some((path) => !memoryPath.test(path))) throw new Error("Commit does not contain supported memory changes");
    if (revertInProgress(git.root) || ["CHERRY_PICK_HEAD", "MERGE_HEAD", "rebase-apply", "rebase-merge"]
      .some((name) => stat(join(git.root, ".git", name)))) throw new Error("Memory Git operation already in progress");
    const dirty = gitPaths(git, ["status", "--porcelain=v1", "-z", "--untracked-files=no"]);
    if (dirty.some((path) => path !== " M .gitignore" || !onlyPublishedIgnoreChanged(git))) {
      throw new Error("Memory Git worktree and index must be clean before rollback");
    }
    for (const path of paths) {
      if (readFile(git.root, path) !== git.run(["show", "HEAD:" + path], true)) throw new Error("Memory file has uncommitted edits: " + path);
    }
    const journal: RollbackJournal = { id: randomUUID(), root: git.root, target_commit: target, pre_head: before,
      expected_revert_parent: before, paths, status: "pending" };
    ensurePublishedBaseline(db, git);
    writeRollback(db, journal);
    try {
      git.run(["revert", "--no-commit", target]);
      git.run(["commit", "-q", "-m", "Revert " + target, "-m", publicationTrailer(journal.id)]);
      return completeRollback(context, git, journal, gitHead(git)!);
    } catch (error) {
      // Preserve normal failure compensation. A killed process leaves the pending row for reconciliation.
      const head = gitHead(git);
      if (readRollback(db)?.status === "pending" && head && isPublication(git, head, before, journal.id)) {
        git.run(["reset", "--keep", before]);
      }
      if (readRollback(db)?.status === "pending") abortRollback(context, git, journal);
      throw error;
    }
  });
}
