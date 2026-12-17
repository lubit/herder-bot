import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";

let root: string;
let db: Database | undefined;
const DAY = 86_400_000;
const now = Date.UTC(2026, 11, 10);
beforeEach(() => { root = mkdtempSync("/tmp/hb-mem-"); });
afterEach(() => {
  db?.close();
  db = undefined;
  rmSync(root, { recursive: true, force: true });
});

async function load<T>(module: Promise<T>): Promise<T> {
  await expect(module).resolves.toBeDefined();
  return module;
}

async function setup() {
  const search = await load(import("../../src/memory/search.ts"));
  const distiller = await load(import("../../src/memory/distiller.ts"));
  const { openDatabase } = await load(import("../../src/core/db.ts"));
  const ledger = openDatabase(join(root, "bot.sqlite"));
  db = ledger;
  const ctx = { db: ledger, memoryDir: join(root, "memory") };
  return { ctx, ...search, ...distiller };
}

function git(cwd: string, ...argv: string[]): string {
  return execFileSync("git", ["-C", cwd, ...argv], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const episode = (episodeId: string, opts = {}) => ({
  episodeId, hostId: "host", harness: "codex" as const, title: "连接排障 HTTP-503 Redis",
  goal: "修复连接", summaryMd: "缓存连接超时，观察 reconnect 与 HTTP-503。", verifiedLevel: "verified" as const,
  createdAt: now, ...opts,
});

test("recalls partial mixed queries and ranks exact punctuated codes first", async () => {
  const { ctx, distillEpisode, searchMemory } = await setup();
  distillEpisode(ctx, episode("correct", { summaryMd: "数据库连接超时 Redis，错误 HTTP-503。细节 ERR_IO:42 与 C++。" }));
  distillEpisode(ctx, episode("near", { title: "连接排障 HTTP-5030 Redis", summaryMd: "数据库连接超时 Redis，错误 HTTP-5030。ERR_IO:420 与 C。" }));
  expect(searchMemory(ctx.db, { query: "连接超时 Redis HTTP-503", now }).map(({ episode_id }) => episode_id))
    .toEqual(["correct", "near"]);
  expect(searchMemory(ctx.db, { query: "HTTP-503", now }).map(({ episode_id }) => episode_id)).toEqual(["correct"]);
  expect(searchMemory(ctx.db, { query: "ERR_IO:42", now }).map(({ episode_id }) => episode_id)).toEqual(["correct"]);
  expect(searchMemory(ctx.db, { query: "C++", now }).map(({ episode_id }) => episode_id)).toEqual(["correct"]);
  expect(searchMemory(ctx.db, { query: "数据库", now })).toHaveLength(2);
  expect(searchMemory(ctx.db, { query: "上次数据库连接超时怎么排查", now })).toHaveLength(2);
  expect(searchMemory(ctx.db, { query: "那次 HTTP-503 是怎么解决的", now }).map(({ episode_id }) => episode_id))
    .toEqual(["correct"]);
  expect(searchMemory(ctx.db, { query: '"* : )', now })).toEqual([]);
  expect(searchMemory(ctx.db, { query: "", limit: 1, now })).toHaveLength(1);
});

test("boosts the current repository and halves equal relevance after 30 days", async () => {
  const { ctx, distillEpisode, searchMemory } = await setup();
  distillEpisode(ctx, episode("recent", { repoSlug: "elsewhere" }));
  distillEpisode(ctx, episode("own", { repoSlug: "current" }));
  distillEpisode(ctx, episode("older", { repoSlug: "current", createdAt: now - 30 * DAY }));
  const rows = searchMemory(ctx.db, { query: "Redis", repoSlug: "current", now });
  expect(rows[0]?.episode_id).toBe("own");
  expect(Math.abs(rows.find((row) => row.episode_id === "older")!.score / rows[0]!.score - 0.5))
    .toBeLessThan(0.000001);
  expect(searchMemory(ctx.db, { query: "Redis", now }).at(-1)?.episode_id).toBe("older");
});

test("writes a single sanitized memory commit and reverts it together with SQLite projections", async () => {
  const { ctx, distillEpisode, searchMemory, undoLastMemoryCommit } = await setup();
  const context = { ...ctx, secrets: ["registered-secret"] };
  mkdirSync(ctx.memoryDir);
  writeFileSync(join(ctx.memoryDir, "USER.md"), "# User notes\n\nManual preference.\n");
  const input = episode("distilled", {
    repoSlug: "app", title: "Retry in Redis", summaryMd: "token=fixture-789 and registered-secret",
    userCorrections: ["不要删除日志 Authorization: Bearer fixture-secret"],
    gitCommits: ["abc fixture commit"], pitfallsMd: "sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345",
  });
  const row = distillEpisode(context, input);
  expect(row.md_path).toBe("episodes/2026-12/distilled.md");
  const summary = readFileSync(join(ctx.memoryDir, row.md_path), "utf8");
  expect(summary).toContain("Retry in Redis");
  expect(summary).toContain("abc fixture commit");
  expect(summary).not.toContain("fixture-789");
  expect(summary).not.toContain("registered-secret");
  expect(summary).not.toContain("fixture-secret");
  expect(readFileSync(join(ctx.memoryDir, "USER.md"), "utf8")).toContain("Manual preference.");
  expect(readFileSync(join(ctx.memoryDir, "USER.md"), "utf8")).toContain("不要删除日志");
  expect(readFileSync(join(ctx.memoryDir, "knowledge/app.md"), "utf8")).toContain("Retry in Redis");
  expect(git(ctx.memoryDir, "diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "HEAD").split("\n").sort())
    .toEqual(["USER.md", row.md_path, "knowledge/app.md"]);
  distillEpisode(context, input);
  expect(git(ctx.memoryDir, "rev-list", "--count", "HEAD")).toBe("1");
  expect(searchMemory(ctx.db, { query: "Retry", now })).toHaveLength(1);
  expect(undoLastMemoryCommit(ctx)).toBe(true);
  expect(existsSync(join(ctx.memoryDir, row.md_path))).toBe(false);
  expect(searchMemory(ctx.db, { query: "Retry", now })).toEqual([]);
  expect(git(ctx.memoryDir, "rev-list", "--count", "HEAD")).toBe("2");
});

test("forgets only the requested episode and projects a Git undo back into the index", async () => {
  const { ctx, distillEpisode, forget, searchMemory, undoLastMemoryCommit } = await setup();
  const a = distillEpisode(ctx, episode("forget-me", { repoSlug: "shared", userCorrections: ["保留这一条审计"] }));
  const b = distillEpisode(ctx, episode("keep-me", { repoSlug: "shared", userCorrections: ["用户偏好仍有效"] }));
  expect(forget(ctx, "unknown")).toBe(false);
  expect(forget(ctx, a.episode_id)).toBe(true);
  expect(forget(ctx, a.episode_id)).toBe(false);
  expect(existsSync(join(ctx.memoryDir, a.md_path))).toBe(false);
  expect(existsSync(join(ctx.memoryDir, b.md_path))).toBe(true);
  expect(ctx.db.query("SELECT episode_id FROM episodes").all()).toEqual([{ episode_id: b.episode_id }]);
  expect(ctx.db.query("SELECT episode_id FROM episodes_fts").all()).toEqual([{ episode_id: b.episode_id }]);
  expect(readFileSync(join(ctx.memoryDir, "USER.md"), "utf8")).not.toContain("保留这一条审计");
  expect(readFileSync(join(ctx.memoryDir, "USER.md"), "utf8")).toContain("用户偏好仍有效");
  expect(readFileSync(join(ctx.memoryDir, "knowledge/shared.md"), "utf8")).not.toContain("forget-me");
  expect(searchMemory(ctx.db, { query: "HTTP-503", now }).map(({ episode_id }) => episode_id)).toEqual([b.episode_id]);
  expect(git(ctx.memoryDir, "log", "-1", "--format=%s")).toMatch(/forget/i);
  expect(undoLastMemoryCommit(ctx)).toBe(true);
  expect(existsSync(join(ctx.memoryDir, a.md_path))).toBe(true);
  expect(searchMemory(ctx.db, { query: "HTTP-503", now })).toHaveLength(2);
});

test("keeps unrelated staging and rolls back the index and Markdown if Git cannot commit", async () => {
  const { ctx, distillEpisode, forget, searchMemory, undoLastMemoryCommit } = await setup();
  expect(undoLastMemoryCommit(ctx)).toBe(false);
  const a = distillEpisode(ctx, episode("durable"));
  writeFileSync(join(ctx.memoryDir, "manual.txt"), "unrelated staging");
  git(ctx.memoryDir, "add", "manual.txt");
  distillEpisode(ctx, episode("another"));
  expect(git(ctx.memoryDir, "diff", "--cached", "--name-only")).toBe("manual.txt");
  const lock = join(ctx.memoryDir, ".git", "index.lock");
  writeFileSync(lock, "");
  try {
    expect(() => forget(ctx, a.episode_id)).toThrow();
    expect(existsSync(join(ctx.memoryDir, a.md_path))).toBe(true);
    expect(searchMemory(ctx.db, { query: "Redis", now })).toHaveLength(2);
  } finally {
    rmSync(lock);
  }
  expect(git(ctx.memoryDir, "diff", "--cached", "--name-only")).toBe("manual.txt");
  expect(() => distillEpisode(ctx, episode("../outside"))).toThrow();
});

test("forgets an episode whose Markdown was already removed from the working tree", async () => {
  const { ctx, distillEpisode, forget, undoLastMemoryCommit, searchMemory } = await setup();
  const row = distillEpisode(ctx, episode("file-removed"));
  rmSync(join(ctx.memoryDir, row.md_path));
  expect(forget(ctx, row.episode_id)).toBe(true);
  expect(git(ctx.memoryDir, "ls-tree", "-r", "--name-only", "HEAD")).toBe("");
  expect(undoLastMemoryCommit(ctx)).toBe(true);
  expect(existsSync(join(ctx.memoryDir, row.md_path))).toBe(true);
  expect(searchMemory(ctx.db, { query: "Redis" })).toHaveLength(1);
});

test("undo restores the previous committed memory tree and keeps unrelated staged files", async () => {
  const { ctx, distillEpisode, undoLastMemoryCommit, searchMemory } = await setup();
  distillEpisode(ctx, episode("baseline"));
  const originalTree = git(ctx.memoryDir, "rev-parse", "HEAD^{tree}");
  const added = distillEpisode(ctx, episode("undo-new", { repoSlug: "temporary", userCorrections: ["改用旧索引"] }));
  writeFileSync(join(ctx.memoryDir, "manual.txt"), "my independently staged notes");
  git(ctx.memoryDir, "add", "manual.txt");
  expect(undoLastMemoryCommit(ctx)).toBe(true);
  expect(git(ctx.memoryDir, "rev-parse", "HEAD^{tree}")).toBe(originalTree);
  expect(git(ctx.memoryDir, "diff", "--cached", "--name-only")).toBe("manual.txt");
  expect(existsSync(join(ctx.memoryDir, added.md_path))).toBe(false);
  expect(searchMemory(ctx.db, { query: "Redis" }).map(({ episode_id }) => episode_id)).toEqual(["baseline"]);
});

