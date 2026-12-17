import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { MemoryFileEdit } from "./compiler.ts";
import { ensureMemoryRepo, gitHead, gitPaths, pruneCommittedPublishedViews, prunePublishedViews, publishablePath, publishMemoryViews,
  readPublishedRevision, stat, syncDirectory, writeAtomic, writeMemoryFile, type MemoryGit } from "./git-publication.ts";

export const commitId = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u);
const publicationPath = z.string().refine(publishablePath);
const journalSchema = z.object({
  id: z.string().uuid(),
  database: z.string(),
  pre_head: commitId.nullable(),
  index: z.string(),
  files: z.array(z.object({ path: publicationPath, before: z.string().optional() })),
});
type Journal = Readonly<z.infer<typeof journalSchema>>;
const databaseIdentity = (db: Database) => db.filename === ":memory:" ? db.filename : realpathSync(db.filename);
const journalPath = (git: MemoryGit) => join(git.root, ".git", "herdr-memory-write.json");
const cursorKey = (git: MemoryGit) => "memory_write:" + createHash("sha256").update(git.root).digest("hex");
export const publicationTrailer = (id: string) => "Herdr-Memory-Publication: " + id;

export function isPublication(git: MemoryGit, commit: string, parent: string | null, id: string): boolean {
  return git.run(["show", "-s", "--format=%P", commit])!.trimEnd() === (parent ?? "")
    && git.run(["show", "-s", "--format=%B", commit])!.trimEnd().endsWith("\n" + publicationTrailer(id));
}

function removeJournal(git: MemoryGit): void {
  const temporary = join(git.root, ".git", "herdr-memory-file.tmp");
  if (stat(temporary)) unlinkSync(temporary);
  unlinkSync(journalPath(git));
  syncDirectory(join(git.root, ".git"));
}

function readIndex(git: MemoryGit, paths: readonly string[]): string {
  return paths.length ? git.run(["ls-files", "--stage", "-z", "--", ...paths])! : "";
}

function restoreIndex(git: MemoryGit, paths: readonly string[], index: string): void {
  if (readIndex(git, paths) === index) return;
  const zero = "0".repeat(git.run(["rev-parse", "--show-object-format"])!.trim() === "sha256" ? 64 : 40);
  const remove = paths.map((path) => "0 " + zero + "\t" + path + "\0").join("");
  git.run(["update-index", "-z", "--index-info"], false, remove + index);
}

function reconcileWriteJournal(db: Database, git: MemoryGit): void {
  const location = journalPath(git);
  const pending = stat(location);
  if (!pending) return;
  ensureMemoryRepo(git, false);
  if (!pending.isFile()) throw new Error("Invalid memory write journal");
  const journal: Journal = journalSchema.parse(JSON.parse(readFileSync(location, "utf8")));
  if (journal.database !== databaseIdentity(db)) throw new Error("Pending memory write belongs to another database");
  const recorded = db.query<{ id: string; result_commit: string }>(
    "SELECT json_extract(meta_json, '$.id') AS id, json_extract(meta_json, '$.commit') AS result_commit "
    + "FROM reflection_cursors WHERE cursor_key = ?").get(cursorKey(git));
  const head = gitHead(git) ?? null;
  if (recorded?.id === journal.id) {
    if (head !== recorded.result_commit) throw new Error("Memory HEAD moved after the published write");
  } else {
    if (head !== journal.pre_head) {
      if (!head || !isPublication(git, head, journal.pre_head, journal.id)) throw new Error("Memory HEAD moved during a pending write");
      git.run(journal.pre_head ? ["update-ref", "HEAD", journal.pre_head, head] : ["update-ref", "-d", "HEAD", head]);
    }
    for (const { path, before } of journal.files) writeMemoryFile(git.root, path, before);
    restoreIndex(git, journal.files.map(({ path }) => path), journal.index);
  }
  removeJournal(git);
}

export function reconcileMemoryWrite(db: Database, git: MemoryGit): void {
  reconcileWriteJournal(db, git);
  pruneCommittedPublishedViews(db, git);
}

function writeCommit(db: Database, git: MemoryGit, subject: string, edits: readonly MemoryFileEdit[]): string {
  ensureMemoryRepo(git);
  const paths = edits.map(({ path }) => publicationPath.parse(path));
  const journal: Journal = { id: randomUUID(), database: databaseIdentity(db), pre_head: gitHead(git) ?? null,
    index: readIndex(git, paths), files: edits.map(({ path, before }) => ({ path, before })) };
  const location = journalPath(git);
  writeAtomic(location, JSON.stringify(journal), location + ".tmp");
  syncDirectory(join(git.root, ".git"));

  const tracked = new Set(paths.length ? gitPaths(git, ["ls-files", "-z", "--", ...paths]) : []);
  const added = edits.filter(({ path, after }) => after !== undefined && !tracked.has(path)).map(({ path }) => path);
  for (const edit of edits) writeMemoryFile(git.root, edit.path, edit.after);
  if (added.length) git.run(["add", "-N", "-f", "--", ...added]);
  const included = paths.filter((path) => tracked.has(path) || added.includes(path));
  git.run(["commit", "-q", "--only", "--allow-empty", "-m", subject, "-m", publicationTrailer(journal.id),
    ...(included.length ? ["--", ...included] : [])]);
  const commit = gitHead(git)!;
  db.run("INSERT INTO reflection_cursors(cursor_key, last_run_at, meta_json) VALUES (?, ?, ?) "
    + "ON CONFLICT(cursor_key) DO UPDATE SET last_run_at=excluded.last_run_at, meta_json=excluded.meta_json",
  cursorKey(git), Date.now(), JSON.stringify({ id: journal.id, commit }));
  return commit;
}

export function ensurePublishedBaseline(db: Database, git: MemoryGit, files: readonly MemoryFileEdit[] = []): void {
  if (readPublishedRevision(db) !== undefined) return;
  ensureMemoryRepo(git);
  const retained = db.transaction(() => readPublishedRevision(db) === undefined ? publishMemoryViews(db, git, files) : undefined).immediate();
  if (retained) prunePublishedViews(git, retained);
}

export function publishMemoryWrite<T>(db: Database, git: MemoryGit, subject: string,
  prepare: () => { readonly value: T; readonly edits?: readonly MemoryFileEdit[] }): { readonly value: T; readonly commit: string | null } {
  // Install the legacy baseline in a committed transaction before touching the worktree.
  ensurePublishedBaseline(db, git);
  try {
    return db.transaction(() => {
      const { value, edits } = prepare();
      const commit = edits?.length ? writeCommit(db, git, subject, edits) : null;
      if (edits) publishMemoryViews(db, git);
      return { value, commit };
    }).immediate();
  } finally {
    // The durable SQLite marker distinguishes a successful commit from an abandoned transaction.
    reconcileMemoryWrite(db, git);
  }
}
