import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, readBotFile } from "../../src/core/config.ts";
import type { Database } from "bun:sqlite";
import { episodeScopeRecord, openDatabase, saveEpisode } from "../../src/core/db.ts";
import { canonicalRepoId, RepositoryScope } from "../../src/core/repo-id.ts";
import { compileMemory, readMemoryItemDocument, repoKnowledgePath, truncateMemoryText } from "../../src/memory/compiler.ts";
import { readCompiledMemory } from "../../src/memory/context.ts";
import { commitMemoryChanges, distillEpisode, forgetEpisode, reconcileMemory, type EpisodeInput } from "../../src/memory/distiller.ts";
import { DAY, getMemoryItem, linkedFileAt, memoryEvidence, runMemoryGc, upsertMemoryItem, type MemoryItemInput } from "../../src/memory/memory-items.ts";
import { searchMemory } from "../../src/memory/search.ts";

const now = Date.UTC(2026, 11, 16);
const repo = "a".repeat(16);
const git = (path: string, ...args: string[]) => execFileSync("git", ["-C", path, "-c", "user.name=Memory Test",
  "-c", "user.email=memory@example.invalid", "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args],
{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const evidenceScope = (canonical: string | null) => episodeScopeRecord({ bot_id: "main", source: "transcript",
  scope: canonical ? "repo_shared" : "bot_private", canonical_repo_id: canonical });

function seedVerified(db: Database, id: string, canonical: string | null): void {
  saveEpisode(db, { episode_id: id, host_id: "test", space_id: null, repo_slug: null, harness: "shell",
    title: "Recorded evidence", goal: "", summary_md: "Recorded execution passed", verified_level: "verified",
    pitfalls_md: null, user_corrections_json: null, git_commits_json: JSON.stringify([evidenceScope(canonical)]),
    md_path: "episodes/2026-12/" + id + ".md", deleted_at: null, created_at: now });
}

test("canonical repository IDs distinguish same-name checkouts and coalesce normalized remote URLs", () => {
  const root = mkdtempSync(join(tmpdir(), "bot-repo-id-"));
  try {
    const a = join(root, "a", "app"), b = join(root, "b", "app");
    for (const path of [a, b]) { mkdirSync(path, { recursive: true }); git(path, "init", "-q"); }
    const alias = join(root, "link");
    symlinkSync(a, alias, "dir");
    expect(canonicalRepoId(a)).toMatch(/^[a-f0-9]{16}$/u);
    expect(canonicalRepoId(a)).not.toBe(canonicalRepoId(b));
    expect(canonicalRepoId(alias)).toBe(canonicalRepoId(a));
    expect(new RepositoryScope([a, b]).resolve("app")).toBeUndefined();
    git(a, "remote", "add", "origin", "git@EXAMPLE.invalid:org/app.git");
    git(b, "remote", "add", "origin", "https://example.invalid/org/app");
    expect(canonicalRepoId(a)).toBe(canonicalRepoId(b));
    git(b, "remote", "set-url", "origin", "ssh://git@example.invalid:22/other/app.git");
    expect(canonicalRepoId(a)).not.toBe(canonicalRepoId(b));
    const allowed = new RepositoryScope([a], [{ path: b, slug: "other" }]);
    expect(allowed.resolve(a)).toBe(canonicalRepoId(a));
    expect(allowed.resolve(b)).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("memory operations merge evidence, preserve scope, and supersede atomically", () => {
  const db = openDatabase(":memory:");
  const input: MemoryItemInput = { scope: "repo_shared", canonical_repo_id: repo, repo_slug: "app", kind: "pitfall",
    title: "Reconnect after timeout", content_md: "Use the old retry", verified_level: "verified", item_id: "old-retry",
    evidence_episodes: ["ep-a"], linked_files: ["src/client.ts"] };
  try {
    for (const id of ["ep-a", "ep-b", "ep-c"]) seedVerified(db, id, repo);
    expect(upsertMemoryItem(db, input, { now }).operation).toBe("ADD");
    expect(upsertMemoryItem(db, { ...input, evidence_episodes: ["ep-b", "ep-a"], operation: "UPDATE" }, { now: now + 1 }))
      .toMatchObject({ operation: "UPDATE", item: { item_id: "old-retry", evidence_episodes_json: '["ep-a","ep-b"]' } });
    expect(upsertMemoryItem(db, { ...input, content_md: "Unverified replacement", verified_level: "unverified" }, { now: now + 2 }).operation)
      .toBe("NOOP");
    const next = upsertMemoryItem(db, { ...input, item_id: undefined, supersedes_id: "old-retry", operation: "SUPERSEDE",
      content_md: "Use the verified retry", evidence_episodes: ["ep-c"] }, { now: now + 3 });
    expect(next).toMatchObject({ operation: "SUPERSEDE", item: { supersedes_id: "old-retry", status: "active" } });
    expect(memoryEvidence(next.item!)).toEqual(["ep-c"]);
    expect(getMemoryItem(db, "old-retry")?.status).toBe("superseded");
    expect(() => upsertMemoryItem(db, { ...input, canonical_repo_id: "b".repeat(16), operation: "UPDATE" }))
      .toThrow("different scope");
    expect(() => upsertMemoryItem(db, { ...input, scope: "user_global", kind: "preference", item_id: undefined,
      canonical_repo_id: null, repo_slug: null })).toThrow("require confirmation");
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("SELECT count(*) AS count FROM memory_items").get()).toEqual({ count: 2 });
  } finally { db.close(); }
});

test("forget withdraws only direct evidence for the published version of a memory item", () => {
  const root = mkdtempSync(join(tmpdir(), "bot-memory-versions-"));
  const db = openDatabase(":memory:");
  const context = { db, memoryDir: join(root, "memory") };
  const publish = (operation: "ADD" | "UPDATE", content: string, evidence: readonly string[]) =>
    commitMemoryChanges(context, "memory: update retry rule", () => ({
      dirty: true, value: upsertMemoryItem(db, { item_id: "retry-rule", scope: "bot_private", kind: "decision",
        title: "Retry budget", content_md: content, operation, verified_level: "verified", evidence_episodes: [...evidence] }, { now }),
    })).value;
  try {
    for (const episodeId of ["ep-old", "ep-new-first", "ep-new-last"]) {
      distillEpisode(context, { episodeId, hostId: "test", harness: "shell", title: "Test evidence", goal: "Run fixture",
        summaryMd: "Recorded execution", verifiedLevel: "verified", createdAt: now });
    }
    expect(publish("ADD", "Use the sapphire fallback", ["ep-old"]).operation).toBe("ADD");
    const updated = publish("UPDATE", "Use the amber fallback", ["ep-new-first"]);
    expect(updated).toMatchObject({ operation: "UPDATE", item: { item_id: "retry-rule" } });
    expect(memoryEvidence(updated.item!)).toEqual(["ep-new-first"]);
    const confirmed = publish("UPDATE", "Use the amber fallback", ["ep-new-last"]);
    expect(memoryEvidence(confirmed.item!)).toEqual(["ep-new-first", "ep-new-last"]);

    const hits = () => searchMemory(db, { query: "amber", now }).map(({ episode_id }) => episode_id);
    expect(forgetEpisode(context, "ep-new-first")).toBe(true);
    expect(hits()).toEqual(["retry-rule"]);
    expect(forgetEpisode(context, "ep-new-last")).toBe(true);
    expect(getMemoryItem(db, "retry-rule")).toMatchObject({ status: "forgotten", evidence_episodes_json: "[]" });
    expect(db.query("SELECT episode_id FROM episodes").all()).toEqual([{ episode_id: "ep-old" }]);
    expect(hits()).toEqual([]);
    expect(readFileSync(join(context.memoryDir, "MEMORY.md"), "utf8")).not.toContain("amber");
    expect(existsSync(join(context.memoryDir, "items", "retry-rule.json"))).toBe(false);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

for (const operation of ["forget", "rematerialize"] as const) {
  test(operation + " downgrades shared memory when its only verified evidence is withdrawn", () => {
    const root = mkdtempSync(join(tmpdir(), "bot-evidence-level-"));
    const db = openDatabase(":memory:");
    const memoryDir = join(root, "memory");
    const context = { db, memoryDir };
    const proof: EpisodeInput = { episodeId: "proof", hostId: "test", harness: "shell", title: "Proof",
      goal: "Exercise the fallback", summaryMd: "Preciseresult", verifiedLevel: "verified", createdAt: now,
      gitCommits: [evidenceScope(repo)] };
    const ids = ["proof", "anecdote"];
    const item = { item_id: "retry-rule", scope: "repo_shared", canonical_repo_id: repo, kind: "decision",
      title: "Retry policy", content_md: "Use the amber fallback", verified_level: "verified", evidence_episodes: ids } as const;
    const view = () => readCompiledMemory(db, memoryDir, "main", repo);
    const recalled = () => searchMemory(db, { query: "amber", canonicalRepoId: repo, now });
    try {
      distillEpisode(context, proof);
      distillEpisode(context, { ...proof, episodeId: "anecdote", summaryMd: "Anecdotalresult", verifiedLevel: "unverified" });
      commitMemoryChanges(context, "memory: publish retry policy", () => ({ dirty: true, value: upsertMemoryItem(db, item, { now }) }));
      const before = view();
      expect(before.content).toContain("[verified] Retry policy");
      expect(recalled()).toMatchObject([{ episode_id: "retry-rule", verified_level: "verified" }]);

      if (operation === "forget") expect(forgetEpisode(context, "proof")).toBe(true);
      else distillEpisode(context, { ...proof, verifiedLevel: "unverified" });
      const remaining = operation === "forget" ? ["anecdote"] : ["anecdote", "proof"];
      const expected = { status: "active", verified_level: "unverified", evidence_episodes_json: JSON.stringify(remaining) };
      expect(getMemoryItem(db, "retry-rule")).toMatchObject(expected);
      expect(db.query("SELECT verified_level FROM episodes WHERE episode_id = 'proof'").get())
        .toEqual(operation === "forget" ? null : { verified_level: "unverified" });
      expect(searchMemory(db, { query: "preciseresult", now }).map(({ verified_level }) => verified_level))
        .toEqual(operation === "forget" ? [] : ["unverified"]);
      expect(recalled()).toMatchObject([{ episode_id: "retry-rule", verified_level: "unverified" }]);
      expect(readMemoryItemDocument(readFileSync(join(memoryDir, "items/retry-rule.json"), "utf8"))).toMatchObject(expected);
      const after = view();
      expect(after.revision).not.toBe(before.revision);
      expect(after.content).toContain("[unverified] Retry policy");
      expect(after.content).not.toContain("[verified] Retry policy");
      const path = repoKnowledgePath(repo);
      expect(readFileSync(join(memoryDir, ".published", after.revision!, path), "utf8")).toBe(readFileSync(join(memoryDir, path), "utf8"));
      expect(readFileSync(join(memoryDir, ".published", before.revision!, path), "utf8")).toContain("[verified] Retry policy");
    } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
  }, 12_000);
}

test("replacing a verified episode body withdraws its old evidence and republishes the dependent views", () => {
  const root = mkdtempSync(join(tmpdir(), "bot-evidence-replacement-"));
  const db = openDatabase(":memory:");
  const memoryDir = join(root, "memory");
  const context = { db, memoryDir };
  const source: EpisodeInput = { episodeId: "proof", hostId: "test", harness: "shell", title: "Proof",
    goal: "Exercise the fallback", summaryMd: "The retry passed", verifiedLevel: "verified", createdAt: now,
    gitCommits: [evidenceScope(repo)] };
  const view = () => readCompiledMemory(db, memoryDir, "main", repo);
  try {
    distillEpisode(context, source);
    commitMemoryChanges(context, "memory: publish retry policy", () => ({ dirty: true, value: upsertMemoryItem(db, {
      item_id: "retry-rule", scope: "repo_shared", canonical_repo_id: repo, kind: "decision", title: "Retry policy",
      content_md: "Use the amber fallback", verified_level: "verified", evidence_episodes: [source.episodeId],
    }) }));
    const before = view();
    expect(before.content).toContain("[verified] Retry policy");
    distillEpisode(context, { ...source, summaryMd: "A formatter reported its version" });
    expect(db.query("SELECT episode_id, verified_level, summary_md FROM episodes").get()).toEqual({
      episode_id: source.episodeId, verified_level: "verified", summary_md: "A formatter reported its version",
    });
    expect(getMemoryItem(db, "retry-rule")).toMatchObject({ status: "forgotten", verified_level: "unverified", evidence_episodes_json: "[]" });
    expect(searchMemory(db, { query: "amber", canonicalRepoId: repo })).toEqual([]);
    const after = view();
    expect(after.revision).not.toBe(before.revision);
    expect(after.content).not.toContain("Retry policy");
    const knowledge = repoKnowledgePath(repo);
    expect(readFileSync(join(memoryDir, ".published", before.revision!, knowledge), "utf8")).toContain("[verified] Retry policy");
    for (const path of [memoryDir, join(memoryDir, ".published", after.revision!)]) {
      expect(existsSync(join(path, knowledge))).toBe(false);
    }
    expect(existsSync(join(memoryDir, "items/retry-rule.json"))).toBe(false);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test("legacy verification without live evidence is downgraded in search, compilation, and reconciliation", () => {
  const root = mkdtempSync(join(tmpdir(), "bot-legacy-evidence-"));
  const db = openDatabase(":memory:");
  const memoryDir = join(root, "memory");
  try {
    seedVerified(db, "withdrawn", null);
    const context = { db, memoryDir };
    commitMemoryChanges(context, "memory: publish legacy guidance", () => ({ dirty: true, value: upsertMemoryItem(db, {
      scope: "bot_private", kind: "decision", item_id: "legacy", title: "Legacy azure guidance",
      content_md: "Preserve the azure fallback", verified_level: "verified", evidence_episodes: ["withdrawn"],
    }, { now }) }));
    // A legacy writer deleted the last source without updating the item or its generated files.
    db.run("DELETE FROM episodes WHERE episode_id = 'withdrawn'");
    expect(searchMemory(db, { query: "azure", now })).toEqual([]);
    const edits = compileMemory(db, { trackedPaths: ["items/legacy.json"], read: (path) => readBotFile(join(memoryDir, path), memoryDir) });
    expect(edits.find(({ path }) => path === "MEMORY.md")?.after).not.toContain("azure");
    const before = readCompiledMemory(db, memoryDir, "main");
    reconcileMemory(context);
    expect(getMemoryItem(db, "legacy")).toMatchObject({ status: "forgotten", verified_level: "unverified", evidence_episodes_json: "[]" });
    expect(existsSync(join(memoryDir, "items/legacy.json"))).toBe(false);
    const updated = readCompiledMemory(db, memoryDir, "main");
    expect(updated.revision).not.toBe(before.revision);
    expect(updated.content).not.toContain("azure");
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test("compiler keeps complete Unicode code points at the title and content limits", () => {
  const db = openDatabase(":memory:");
  try {
    const title = "a".repeat(99) + "🧭";
    const content = "b".repeat(239) + "🌱";
    upsertMemoryItem(db, { item_id: "unicode", scope: "bot_private", kind: "decision",
      title: title + "cut", content_md: content + "cut" }, { now });
    const index = compileMemory(db, { trackedPaths: [], read: () => undefined }).find(({ path }) => path === "MEMORY.md")?.after;
    expect(index).toContain(title + " — " + content + " (unicode)");
    expect(index).not.toMatch(/\p{Cs}/u);
    expect(truncateMemoryText("\ud800界🌱", 2)).toBe("�界");
  } finally { db.close(); }
});

test("configuration and compiled memory reject ancestor symlinks outside their roots", () => {
  const root = mkdtempSync(join(tmpdir(), "bot-memory-path-"));
  try {
    const config = loadConfig({ HERDR_BOT_CONFIG_DIR: join(root, "config"), HERDR_BOT_STATE_DIR: join(root, "state") });
    const outside = join(root, "outside");
    mkdirSync(join(outside, "review"), { recursive: true });
    writeFileSync(join(outside, "review", "MEMORY.md"), "Private memory");
    writeFileSync(join(outside, "review", "bot.toml"), 'name = "Outside Bot"');
    symlinkSync(outside, join(config.memoryDir, "bots"), "dir");
    symlinkSync(outside, join(config.configDir, "redirect"), "dir");
    expect(readCompiledMemory(undefined, config.memoryDir, "review").content).toBe("");
    expect(() => readBotFile(join(config.configDir, "redirect", "review", "bot.toml"), config.configDir)).toThrow(/Unsafe path/);
    expect(() => loadConfig({ HERDR_BOT_CONFIG_DIR: join(config.configDir, "redirect", "review"),
      HERDR_BOT_STATE_DIR: config.stateDir })).toThrow(/Unsafe path/);
    expect(readFileSync(join(outside, "review", "bot.toml"), "utf8")).toBe('name = "Outside Bot"');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("compiler is deterministic and respects line, scope, and hash budgets", () => {
  const db = openDatabase(":memory:");
  const files = new Map([["USER.md", "# Personal notes\n\nUser-authored preference.\n"]]);
  const compile = () => compileMemory(db, { trackedPaths: [...files.keys()], read: (path) => files.get(path) });
  try {
    seedVerified(db, "repo-proof", repo);
    seedVerified(db, "private-proof", null);
    for (let index = 0; index < 160; index++) {
      for (const scope of ["repo_shared", "bot_private", "user_global"] as const) {
        upsertMemoryItem(db, { item_id: scope + "-" + index, scope, kind: scope === "user_global" ? "preference" : "decision",
          title: scope + " entry " + index, content_md: "First line\n\n- second line", verified_level: "verified",
          evidence_episodes: [scope === "repo_shared" ? "repo-proof" : "private-proof"],
          ...(scope === "repo_shared" ? { canonical_repo_id: repo, repo_slug: "app" } : {}) }, { now, confirmedGlobal: true });
      }
    }
    upsertMemoryItem(db, { scope: "bot_private", bot_id: "review", kind: "workflow", title: "Review secret workflow", content_md: "Limited to review" }, { now });
    db.run("INSERT INTO skills_registry VALUES ('stable-skill', 3, 'skill', '*', 'active', 'test', 'manifest', '[]', ?)", now);
    const edits = compile();
    expect(compile()).toEqual(edits);
    for (const edit of edits) if (edit.after !== undefined) files.set(edit.path, edit.after);
    expect(compile()).toEqual([]);
    const user = files.get("USER.md")!;
    const knowledge = files.get(repoKnowledgePath(repo))!;
    const memory = files.get("MEMORY.md")!;
    expect(user.trimEnd().split("\n")).toHaveLength(80);
    expect(knowledge.trimEnd().split("\n")).toHaveLength(150);
    expect(memory.trimEnd().split("\n")).toHaveLength(120);
    expect(user).toContain("User-authored preference.");
    expect(user).toContain("user_global entry");
    expect(user).not.toContain("bot_private entry");
    expect(knowledge).toContain("repo_shared entry");
    expect(knowledge).not.toContain("user_global entry");
    expect(memory).toContain("- Skill stable-skill v3");
    expect(memory).not.toContain("Review secret workflow");
    expect(files.get("bots/review/MEMORY.md")).toContain("Review secret workflow");
    const split = memory.indexOf("\n");
    const hash = createHash("sha256").update(memory.slice(split + 1)).digest("hex");
    expect(memory.slice(0, split)).toBe("<!-- content_hash: " + hash + " -->");
    expect(readMemoryItemDocument(files.get("items/bot_private-0.json")!)).toEqual(getMemoryItem(db, "bot_private-0"));
  } finally { db.close(); }
});

test("GC archives low-utility entries and detects Git file changes while preserving exempt items", () => {
  const root = mkdtempSync(join(tmpdir(), "bot-memory-gc-"));
  const db = openDatabase(":memory:");
  try {
    git(root, "init", "-q");
    writeFileSync(join(root, "config.ts"), "retry = 1\n");
    writeFileSync(join(root, "removed.ts"), "legacy handler\n");
    git(root, "add", "config.ts", "removed.ts");
    git(root, "commit", "-qm", "fixture baseline");
    const canonical = canonicalRepoId(root);
    seedVerified(db, "repo-proof", canonical);
    for (const [itemId, kind, pinned] of [["weak", "decision", 0], ["pinned", "decision", 1],
      ["invariant", "arch_invariant", 0], ["helpful", "decision", 0], ["recalled", "decision", 0]] as const) {
      upsertMemoryItem(db, { item_id: itemId, title: itemId, content_md: "retention fixture", scope: "bot_private", kind, pinned },
        { now: now - 100 * DAY });
    }
    db.run("UPDATE memory_items SET helpful_score = 1 WHERE item_id = 'helpful'");
    db.run("UPDATE memory_items SET recall_count = 1, last_recalled_at = ? WHERE item_id = 'recalled'", now - DAY);
    for (const [itemId, path] of [["changed", "config.ts"], ["missing", "removed.ts"]] as const) {
      upsertMemoryItem(db, { item_id: itemId, scope: "repo_shared", canonical_repo_id: canonical, kind: "pitfall",
        title: itemId, content_md: "unique retry advice", linked_files: [linkedFileAt(root, path)],
        verified_level: "verified", evidence_episodes: ["repo-proof"] }, { now });
    }
    writeFileSync(join(root, "config.ts"), "retry = 2\n");
    git(root, "rm", "-q", "removed.ts");
    git(root, "add", "config.ts");
    git(root, "commit", "-qm", "change and remove linked files");
    expect(runMemoryGc(db, { now: now + DAY, repositories: new Map([[canonical, root]]) }))
      .toEqual({ archived: ["weak"], stale: ["changed", "missing"] });
    for (const id of ["pinned", "invariant", "helpful", "recalled"]) expect(getMemoryItem(db, id)?.status).toBe("active");
    expect(getMemoryItem(db, "weak")?.status).toBe("archived");
    expect(getMemoryItem(db, "changed")?.status).toBe("stale");
    expect(searchMemory(db, { query: "unique retry", now }, { botId: "review", repoIds: new Set() })).toEqual([]);
    expect(searchMemory(db, { query: "unique retry", now }, { botId: "review", repoIds: new Set([canonical]) })).toHaveLength(2);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});
