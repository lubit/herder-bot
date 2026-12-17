import type { Database } from "bun:sqlite";
import { isAbsolute, join } from "node:path";
import { readBotFileBytes, type BotConfig } from "../core/config.ts";
import { getBot } from "../core/bot-registry.ts";
import { RepositoryScope } from "../core/repo-id.ts";
import { composeMemorySnapshot, memoryIndexPath, repoKnowledgePath, truncateMemoryText, userProfile, verifiedMemoryMarkdown } from "./compiler.ts";
import { PUBLISHED_DIRECTORY, readPublishedRevision, stat } from "./git-publication.ts";
import { refreshItemEvidence, type MemoryItem } from "./memory-items.ts";

export function repositoryScopeForBot(config: BotConfig, cwd?: string, repoSlug?: string): RepositoryScope {
  const allowed = getBot(config.configDir, config.botId)?.allowedRepos ?? (config.botId === "main" ? undefined : []);
  const known = Object.entries(config.bot.spaces).flatMap(([slug, space]) => space.cwd && space.memory === "on"
    ? [{ path: space.cwd, slug: space.repo ?? slug }, { path: space.cwd, slug }] : []);
  return new RepositoryScope(allowed, [...known, { path: config.home }, ...(cwd ? [{ path: cwd, slug: repoSlug }] : [])]);
}

export function knownCanonicalRepoIds(repositories: RepositoryScope | undefined): ReadonlySet<string> {
  return repositories?.ids ?? new Set(repositories?.directories().keys());
}

function loadScopedMemoryFile(memoryDir: string, path: string, revision: string | null | undefined, max: number) {
  if (revision === null) return { content: "" };
  const location = revision ? join(memoryDir, PUBLISHED_DIRECTORY, revision, path) : join(memoryDir, path);
  try {
    const bytes = readBotFileBytes(location, memoryDir);
    return { content: bytes ? truncateMemoryText(verifiedMemoryMarkdown(bytes)?.trim() ?? "", max) : "" };
  } catch (error) {
    return { content: "", disappeared: (error as NodeJS.ErrnoException).code === "ENOENT" };
  }
}

export function readScopedMemoryFile(memoryDir: string, path: string, revision?: string | null, max = 6000): string {
  return loadScopedMemoryFile(memoryDir, path, revision, max).content;
}

export function readUserMemory(memoryDir: string, revision?: string | null, legacy = false): string {
  const profile = readScopedMemoryFile(memoryDir, "USER.md", revision, 96_000);
  return truncateMemoryText(legacy ? profile : userProfile(profile), 6000);
}

export const MEMORY_READ_ATTEMPTS = 3;

export function readMemorySnapshot<T>(db: Database | undefined, read: () => T): T {
  return db && !db.inTransaction ? db.transaction(read)() : read();
}

interface CompiledMemoryView {
  readonly revision: string | null | undefined;
  readonly content: string;
  readonly user: string;
  readonly unavailable?: true;
}

function hasVersionDirectory(memoryDir: string, revision: string): boolean {
  try { return stat(join(memoryDir, PUBLISHED_DIRECTORY, revision))?.isDirectory() === true; }
  catch { return false; }
}

export function readCompiledMemory(db: Database | undefined, memoryDir: string, botId: string, repo?: string): CompiledMemoryView {
  const read = (): CompiledMemoryView => {
    const revision = readPublishedRevision(db);
    if (revision === null) return { revision, content: "", user: "" };
    const global = loadScopedMemoryFile(memoryDir, memoryIndexPath(botId), revision, 96_000);
    const knowledge = repo && loadScopedMemoryFile(memoryDir, repoKnowledgePath(repo), revision, 96_000);
    const profile = loadScopedMemoryFile(memoryDir, "USER.md", revision, 96_000);
    if (global.disappeared || (knowledge && knowledge.disappeared) || profile.disappeared
      || (revision && !hasVersionDirectory(memoryDir, revision))) return { revision, content: "", user: "", unavailable: true };
    return { revision, content: composeCompiledSnapshot(db, botId, repo, global.content, (knowledge && knowledge.content) || ""),
      user: truncateMemoryText(userProfile(profile.content), 6000) };
  };
  // A caller holding the chat snapshot must recheck after it closes that transaction.
  if (!db || db.inTransaction) return read();
  for (let attempt = 1; attempt <= MEMORY_READ_ATTEMPTS; attempt++) {
    const view = readMemorySnapshot(db, read);
    if (readPublishedRevision(db) === view.revision && (!view.unavailable || attempt === MEMORY_READ_ATTEMPTS)) return view;
  }
  throw new Error("Memory publication changed during read");
}

function composeCompiledSnapshot(db: Database | undefined, botId: string, repo: string | undefined,
  global: string, knowledge: string): string {
  if (!repo || !db) return composeMemorySnapshot(global, knowledge);
  const scoped = db.query<MemoryItem>(`SELECT * FROM memory_items
    WHERE scope = 'bot_private' AND bot_id = ? AND canonical_repo_id = ? AND status = 'active'
    ORDER BY pinned DESC, updated_at DESC, item_id LIMIT 30`).all(botId, repo)
    .map((item) => refreshItemEvidence(db, item)).filter(({ status }) => status === "active");
  const compact = (text: string) => truncateMemoryText(text.replace(/\s+/gu, " ").replaceAll("<", "&lt;"), 230);
  return composeMemorySnapshot(global, [
    ...scoped.map((row) => "- [" + row.verified_level + "] " + compact(row.title) + " — " + compact(row.content_md) + " (" + row.item_id + ")"),
    knowledge,
  ].filter(Boolean).join("\n"));
}

export function scopeLabel(scope: string | undefined | null): string | undefined {
  return scope && !isAbsolute(scope) && !/^[a-f0-9]{16}$/u.test(scope) ? scope : undefined;
}
