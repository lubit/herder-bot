import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { saveEpisode } from "../core/db.ts";
import type { EpisodeRow } from "../core/db.ts";
import { redactText } from "../core/redact.ts";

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

const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
};

function git(directory: string, args: readonly string[], allowMissing = false): string | undefined {
  const result = spawnSync("git", ["--literal-pathspecs", "-C", directory,
    "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgSign=false",
    "-c", "user.name=Herdr Bot", "-c", "user.email=herdr-bot@localhost", ...args],
  { env: gitEnv, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status === 0) return result.stdout;
  if (allowMissing) return undefined;
  throw new Error("Memory git " + args[0] + " failed: " + redactText(result.stderr.trim()));
}

function stat(path: string) {
  try { return lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

const safeFile = /^(?:USER\.md|knowledge\/[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.md|episodes\/\d{4}-\d{2}\/[A-Za-z0-9_-]+\.md)$/u;

function filePath(directory: string, path: string): string {
  if (!safeFile.test(path)) throw new Error("Invalid memory file path");
  const parts = path.split("/");
  let parent = directory;
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    const info = stat(parent);
    if (info && !info.isDirectory()) throw new Error("Memory path requires a directory: " + part);
  }
  const full = join(directory, path);
  const info = stat(full);
  if (info && !info.isFile()) throw new Error("Memory path requires a regular file: " + path);
  return full;
}

function readFile(directory: string, path: string): string | undefined {
  const full = filePath(directory, path);
  return stat(full) ? readFileSync(full, "utf8") : undefined;
}

function writeFile(directory: string, path: string, content: string | undefined): void {
  const full = filePath(directory, path);
  if (content === undefined) {
    if (stat(full)) unlinkSync(full);
    return;
  }
  mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
  const temporary = full + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
    renameSync(temporary, full);
  } finally {
    if (stat(temporary)) unlinkSync(temporary);
  }
}

function ensureMemoryRepo(directory: string): string {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const root = realpathSync(directory);
  const checkout = git(process.cwd(), ["rev-parse", "--show-toplevel"], true)?.trimEnd();
  if (root === checkout) throw new Error("Memory must use a separate Git repository");
  const gitDir = stat(join(root, ".git"));
  if (gitDir && !gitDir.isDirectory()) throw new Error("Memory requires a standalone Git repository");
  if (!gitDir) git(root, ["init", "-q"]);
  if (git(root, ["rev-parse", "--show-toplevel"])?.trimEnd() !== root) throw new Error("Invalid memory Git root");
  return root;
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

interface FileEdit {
  readonly path: string;
  readonly before?: string;
  readonly after?: string;
}

function planFiles(root: string, id: string, previous?: EpisodeRow, next?: EpisodeRow): readonly FileEdit[] {
  const episodePaths = [...new Set([previous?.md_path, next?.md_path].filter((path) => path !== undefined))];
  const episodeEdits = episodePaths.map((path) => ({ path, before: readFile(root, path),
    after: next?.md_path === path ? episodeDocument(next) : undefined }));
  const user = readFile(root, "USER.md");
  const corrections = next ? list(next.user_corrections_json) : [];
  const userEdits = user !== undefined || corrections.length ? [{ path: "USER.md", before: user,
    after: summarySection(user ?? "# User preferences\n", id, corrections.map((value) => "- " + value).join("\n")) }] : [];
  const repos = [...new Set([previous?.repo_slug, next?.repo_slug].filter((slug) => slug != null))];
  const knowledgeEdits = repos.map((repo): FileEdit => {
    const path = "knowledge/" + repoSlugSchema.parse(repo) + ".md";
    const before = readFile(root, path);
    const body = next?.repo_slug === repo ? "- [" + next.title.replace(/[\r\n\[\]]/g, " ") + "](../" + next.md_path + ") · "
      + next.verified_level + " · " + new Date(next.created_at).toISOString().slice(0, 10) + "\n\n" + next.summary_md : "";
    return { path, before, after: before !== undefined || body ? summarySection(before ?? "# " + repo + "\n", id, body) : undefined };
  });
  return [...episodeEdits, ...userEdits.filter(({ before, after }) => before !== after),
    ...knowledgeEdits.filter(({ before, after }) => before !== after)];
}

function commitFiles(root: string, edits: readonly FileEdit[], subject: string): void {
  const paths = edits.map(({ path }) => path);
  const tracked = new Set(paths.length ? git(root, ["ls-files", "-z", "--", ...paths])?.split("\0") : []);
  const added = edits.filter(({ path, after }) => after !== undefined && !tracked.has(path)).map(({ path }) => path);
  try {
    for (const edit of edits) writeFile(root, edit.path, edit.after);
    if (added.length) git(root, ["add", "-N", "-f", "--", ...added]);
    const included = paths.filter((path) => tracked.has(path) || added.includes(path));
    git(root, ["commit", "-q", "--only", "--allow-empty", "-m", subject, ...(included.length ? ["--", ...included] : [])]);
  } catch (error) {
    for (const edit of edits) writeFile(root, edit.path, edit.before);
    if (added.length) git(root, ["rm", "-q", "--cached", "-f", "--ignore-unmatch", "--", ...added], true);
    throw error;
  }
}

function activeEpisode(db: Database, id: string): EpisodeRow | undefined {
  return db.query<EpisodeRow>("SELECT * FROM episodes WHERE episode_id = ?").get(id) ?? undefined;
}

export function distillEpisode(context: MemoryContext, input: EpisodeInput): EpisodeRow {
  const row = cleanEpisode(context, input);
  return context.db.transaction(() => {
    const previous = activeEpisode(context.db, row.episode_id);
    if (previous && (Object.keys(row) as (keyof EpisodeRow)[]).every((key) => previous[key] === row[key])) return row;
    if (context.db.query("SELECT 1 FROM forgotten_episodes WHERE episode_id = ?").get(row.episode_id)) {
      throw new Error("Episode was forgotten");
    }
    const root = ensureMemoryRepo(resolve(context.memoryDir));
    const edits = planFiles(root, row.episode_id, previous, row);
    saveEpisode(context.db, row);
    commitFiles(root, edits, "memory: distill " + row.episode_id);
    return row;
  }).immediate();
}

function deleteEpisode(db: Database, id: string): void {
  db.run("DELETE FROM episodes WHERE episode_id = ?", id);
  db.run("DELETE FROM ingest_records WHERE episode_id = ?", id);
}

export function forgetEpisode(context: MemoryContext, episodeId: string): boolean {
  const id = episodeIdSchema.parse(episodeId);
  return context.db.transaction(() => {
    const previous = activeEpisode(context.db, id);
    if (!previous) return false;
    const root = ensureMemoryRepo(resolve(context.memoryDir));
    const edits = planFiles(root, id, previous);
    deleteEpisode(context.db, id);
    context.db.run("INSERT OR IGNORE INTO forgotten_episodes VALUES (?)", id);
    commitFiles(root, edits, "memory: forget " + id);
    return true;
  }).immediate();
}

export function undoLastMemoryCommit(context: MemoryContext): boolean {
  return context.db.transaction(() => {
    if (!stat(join(context.memoryDir, ".git"))) return false;
    const root = ensureMemoryRepo(context.memoryDir);
    const head = git(root, ["log", "-1", "--format=%s"], true)?.trim();
    const action = head?.match(/^memory: (distill|forget) ([A-Za-z0-9_-]{1,128})$/);
    const id = action?.[2];
    if (!id) return false;
    const parent = git(root, ["rev-parse", "--verify", "HEAD^"], true)?.trim();
    const paths = git(root, ["diff-tree", "--root", "--no-commit-id", "-r", "-z", "--name-only", "HEAD"])!.split("\0").filter(Boolean);
    const targets = paths.map((path) => ({ path, before: readFile(root, path),
      after: parent ? git(root, ["show", parent + ":" + path], true) : undefined,
      committed: git(root, ["show", "HEAD:" + path], true) }));
    if (targets.some(({ before, committed }) => before !== committed)) throw new Error("Memory files have uncommitted edits");
    const restored = targets.filter(({ path }) => path.startsWith("episodes/") && path.endsWith("/" + id + ".md"))
      .map(({ after }) => after)
      .map((document) => document ? readEpisodeDocument(context, document) : undefined)
      .find((row) => row?.episode_id === id);
    if (restored) {
      context.db.run("DELETE FROM forgotten_episodes WHERE episode_id = ?", id);
      saveEpisode(context.db, restored);
    } else if (action[1] === "distill") {
      context.db.run("DELETE FROM episodes WHERE episode_id = ?", id);
    }
    commitFiles(root, targets, "memory: undo " + id);
    return true;
  }).immediate();
}
