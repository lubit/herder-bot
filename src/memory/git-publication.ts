import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertContainedPath, readBotFile, readBotFileBytes } from "../core/config.ts";
import { redactText } from "../core/redact.ts";
import { acquirePidLock } from "../daemon/lock.ts";
import type { MemoryFileEdit } from "./compiler.ts";

export const memoryPath = /^(?:USER\.md|MEMORY\.md|bots\/[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\/MEMORY\.md|items\/[A-Za-z0-9_-]+\.json|knowledge\/[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.md|episodes\/\d{4}-\d{2}\/[A-Za-z0-9_-]+\.md)$/u;
const skillPath = /^skills\/[a-z0-9][a-z0-9_-]{0,63}\/v[1-9]\d*\/(?:SKILL\.md|manifest\.json|oracle\.sh)$/u;
export const publishablePath = (path: string) => memoryPath.test(path) || skillPath.test(path);

export const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const viewPath = /^(?:USER\.md|MEMORY\.md|bots\/[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\/MEMORY\.md|knowledge\/[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.md)$/u;
export const PUBLISHED_DIRECTORY = ".published";
const revPattern = /^[a-f0-9-]{8,64}$/u;
const publishedKey = "memory_published_rev";
const publishedHistoryKey = "memory_published_history";
const retainedPublications = 4;
const validRevision = (rev: unknown): rev is string => typeof rev === "string" && revPattern.test(rev) && rev === rev.trim();
const cursorSql = "INSERT INTO reflection_cursors(cursor_key, last_run_at, meta_json) VALUES (?, ?, ?) "
  + "ON CONFLICT(cursor_key) DO UPDATE SET last_run_at=excluded.last_run_at, meta_json=excluded.meta_json";

function readCursorMeta(db: Database | undefined, key: string): unknown {
  const row = db?.query<{ meta_json: string }>("SELECT meta_json FROM reflection_cursors WHERE cursor_key = ?").get(key);
  if (!row) return undefined;
  try { return JSON.parse(row.meta_json); } catch { return null; }
}

// An invalid cursor must never opt the reader back into the mutable Git tree.
export function readPublishedRevision(db: Database | undefined): string | null | undefined {
  const meta = readCursorMeta(db, publishedKey);
  if (meta === undefined) return undefined;
  const rev = (meta as { rev?: unknown } | null)?.rev;
  return validRevision(rev) ? rev : null;
}

function filePath(root: string, path: string): string {
  if (!publishablePath(path)) throw new Error("Invalid memory file path");
  const full = join(root, path);
  assertContainedPath(root, full);
  const existing = stat(full);
  if (existing && !existing.isFile()) throw new Error("Memory path requires a regular file: " + path);
  return full;
}

export function readMemoryFile(root: string, path: string): string | undefined {
  const full = filePath(root, path);
  return stat(full) ? readFileSync(full, "utf8") : undefined;
}

export function syncDirectory(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function writeAtomic(path: string, value: string | Uint8Array, temporary: string, mode = 0o600): void {
  if (stat(temporary)) unlinkSync(temporary); // The repository lock covers recovery of this temporary file.
  const fd = openSync(temporary, "wx", mode);
  try {
    try { writeFileSync(fd, value); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, path);
  } finally {
    if (stat(temporary)) unlinkSync(temporary);
  }
}

export function writeMemoryFile(root: string, path: string, content: string | undefined): void {
  const full = filePath(root, path);
  if (content === undefined) {
    if (stat(full)) unlinkSync(full);
    return;
  }
  mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
  writeAtomic(full, content, join(root, ".git", "herdr-memory-file.tmp"), path.endsWith("/oracle.sh") ? 0o700 : 0o600);
}

const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
};

function runGit(directory: string, args: readonly string[], options: Readonly<{
  allowMissing?: boolean; input?: string; guardFd?: number; secrets?: readonly string[];
}> = {}): string | undefined {
  const { allowMissing, input, guardFd, secrets } = options;
  const result = spawnSync("git", ["--literal-pathspecs", "-C", directory,
    "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgSign=false",
    "-c", "user.name=Herdr Bot", "-c", "user.email=herdr-bot@localhost", ...args],
  { env: gitEnv, input, encoding: "utf8", timeout: 10_000, maxBuffer: 16 * 1024 * 1024,
    stdio: guardFd === undefined ? "pipe" : ["pipe", "pipe", "pipe", guardFd] });
  if (result.error) throw result.error;
  if (result.status === 0) return result.stdout;
  if (allowMissing) return undefined;
  throw new Error("Memory git " + args[0] + " failed: " + redactText(result.stderr.trim(), secrets));
}

export interface MemoryGit {
  readonly root: string;
  run(args: readonly string[], allowMissing?: boolean, input?: string): string | undefined;
}

export const gitHead = (git: MemoryGit) => git.run(["rev-parse", "--verify", "HEAD"], true)?.trim();
export const gitPaths = (git: MemoryGit, args: readonly string[]) => git.run(args)!.split("\0").filter(Boolean);

const ignoreRule = (text: string, rule: string) => text + (text && !text.endsWith("\n") ? "\n" : "") + rule + "\n";

function ensurePublishedIgnore(git: MemoryGit): void {
  const path = join(git.root, ".gitignore");
  const ignore = readBotFile(path, git.root);
  if (ignore?.split(/\r?\n/u).some((line) => line === ".published/" || line === "/.published/")
    && git.run(["check-ignore", "--no-index", "-q", "--", PUBLISHED_DIRECTORY + "/"], true) !== undefined) return;
  if (git.run(["ls-files", "--", ".gitignore"]) === "") {
    const local = join(git.root, ".git", "info", "exclude");
    const existing = readBotFile(local, git.root) ?? "";
    if (!existing.split(/\r?\n/u).includes("/.gitignore")) {
      mkdirSync(dirname(local), { recursive: true, mode: 0o700 });
      writeAtomic(local, ignoreRule(existing, "/.gitignore"), local + ".tmp");
    }
  }
  writeAtomic(path, ignoreRule(ignore ?? "", ".published/"), join(git.root, ".git", "herdr-published-ignore.tmp"));
  syncDirectory(git.root);
}

export function onlyPublishedIgnoreChanged(git: MemoryGit): boolean {
  const head = git.run(["show", "HEAD:.gitignore"], true);
  return head !== undefined && readBotFile(join(git.root, ".gitignore"), git.root) === ignoreRule(head, ".published/");
}

function viewEntries(root: string, directory: string) {
  const path = join(root, directory);
  assertContainedPath(root, path);
  return stat(path) ? readdirSync(path, { withFileTypes: true }) : [];
}

function previousPublications(db: Database, { root }: MemoryGit, limit: number): readonly string[] {
  const current = readPublishedRevision(db);
  if (!current) return [];
  const history = readCursorMeta(db, publishedHistoryKey);
  if (Array.isArray(history) && history[0] === current) return [...new Set(history.filter(validRevision))].slice(0, limit);

  // Writers without a history cursor leave only directory times for the predecessors.
  const currentTime = stat(join(root, PUBLISHED_DIRECTORY, current))?.mtimeMs;
  if (currentTime === undefined) return [current];
  const previous = viewEntries(root, PUBLISHED_DIRECTORY).flatMap((entry) => {
    if (!entry.isDirectory() || entry.name === current || !validRevision(entry.name)) return [];
    const time = stat(join(root, PUBLISHED_DIRECTORY, entry.name))?.mtimeMs;
    return time !== undefined && time <= currentTime ? [{ rev: entry.name, time }] : [];
  }).sort((a, b) => b.time - a.time);
  return [current, ...previous.slice(0, limit - 1).map(({ rev }) => rev)];
}

export function publishMemoryViews(db: Database, git: MemoryGit, overrides: readonly MemoryFileEdit[] = []): readonly string[] {
  ensurePublishedIgnore(git);
  const dir = join(git.root, PUBLISHED_DIRECTORY);
  assertContainedPath(git.root, dir);
  if (mkdirSync(dir, { recursive: true, mode: 0o700 })) syncDirectory(git.root);
  const rev = randomUUID();
  const retained = [rev, ...previousPublications(db, git, retainedPublications - 1)];
  const staging = mkdtempSync(join(dir, ".tmp-"));
  try {
    const overlay = new Map(overrides.filter(({ path }) => viewPath.test(path)).map(({ path, after }) => [path, after]));
    const paths = new Set(["MEMORY.md", "USER.md", ...overlay.keys(),
      ...viewEntries(git.root, "bots").filter((entry) => entry.isDirectory()).map(({ name }) => "bots/" + name + "/MEMORY.md"),
      ...viewEntries(git.root, "knowledge").map(({ name }) => "knowledge/" + name)].filter((path) => viewPath.test(path)));
    const directories = new Set([staging]);
    for (const path of paths) {
      const content = overlay.has(path) ? overlay.get(path) : readBotFileBytes(join(git.root, path), git.root);
      if (content === undefined) continue;
      const target = join(staging, path);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeAtomic(target, content, join(staging, ".view.tmp"));
      for (let parent = dirname(target); parent !== staging; parent = dirname(parent)) directories.add(parent);
    }
    for (const path of [...directories].sort((a, b) => b.length - a.length)) syncDirectory(path);
    renameSync(staging, join(dir, rev));
    syncDirectory(dir);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  const now = Date.now();
  db.run(cursorSql, publishedKey, now, JSON.stringify({ rev }));
  db.run(cursorSql, publishedHistoryKey, now, JSON.stringify(retained));
  return retained;
}

export function prunePublishedViews(git: MemoryGit, retained: readonly string[]): void {
  for (const entry of viewEntries(git.root, PUBLISHED_DIRECTORY)) {
    if (entry.isDirectory() && (revPattern.test(entry.name) || /^\.tmp-[A-Za-z0-9]+$/u.test(entry.name))
      && !retained.includes(entry.name)) {
      rmSync(join(git.root, PUBLISHED_DIRECTORY, entry.name), { recursive: true, force: true });
    }
  }
}

export function pruneCommittedPublishedViews(db: Database, git: MemoryGit): void {
  // The directory lock spans both the committed SQLite snapshot and the filesystem cleanup.
  const retained = db.transaction(() => previousPublications(db, git, retainedPublications))();
  if (retained.length) prunePublishedViews(git, retained);
}

export function ensureMemoryRepo(git: MemoryGit, initialize = true): void {
  const dotGit = stat(join(git.root, ".git"));
  if (dotGit && !dotGit.isDirectory()) throw new Error("Memory requires a standalone Git repository");
  if (!dotGit) {
    if (!initialize) throw new Error("Memory directory has no Git repository");
    if (git.run(["rev-parse", "--show-toplevel"], true)) throw new Error("Memory must use a separate Git repository");
    git.run(["init", "-q"]);
  }
  if (git.run(["rev-parse", "--show-toplevel"])?.trimEnd() !== git.root) throw new Error("Invalid memory Git root");
}

export function withMemoryLock<T>(directory: string, secrets: readonly string[] | undefined, work: (git: MemoryGit) => T): T {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!stat(directory)?.isDirectory()) throw new Error("Memory requires a regular directory");
  const root = realpathSync(directory);
  if (runGit(process.cwd(), ["rev-parse", "--show-toplevel"], { allowMissing: true })?.trimEnd() === root) {
    throw new Error("Memory must use a separate Git repository");
  }
  const lock = acquirePidLock(root, ".memory-git.lock", 5000);
  try {
    // Git holds the same directory lock if its parent dies while waiting for the subprocess.
    return work({ root, run: (args, allowMissing, input) => runGit(root, args, { allowMissing, input, secrets, guardFd: lock.guardFd }) });
  } finally { lock.release(); }
}
