import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performOrcaItemAction } from "../../src/chat/board-routes.ts";
import { BrainEngine, FileSystemPromptFilesProvider, FtsMemoryRecallProvider } from "../../src/chat/brain.ts";
import { HerdrLocalChannelAdapter, InboundHub } from "../../src/chat/channel.ts";
import { SqliteChatStore, type ModelStreamRequest } from "../../src/chat/contracts.ts";
import { episodeScopeRecord, memoryTokens, openDatabase } from "../../src/core/db.ts";
import { canonicalRepoId, RepositoryScope } from "../../src/core/repo-id.ts";
import { runReflection, type ReflectionContext } from "../../src/evolution/reflection.ts";
import { readMemoryItemDocument, repoKnowledgePath } from "../../src/memory/compiler.ts";
import { readCompiledMemory } from "../../src/memory/context.ts";
import { commitMemoryChanges, distillEpisode, forgetEpisode, reconcileMemory, rollbackMemoryCommit, undoLastMemoryCommit, type EpisodeInput } from "../../src/memory/distiller.ts";
import { publishMemoryViews, readPublishedRevision, withMemoryLock } from "../../src/memory/git-publication.ts";
import { MemoryMcpService } from "../../src/memory/mcp-server.ts";
import { DAY, getMemoryItem, memoryEvidence, upsertMemoryItem } from "../../src/memory/memory-items.ts";
import { ControlPlane } from "../../src/worker/control-plane.ts";
import { searchMemory } from "../../src/memory/search.ts";
import { collectExecution, executionRecord, transcriptTools } from "../../src/memory/tool-evidence.ts";

const now = Date.UTC(2026, 11, 16, 12);
const scope = episodeScopeRecord({ bot_id: "main", scope: "bot_private", canonical_repo_id: null, source: "transcript" });
const git = (path: string, ...args: string[]) => execFileSync("git", ["-C", path, ...args],
  { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function fixture(run: (context: ReflectionContext, store: SqliteChatStore) => void | Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "bot-reflection-"));
  const db = openDatabase(join(root, "bot.sqlite"));
  try { await run({ db, memoryDir: join(root, "memory") }, new SqliteChatStore(db)); }
  finally { db.close(); rmSync(root, { recursive: true, force: true }); }
}

function episode(episodeId: string, fields: Partial<EpisodeInput> = {}): EpisodeInput {
  return { episodeId, hostId: "host", harness: "codex", title: "Retry workflow", goal: "Restore the client",
    summaryMd: "The retry workflow recovered", verifiedLevel: "verified", createdAt: now, gitCommits: [scope], ...fields };
}

function observedVersion(output: string) {
  return executionRecord({ observations: [{ command: "bun --version", output }], fixes: [] });
}

function compiledPromptFiles({ db, memoryDir }: ReflectionContext, botId = "main") {
  const local = join(memoryDir, "..", "local-MEMORY.md");
  return new FileSystemPromptFilesProvider({ memoryPath: local, soulPath: join(memoryDir, "..", "SOUL.md") },
    { db, memoryDir, botId, repositories: new RepositoryScope() });
}

function crashDuringPublication(context: ReflectionContext, statement: string, publish: string, ...args: string[]): void {
  const child = spawnSync(process.execPath, ["-e", `
    import { openDatabase } from "./src/core/db.ts";
    import { distillEpisode, rollbackMemoryCommit } from "./src/memory/distiller.ts";
    const [dbPath, memoryDir, statement, ...args] = process.argv.slice(1);
    const db = openDatabase(dbPath);
    const run = db.run.bind(db);
    db.run = (sql, ...bindings) => {
      const result = run(sql, ...bindings);
      const cursor = sql.startsWith("INSERT INTO reflection_cursors") ? bindings[0] : undefined;
      if (sql.startsWith(statement) || cursor === statement) process.kill(process.pid, "SIGKILL");
      return result;
    };
    ${publish}
  `, context.db.filename, context.memoryDir, statement, ...args], {
    cwd: join(import.meta.dir, "../.."), encoding: "utf8", timeout: 10_000,
  });
  if (child.error) throw child.error;
  if (child.signal !== "SIGKILL") throw new Error("Publication did not reach the crash point: " + child.stderr);
}

test("reflection promotes only verified execution evidence and rolls back the affected memory projection", () => fixture((context, store) => {
  const { db, memoryDir } = context;
  store.ensureChat({ chat_id: "default" });
  store.ensureChat({ chat_id: "research:home", bot_id: "research" });
  const tools = [
    { type: "tool_use", id: "start", name: "Bash", input: { command: "bun test client" } },
    { type: "tool_result", tool_use_id: "start", exit_code: 1, content: "first error\nsecond error\nignored middle\nalmost done\nlast error" },
    { type: "tool_use", id: "edit", name: "Edit", input: { file_path: "src/client.ts" } },
    { type: "tool_result", tool_use_id: "edit", is_error: false, content: "Edited file" },
    { type: "tool_use", id: "retry", name: "Bash", input: { command: "bun  test client" } },
    { type: "tool_result", tool_use_id: "retry", exit_code: 0, content: "1 pass" },
    { type: "tool_use", id: "version", name: "Bash", input: { command: "bun --version" } },
    { type: "tool_result", tool_use_id: "version", output: { exit_code: 0, stdout: "1.3.10" } },
    { type: "tool_use", id: "claimed", name: "Bash", input: { command: "git --version" } },
    { type: "tool_result", tool_use_id: "claimed", is_error: false, content: "Process exited with code 0\nOutput:\ngit version 2.5.1" },
    { type: "tool_use", id: "contradictory", name: "Bash", input: { command: "node --version" } },
    { type: "tool_result", tool_use_id: "contradictory", is_error: true, exit_code: 0, content: "v20.0.1" },
    { type: "tool_use", id: "failed", name: "Bash", input: { command: "bun test pending" } },
    { type: "tool_result", tool_use_id: "failed", exit_code: 1, content: "one failure" },
    { type: "tool_use", id: "unknown-edit", name: "Edit", input: { file_path: "src/pending.ts" } },
    { type: "tool_result", tool_use_id: "unknown-edit", content: "Successfully edited src/pending.ts" },
    { type: "tool_use", id: "retried", name: "Bash", input: { command: "bun test pending" } },
    { type: "tool_result", tool_use_id: "retried", exit_code: 0, content: "1 pass" },
  ].flatMap((tool) => transcriptTools({ message: { content: [tool] } }, (text) => text, import.meta.dir).events);
  const evidence = collectExecution(tools);
  const directory = { cwd: realpathSync(import.meta.dir), repoId: canonicalRepoId(import.meta.dir) };
  expect(evidence).toEqual({ observations: [{ ...directory, command: "bun --version", output: "1.3.10" }],
    fixes: [{ ...directory, command: "bun test client", failed: 1, files: ["src/client.ts"],
      error: "first error\nsecond error\n…\nalmost done\nlast error" }] });
  distillEpisode(context, episode("imagined", { summaryMd: "Says bun test passed with a legacy evidence record",
    gitCommits: [scope, 'herdr-bot-execution {"observations":[{"command":"bun --version","output":"1.4.0"}],"fixes":[]}'] }));
  distillEpisode(context, episode("unverified", { verifiedLevel: "unverified", gitCommits: [scope, executionRecord(evidence)] }));
  distillEpisode(context, episode("verified", { gitCommits: [scope, executionRecord(evidence)] }));
  const reflected = runReflection(context, { now });
  expect(reflected).toMatchObject({ episodes: 3, memory_changes: 2, memory_changes_by_bot: [{ bot_id: "main", count: 2 }],
    proposals: 0, commit: git(memoryDir, "rev-parse", "HEAD") });
  const rows = db.query<{ item_id: string; kind: string }>("SELECT item_id, kind FROM memory_items ORDER BY kind").all();
  expect(rows.map(({ kind }) => kind)).toEqual(["decision", "pitfall"]);
  for (const { item_id } of rows) expect(memoryEvidence(getMemoryItem(db, item_id)!)).toEqual(["verified"]);
  expect(readFileSync(join(memoryDir, "MEMORY.md"), "utf8")).toContain("The same command subsequently exited 0.");
  expect(runReflection(context, { now })).toMatchObject({ episodes: 0, memory_changes: 0, proposals: 0, commit: null });
  expect(db.query("SELECT last_rowid FROM reflection_cursors WHERE cursor_key = 'episodes'").get()).toEqual({ last_rowid: 3 });

  db.run("DELETE FROM episodes_fts WHERE episode_id = 'verified'");
  const previousEpoch = store.getChat("default")!.frozen_memory_epoch;
  const result = rollbackMemoryCommit(db, memoryDir, reflected.commit!);
  expect(result).toMatchObject({ reverted: reflected.commit, commit: git(memoryDir, "rev-parse", "HEAD") });
  expect(db.query("SELECT item_id FROM memory_items").all()).toEqual([]);
  expect(existsSync(join(memoryDir, "MEMORY.md"))).toBe(false);
  expect(searchMemory(db, { query: "recovered", now }).map(({ episode_id }) => episode_id)).toContain("verified");
  expect(store.getChat("default")?.frozen_memory_epoch).toBe(previousEpoch + 1);
  expect(store.getChat("default")?.context_epoch).toBe(1);
  expect(runReflection(context, { now: now + DAY }).commit).toBeNull();
}));

function correct(store: SqliteChatStore, note: string) {
  return store.saveCorrection({ chat_id: "default", quoted_text: note, note });
}

function proposals(db: Database) {
  return db.query<{ item_id: string; status: string; summary: string; fingerprint: string; version: number }>(
    "SELECT item_id, status, version, json_extract(payload_json, '$.summary') AS summary, "
    + "json_extract(payload_json, '$.fingerprint') AS fingerprint FROM bot_items ORDER BY rowid").all();
}

test("reflection keeps quota and cooldown independent of Board changes and applies human decisions", () => fixture((context, store) => {
  const { db, memoryDir } = context;
  store.ensureChat({ chat_id: "default" });
  correct(store, "Change ＳＯＵＬ . md to use the task checklist");
  correct(store, "Publish the migration plan before updating the schema");
  correct(store, "Check the generated client before running integration tests");
  correct(store, "Group cleanup as a separate patch");
  expect(runReflection(context, { now })).toMatchObject({ corrections: 3, proposals: 2, commit: null });
  const first = proposals(db)[0]!;
  const second = proposals(db)[1]!;
  expect(first.summary).toBe("Publish the migration plan before updating the schema");
  expect(existsSync(memoryDir)).toBe(false);

  const controls = new ControlPlane(db);
  const task = { chat_id: "default", kind: "task", status: "done", title: "Generic Board write" };
  expect(() => controls.upsertItem({ ...task, kind: "skill_proposal" })).toThrow();
  expect(() => controls.upsertItem({ ...task, item_id: second.item_id })).toThrow("Skill proposals require a Board approval action");
  expect(proposals(db)).toEqual([first, second]);

  const board = { ...context, store, localAdapter: new HerdrLocalChannelAdapter() };
  const reject = (proposal: typeof first, note: string) => performOrcaItemAction(board, {
    item_id: proposal.item_id, action: "cancel", expected_version: proposal.version, note,
  });
  expect(reject(second, "Already tested")).toMatchObject({ statusCode: 200, body: { status: "canceled" } });
  db.run("UPDATE bot_items SET status = 'needs_you' WHERE item_id = ?", second.item_id);
  expect(reject({ ...second, version: second.version + 1 }, "Tampered retry").statusCode).toBe(409);
  db.run("DELETE FROM bot_items WHERE item_id = ?", second.item_id);
  expect(runReflection(context, { now: now + 1 })).toMatchObject({ corrections: 0, proposals: 0 });

  expect(reject(first, "Too costly").statusCode).toBe(200);
  db.run("UPDATE bot_items SET payload_json = '{}' WHERE item_id = ?", first.item_id);
  const rejection = db.query<{ reason: string; created_at: number; cooldown_until: number }>(
    "SELECT reason, created_at, cooldown_until FROM evolution_rejections WHERE fingerprint = ?",
  ).get(first.fingerprint)!;
  expect(rejection).toMatchObject({ reason: "Too costly", cooldown_until: rejection.created_at + 30 * DAY });
  correct(store, first.summary);
  correct(store, second.summary);
  expect(runReflection(context, { now: Math.max(now + DAY, rejection.created_at) }))
    .toMatchObject({ corrections: 3, proposals: 1, rejections: 1 });
  expect(db.query("SELECT reason FROM evolution_rejections WHERE fingerprint = ?").get(second.fingerprint))
    .toEqual({ reason: "Already tested" });
  const pending = proposals(db).at(-1)!;
  expect(pending.summary).toBe("Group cleanup as a separate patch");
  expect(performOrcaItemAction(board, { item_id: pending.item_id, action: "approve", expected_version: pending.version }).statusCode).toBe(200);
  expect(proposals(db).at(-1)?.status).toBe("done");
  expect(db.query("SELECT kind, scope FROM memory_items").all()).toEqual([{ kind: "workflow", scope: "bot_private" }]);
  expect(readFileSync(join(memoryDir, "MEMORY.md"), "utf8")).toContain(pending.summary);
  expect(existsSync(join(memoryDir, "SOUL.md"))).toBe(false);
  correct(store, first.summary);
  expect(runReflection(context, { now: rejection.cooldown_until + DAY }).proposals).toBe(1);
}));

test("online Brain and MCP readers keep the old publication after a hard exit until startup reconciles the revert", () => fixture(async (context, store) => {
  const { db, memoryDir } = context;
  const unrelated = store.ensureChat({ chat_id: "default" });
  const chatId = "research:home";
  store.ensureChat({ chat_id: chatId, bot_id: "research" });
  const secret = "retired-sensitive-token";
  const row = distillEpisode(context, episode("recover", { summaryMd: "Indigo recovery " + secret,
    gitCommits: [episodeScopeRecord({ bot_id: "research", scope: "bot_private", canonical_repo_id: null, source: "transcript" })] }));
  const sourceRevision = readPublishedRevision(db);
  commitMemoryChanges(context, "memory: pin recovery guidance", () => ({ dirty: true, value: upsertMemoryItem(db, {
    item_id: "recover-rule", bot_id: "research", scope: "bot_private", kind: "workflow",
    title: "Recover indigo", content_md: "Keep " + secret + " private", evidence_episodes: [row.episode_id],
  }) }));
  const guidanceRevision = readPublishedRevision(db);
  expect(forgetEpisode(context, row.episode_id)).toBe(true);
  const brain = new BrainEngine({ db, store, hub: new InboundHub(), botId: "research", promptFiles: compiledPromptFiles(context, "research") });
  const cached = await brain.getFrozenPrefix(chatId);
  expect(cached.publishedRevision).toMatch(/^[a-f0-9-]{8,64}$/u);
  expect(cached.content).not.toContain("Recover indigo");
  const before = store.getChat(chatId)!.frozen_memory_epoch;
  const target = git(memoryDir, "rev-parse", "HEAD");
  crashDuringPublication(context, "UPDATE chats SET frozen_memory_epoch", "rollbackMemoryCommit(db, memoryDir, args[0]);", target);

  const revert = git(memoryDir, "rev-parse", "HEAD");
  expect(revert).not.toBe(target);
  expect(git(memoryDir, "rev-parse", "HEAD^")).toBe(target);
  expect(existsSync(join(memoryDir, ".memory-git.lock"))).toBe(true);
  expect(store.getChat(chatId)?.frozen_memory_epoch).toBe(before);
  expect(getMemoryItem(db, "recover-rule")?.status).toBe("forgotten");
  expect(readFileSync(join(memoryDir, "bots/research/MEMORY.md"), "utf8")).toContain(secret);
  expect(await brain.getFrozenPrefix(chatId)).toBe(cached);

  const reopened = openDatabase(db.filename);
  const projection = { ...context, db: reopened, secrets: [secret] };
  const history = new SqliteChatStore(reopened);
  const freshBrain = new BrainEngine({ db: reopened, store: history, hub: new InboundHub(), botId: "research",
    promptFiles: compiledPromptFiles(projection, "research") });
  const mcp = new MemoryMcpService({ db: reopened, memoryDir, botId: "research" });
  try {
    expect(await freshBrain.getFrozenPrefix(chatId)).toMatchObject({ content: cached.content, publishedRevision: cached.publishedRevision });
    expect(mcp.memorySearch({ query: "indigo" }).episodes).toEqual([]);
    const journal = () => JSON.parse(reopened.query<{ meta_json: string }>(
      "SELECT meta_json FROM reflection_cursors WHERE cursor_key = 'memory_rollback_journal'",
    ).get()!.meta_json);
    expect(journal()).toMatchObject({ status: "pending", pre_head: target, target_commit: target, expected_revert_parent: target });
    reconcileMemory(projection);
    expect(journal()).toMatchObject({ status: "complete", revert_commit: revert, refreshed_chats: 1 });
    expect(history.getChat(chatId)?.frozen_memory_epoch).toBe(before + 1);
    expect(history.getChat(unrelated.chat_id)).toEqual(unrelated);
    expect(reopened.query("SELECT summary_md FROM episodes WHERE episode_id = 'recover'").get())
      .toEqual({ summary_md: "Indigo recovery [REDACTED]" });
    expect(searchMemory(reopened, { query: "indigo", now }, { botId: "research" }).map(({ episode_id }) => episode_id))
      .toEqual(["recover-rule", row.episode_id]);
    expect(reopened.query("SELECT episode_id FROM episodes_fts").all()).toEqual([{ episode_id: row.episode_id }]);
    expect(getMemoryItem(reopened, "recover-rule")).toMatchObject({ status: "active", content_md: "Keep [REDACTED] private" });
    const published = await brain.getFrozenPrefix(chatId);
    expect(published.publishedRevision).not.toBe(cached.publishedRevision);
    expect(published.content).toContain("Keep [REDACTED] private");
    expect(published.content).not.toContain(secret);
    expect(await freshBrain.getFrozenPrefix(chatId)).toMatchObject({ content: published.content, publishedRevision: published.publishedRevision });
    expect(mcp.memorySearch({ query: "indigo" }).episodes.map(({ episode_id }) => episode_id)).toEqual(["recover-rule", row.episode_id]);
    const retained = [published.publishedRevision, cached.publishedRevision, guidanceRevision, sourceRevision];
    expect(readdirSync(join(memoryDir, ".published")).toSorted()).toEqual(retained.toSorted());
    expect(git(memoryDir, "ls-files", "--", ".published/")).toBe("");
    expect(git(memoryDir, "check-ignore", ".published/" + published.publishedRevision + "/MEMORY.md"))
      .toBe(".published/" + published.publishedRevision + "/MEMORY.md");
    for (const path of [row.md_path, "items/recover-rule.json", "bots/research/MEMORY.md"]) {
      expect(readFileSync(join(memoryDir, path), "utf8")).not.toContain(secret);
      expect(git(memoryDir, "show", "HEAD:" + path)).toContain("[REDACTED]");
    }
    const head = git(memoryDir, "rev-parse", "HEAD");
    reconcileMemory(projection);
    expect(git(memoryDir, "rev-parse", "HEAD")).toBe(head);
    expect(history.getChat(chatId)?.frozen_memory_epoch).toBe(before + 1);
    expect(git(memoryDir, "status", "--porcelain")).toBe("");
  } finally {
    await Promise.all([brain.closeAll(), freshBrain.closeAll()]);
    reopened.close();
  }
}), 15_000);

test("the next write compensates a killed publication and preserves unrelated staging", () => fixture((context) => {
  const { db, memoryDir } = context;
  distillEpisode(context, episode("baseline"));
  const head = git(memoryDir, "rev-parse", "HEAD");
  writeFileSync(join(memoryDir, "unrelated.txt"), "leave me staged\n");
  git(memoryDir, "add", "--", "unrelated.txt");
  crashDuringPublication(context, "INSERT INTO reflection_cursors", "distillEpisode({ db, memoryDir }, JSON.parse(args[0]));",
    JSON.stringify(episode("abandoned", { summaryMd: "Only the unpublished episode mentions amber" })));
  expect(git(memoryDir, "rev-parse", "HEAD")).not.toBe(head);
  expect(searchMemory(db, { query: "amber", now })).toEqual([]);
  distillEpisode(context, episode("later"));
  expect(git(memoryDir, "rev-parse", "HEAD^")).toBe(head);
  expect(git(memoryDir, "diff", "--cached", "--name-only")).toBe("unrelated.txt");
  expect(git(memoryDir, "show", ":unrelated.txt")).toBe("leave me staged");
  expect(db.query("SELECT episode_id FROM episodes ORDER BY episode_id").all())
    .toEqual([{ episode_id: "baseline" }, { episode_id: "later" }]);
  expect(git(memoryDir, "ls-files", "--", "*abandoned.md")).toBe("");
  expect(existsSync(join(memoryDir, "episodes", "2026-12", "abandoned.md"))).toBe(false);
  expect(existsSync(join(memoryDir, ".git", "herdr-memory-write.json"))).toBe(false);
}));

for (const committed of [false, true]) {
  test("startup prunes published views after an interrupted " + (committed ? "committed" : "uncommitted") + " write", () => fixture((context) => {
    const { db, memoryDir } = context;
    const published = join(memoryDir, ".published");
    const journal = join(memoryDir, ".git", "herdr-memory-write.json");
    const guidance = "Keep the startup guidance visible.";
    mkdirSync(memoryDir);
    writeFileSync(join(memoryDir, "MEMORY.md"), "# MEMORY\n\n" + guidance + "\n");
    for (const id of ["first", "second", "third"]) distillEpisode(context, episode(id));
    const head = git(memoryDir, "rev-parse", "HEAD");
    const before = readPublishedRevision(db);
    expect(readdirSync(published)).toHaveLength(4);

    if (committed) {
      // Commit the fifth view and leave the filesystem as it was before pruning.
      withMemoryLock(memoryDir, undefined, (repo) => db.transaction(() => publishMemoryViews(db, repo)).immediate());
      expect(readPublishedRevision(db)).not.toBe(before);
    } else {
      crashDuringPublication(context, "memory_published_rev", "distillEpisode({ db, memoryDir }, JSON.parse(args[0]));",
        JSON.stringify(episode("abandoned")));
      expect(readPublishedRevision(db)).toBe(before);
      expect(git(memoryDir, "rev-parse", "HEAD")).not.toBe(head);
    }
    expect(existsSync(journal)).toBe(!committed);
    expect(readdirSync(published)).toHaveLength(5);
    mkdirSync(join(published, ".tmp-orphaned"));
    const history = db.query<{ meta_json: string }>("SELECT meta_json FROM reflection_cursors WHERE cursor_key = 'memory_published_history'").get()!;
    const retained: string[] = JSON.parse(history.meta_json);
    expect(retained).toHaveLength(4);

    reconcileMemory(context);

    expect(readdirSync(published).toSorted()).toEqual(retained.toSorted());
    const view = readCompiledMemory(db, memoryDir, "main");
    expect(view.revision).toBe(retained[0]);
    expect(view.content).toContain(guidance);
    expect(git(memoryDir, "rev-parse", "HEAD")).toBe(head);
    expect(existsSync(journal)).toBe(false);
  }));
}

test("failed SQLite projection compensates a Git revert and preserves chat epochs", () => fixture((context, store) => {
  const { db, memoryDir } = context;
  store.ensureChat({ chat_id: "default" });
  const unrelated = store.ensureChat({ chat_id: "research:home", bot_id: "research" });
  const kept = distillEpisode(context, episode("kept"));
  const forgotten = distillEpisode(context, episode("rollback", { summaryMd: "A transient fixture uniqueviolet" }));
  const commit = git(memoryDir, "rev-parse", "HEAD");
  const before = store.getChat("default");
  db.exec("CREATE TRIGGER fail_rollback BEFORE UPDATE OF frozen_memory_epoch ON chats BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;");
  expect(() => rollbackMemoryCommit(db, memoryDir, commit)).toThrow("fixture failure");
  expect(git(memoryDir, "rev-parse", "HEAD")).toBe(commit);
  expect(git(memoryDir, "status", "--porcelain")).toBe("");
  expect(existsSync(join(memoryDir, forgotten.md_path))).toBe(true);
  expect(store.getChat("default")).toEqual(before);
  expect(searchMemory(db, { query: "uniqueviolet", now })).toHaveLength(1);
  db.exec("DROP TRIGGER fail_rollback");
  const reverted = rollbackMemoryCommit(db, memoryDir, commit);
  expect(reverted.refreshed_chats).toBe(1);
  expect(existsSync(join(memoryDir, forgotten.md_path))).toBe(false);
  expect(existsSync(join(memoryDir, kept.md_path))).toBe(true);
  expect(searchMemory(db, { query: "uniqueviolet", now })).toEqual([]);
  expect(store.getChat("default")?.frozen_memory_epoch).toBe(before!.frozen_memory_epoch + 1);
  expect(store.getChat(unrelated.chat_id)).toEqual(unrelated);
}));

test("revert conflicts restore the pre-attempt Git state and leave SQLite untouched", () => fixture((context, store) => {
  const { db, memoryDir } = context;
  store.ensureChat({ chat_id: "default" });
  distillEpisode(context, episode("first", { gitCommits: [scope, observedVersion("1.3.10")] }));
  const first = runReflection(context, { now });
  distillEpisode(context, episode("second", { gitCommits: [scope, observedVersion("1.3.11")] }));
  const second = runReflection(context, { now: now + DAY });
  const ledger = db.query("SELECT * FROM memory_items ORDER BY item_id").all();
  const chat = store.getChat("default");
  const head = git(memoryDir, "rev-parse", "HEAD");
  expect(second.commit).toBe(head);
  expect(() => rollbackMemoryCommit(db, memoryDir, first.commit!)).toThrow("Memory git revert failed");
  expect(git(memoryDir, "rev-parse", "HEAD")).toBe(head);
  expect(git(memoryDir, "status", "--porcelain")).toBe("");
  expect(existsSync(join(memoryDir, ".git", "REVERT_HEAD"))).toBe(false);
  expect(db.query("SELECT * FROM memory_items ORDER BY item_id").all()).toEqual(ledger);
  expect(store.getChat("default")).toEqual(chat);
}));

for (const mode of ["rollback deletion", "rollback replacement", "undo replacement"] as const) {
  test(mode + " withdraws dependent evidence even when the Git target changes only the source episode", () => fixture((context) => {
    const { db, memoryDir } = context;
    const repo = "a".repeat(16);
    const gitCommits = [episodeScopeRecord({ bot_id: "main", scope: "repo_shared", canonical_repo_id: repo, source: "transcript" })];
    const original = episode("source", { title: "Previous viridian evidence", summaryMd: "Prior source body", gitCommits });
    distillEpisode(context, episode("anecdote", { verifiedLevel: "unverified", gitCommits }));
    if (mode !== "rollback deletion") distillEpisode(context, original);
    const publishDependents = () => commitMemoryChanges(context, "memory: derive recovery guidance", () => {
      for (const [id, evidence_episodes] of [["sole", ["source"]], ["mixed", ["source", "anecdote"]]] as const) {
        upsertMemoryItem(db, { item_id: id, scope: "repo_shared", canonical_repo_id: repo, kind: "decision",
          title: "Cobalt guidance " + id, content_md: "Use the recovery procedure", verified_level: "verified", evidence_episodes: [...evidence_episodes] });
      }
      return { dirty: true, value: undefined };
    });
    if (mode === "undo replacement") publishDependents();
    // Keep the undo target source-only. Replacing a body now withdraws any existing dependents in the same commit.
    const source = distillEpisode(context, { ...original, title: "Current saffron evidence",
      summaryMd: mode === "undo replacement" ? original.summaryMd : "Updated source body" });
    const target = git(memoryDir, "rev-parse", "HEAD");
    expect(git(memoryDir, "diff-tree", "--no-commit-id", "--name-only", "-r", target)).toBe(source.md_path);
    if (mode !== "undo replacement") publishDependents();
    const view = () => readCompiledMemory(db, memoryDir, "main", repo);
    const before = view();
    expect(before.content).toContain("[verified] Cobalt guidance sole");
    expect(before.content).toContain("[verified] Cobalt guidance mixed");
    const indexed = (word: string) => db.query("SELECT episode_id FROM episodes_fts WHERE episodes_fts MATCH ?")
      .all(memoryTokens(word).join(" "));
    expect(indexed("saffron")).toEqual([{ episode_id: "source" }]);

    if (mode === "undo replacement") expect(undoLastMemoryCommit(context)).toBe(true);
    else expect(rollbackMemoryCommit(db, memoryDir, target).reverted).toBe(target);

    const deleted = mode === "rollback deletion";
    expect(db.query("SELECT title, summary_md, verified_level FROM episodes WHERE episode_id = 'source'").get())
      .toEqual(deleted ? null : { title: original.title, summary_md: original.summaryMd, verified_level: "verified" });
    expect(indexed("saffron")).toEqual([]);
    expect(indexed("viridian")).toEqual(deleted ? [] : [{ episode_id: "source" }]);
    expect(getMemoryItem(db, "sole")).toMatchObject({ status: "forgotten", verified_level: "unverified", evidence_episodes_json: "[]" });
    const remaining = { status: "active", verified_level: "unverified", evidence_episodes_json: '["anecdote"]' };
    expect(getMemoryItem(db, "mixed")).toMatchObject(remaining);
    expect(existsSync(join(memoryDir, "items/sole.json"))).toBe(false);
    expect(readMemoryItemDocument(readFileSync(join(memoryDir, "items/mixed.json"), "utf8"))).toMatchObject(remaining);
    expect(git(memoryDir, "show", "HEAD:items/mixed.json")).toContain('"verified_level": "unverified"');
    expect(searchMemory(db, { query: "cobalt", canonicalRepoId: repo, now }, { botId: "main", repoIds: new Set([repo]) }))
      .toMatchObject([{ episode_id: "mixed", verified_level: "unverified" }]);
    const after = view();
    expect(after.revision).not.toBe(before.revision);
    expect(after.content).not.toContain("Cobalt guidance sole");
    expect(after.content).toContain("[unverified] Cobalt guidance mixed");
    const path = repoKnowledgePath(repo);
    expect(readFileSync(join(memoryDir, ".published", after.revision!, path))).toEqual(readFileSync(join(memoryDir, path)));
    expect(readFileSync(join(memoryDir, ".published", before.revision!, path), "utf8")).toContain("[verified] Cobalt guidance mixed");
  }), 15_000);
}

test("rollback preserves supplementary characters at the restored title and body limits", () => fixture((context) => {
  const { db, memoryDir } = context;
  const title = "a".repeat(255) + "🧭";
  const content_md = "b".repeat(7999) + "🌱";
  const input = { item_id: "unicode", scope: "bot_private", kind: "workflow", title, content_md } as const;
  commitMemoryChanges(context, "memory: save Unicode guidance", () => ({ dirty: true, value: upsertMemoryItem(db, input) }));
  const { commit } = commitMemoryChanges(context, "memory: replace Unicode guidance", () => ({ dirty: true,
    value: upsertMemoryItem(db, { ...input, title: "Replacement", content_md: "New body", operation: "UPDATE" }) }));
  rollbackMemoryCommit(db, memoryDir, commit!);
  expect(getMemoryItem(db, "unicode")).toMatchObject({ title, content_md });
  expect(readMemoryItemDocument(readFileSync(join(memoryDir, "items/unicode.json"), "utf8"))).toMatchObject({ title, content_md });
}));

test("Brain refreshes a frozen prefix and repeats asynchronous recall after a same-epoch publication", () => fixture(async (context, store) => {
  const { db } = context;
  const source = episode("anchor", { summaryMd: "Cinnabar source before publication" });
  distillEpisode(context, source);
  const publishGuidance = (content_md: string) => commitMemoryChanges(context, "memory: update guidance", () => ({ dirty: true,
    value: upsertMemoryItem(db, { item_id: "cinnabar", scope: "bot_private", kind: "workflow",
      title: "Cinnabar guidance", content_md, operation: getMemoryItem(db, "cinnabar") ? "UPDATE" : undefined }) }));
  publishGuidance("Old frozen guidance");
  const fetchRecall = new FtsMemoryRecallProvider(db);
  const firstRecall = Promise.withResolvers<void>();
  const releaseRecall = Promise.withResolvers<void>();
  const requests: ModelStreamRequest[] = [];
  let recalls = 0;
  const brain = new BrainEngine({ db, store, hub: new InboundHub(), promptFiles: compiledPromptFiles(context), memoryRecall: {
    async recall(query) {
      const hits = await fetchRecall.recall(query);
      if (++recalls === 1) {
        firstRecall.resolve();
        await releaseRecall.promise;
      }
      return hits;
    },
  }, modelProvider: { id: "deterministic", async *stream(request) { requests.push(request); yield { kind: "delta", text: "ok" }; } } });

  try {
    const before = await brain.getFrozenPrefix("default");
    expect(before.content).toContain("Old frozen guidance");
    const turn = brain.enqueueTurn({ client_msg_id: "same-epoch", text: "cinnabar" });
    await firstRecall.promise;
    distillEpisode(context, { ...source, summaryMd: "Cinnabar source after publication" });
    publishGuidance("New frozen guidance");
    releaseRecall.resolve();
    expect((await turn.done).status).toBe("succeeded");
    const after = await brain.getFrozenPrefix("default");
    expect(after.epoch).toBe(before.epoch);
    expect(after.publishedRevision).not.toBe(before.publishedRevision);
    expect(after.hash).not.toBe(before.hash);
    expect(recalls).toBe(2);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.frozenPrefix).toBe(after.content);
    expect(requests[0]?.frozenPrefix).toContain("New frozen guidance");
    expect(requests[0]?.dynamicContext).toContain("Cinnabar source after publication");
    expect(requests[0]?.dynamicContext).not.toContain("Cinnabar source before publication");
  } finally {
    releaseRecall.resolve();
    await brain.closeAll();
  }
}), 15_000);

function publishScopedPrefix({ db, memoryDir }: ReflectionContext, repo: string, version: string): void {
  commitMemoryChanges({ db, memoryDir }, "memory: publish scoped prefix", () => {
    for (const [item_id, canonical_repo_id] of [["global", null], ["scoped", repo]] as const) {
      upsertMemoryItem(db, { item_id, canonical_repo_id, scope: "bot_private", kind: "workflow", title: item_id,
        content_md: version + " " + item_id, operation: getMemoryItem(db, item_id) ? "UPDATE" : undefined });
    }
    db.run("UPDATE chats SET frozen_memory_epoch = frozen_memory_epoch + 1 WHERE chat_id = 'default'");
    return { dirty: true, value: undefined };
  });
}

for (const initial of ["published", "legacy"] as const) {
  test("Brain reads one SQLite snapshot and retries drift from a " + initial + " view", () => fixture(async (context, store) => {
    const { db, memoryDir } = context;
    const repo = "a".repeat(16);
    store.ensureChat({ chat_id: "default", scope_repo: repo });
    publishScopedPrefix(context, repo, "Before");
    if (initial === "legacy") db.run("DELETE FROM reflection_cursors WHERE cursor_key = 'memory_published_rev'");
    const previousRevision = readPublishedRevision(db);
    const previousEpoch = store.getChat("default")!.frozen_memory_epoch;
    const writer = openDatabase(db.filename);
    const writerContext = { ...context, db: writer };
    const prompts = compiledPromptFiles(writerContext);
    const brain = new BrainEngine({ db, store, hub: new InboundHub(), promptFiles: prompts });
    const attempts: { readonly epoch: number | undefined; readonly revision?: string | null; readonly memory: string }[] = [];
    const getChat = store.getChat.bind(store);
    let replaced = false;
    store.getChat = (chatId) => {
      const chat = getChat(chatId);
      if (db.inTransaction && !replaced) {
        replaced = true;
        if (initial === "legacy") {
          reconcileMemory(writerContext);
          writeFileSync(join(memoryDir, "MEMORY.md"), "Unpublished worktree rule");
        } else publishScopedPrefix(writerContext, repo, "After");
      }
      return chat;
    };
    const readPrompt = prompts.readCompiledPrompt.bind(prompts);
    prompts.readCompiledPrompt = (chat, connection) => {
      expect(connection).toBe(db);
      expect(db.inTransaction).toBe(true);
      const view = readPrompt(chat, connection)!;
      attempts.push({ epoch: chat?.frozen_memory_epoch, revision: view.revision, memory: view.memory });
      return view;
    };
    try {
      const result = await brain.getFrozenPrefix("default");
      expect(attempts).toHaveLength(2);
      expect(attempts[0]).toMatchObject({ epoch: previousEpoch, revision: previousRevision });
      expect(attempts[0]?.memory).toContain("Before scoped");
      expect(attempts[0]?.memory).toContain(initial === "legacy" ? "Unpublished worktree rule" : "Before global");
      const revision = readPublishedRevision(writer);
      expect(revision).not.toBe(previousRevision);
      expect(result.publishedRevision).toBe(revision);
      expect(result.epoch).toBe(previousEpoch + (initial === "published" ? 1 : 0));
      const label = initial === "published" ? "After" : "Before";
      expect(result.content).toContain(label + " global");
      expect(result.content).toContain(label + " scoped");
      expect(result.content).not.toContain("Unpublished worktree rule");
      if (initial === "published") expect(result.content).not.toContain("Before");
    } finally {
      await brain.closeAll();
      writer.close();
    }
  }), 15_000);
}

test("standalone compiled reads retry when an in-flight version directory has been pruned", () => fixture((context) => {
  const { db, memoryDir } = context;
  const repo = "a".repeat(16);
  publishScopedPrefix(context, repo, "Version 0");
  const oldRevision = readPublishedRevision(db);
  const cursor = db.query<{ meta_json: string }>("SELECT meta_json FROM reflection_cursors WHERE cursor_key = ?");
  const getCursor = cursor.get.bind(cursor);
  const writer = openDatabase(db.filename);
  let replaced = false;
  cursor.get = (key) => {
    const row = getCursor(key);
    if (key === "memory_published_rev" && !replaced) {
      replaced = true;
      for (let i = 1; i <= 4; i++) publishScopedPrefix({ ...context, db: writer }, repo, "Version " + i);
      expect(existsSync(join(memoryDir, ".published", oldRevision!))).toBe(false);
    }
    return row;
  };
  try {
    const view = readCompiledMemory(db, memoryDir, "main", repo);
    expect(view.revision).toBe(readPublishedRevision(writer));
    expect(view.content).toContain("Version 4 global");
    expect(view.content).toContain("Version 4 scoped");
    expect(view.content).not.toContain("Version 0");
  } finally { cursor.get = getCursor; writer.close(); }
}), 15_000);

test("Brain stops reading after three consecutive publication changes", () => fixture(async (context, store) => {
  const { db } = context;
  const repo = "a".repeat(16);
  store.ensureChat({ chat_id: "default", scope_repo: repo });
  publishScopedPrefix(context, repo, "Version 0");
  const writer = openDatabase(db.filename);
  const prompts = compiledPromptFiles(context);
  const brain = new BrainEngine({ db, store, hub: new InboundHub(), promptFiles: prompts });
  let attempts = 0;
  const loadSoul = prompts.loadSoul.bind(prompts);
  prompts.loadSoul = async () => {
    publishScopedPrefix({ ...context, db: writer }, repo, "Version " + ++attempts);
    return loadSoul();
  };
  try {
    await expect(brain.getFrozenPrefix("default")).rejects.toThrow("Memory publication changed during prefix read");
    expect(attempts).toBe(3);
    prompts.loadSoul = loadSoul;
    expect((await brain.getFrozenPrefix("default")).content).toContain("Version 3 scoped");
  } finally {
    await brain.closeAll();
    writer.close();
  }
}), 15_000);

test("compiled readers verify exact UTF-8 bytes and use only the selected publication", () => fixture(async (context, store) => {
  const { db, memoryDir } = context;
  const rev = "abcdef12";
  const viewDir = join(memoryDir, ".published", rev);
  const repo = "a".repeat(16);
  const paths = ["MEMORY.md", "bots/review/MEMORY.md", repoKnowledgePath(repo), "USER.md"];
  const document = (body: string) => "<!-- content_hash: " + createHash("sha256").update(body, "utf8").digest("hex") + " -->\r\n" + body;
  const writeView = (root: string, file: string, content: string) => {
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  for (const path of paths) {
    writeView(memoryDir, path, document("# Worktree\r\n- Worktree only " + path + "\r\n"));
    writeView(viewDir, path, document("# Published\r\n- 已发布 🧭 " + path + "\r\n"));
  }
  writeFileSync(join(memoryDir, "..", "local-MEMORY.md"), "Local fallback memory");
  const brain = new BrainEngine({ db, store, hub: new InboundHub(), promptFiles: compiledPromptFiles(context) });
  const mcp = new MemoryMcpService({ db, memoryDir });
  const knowledge = () => mcp.repoPitfalls({ canonical_repo_id: repo });
  const preferences = () => mcp.memorySearch({ query: "guidance" }).user_preferences;
  const select = (meta: string) => db.run(
    "INSERT INTO reflection_cursors(cursor_key, last_run_at, meta_json) VALUES ('memory_published_rev', 1, ?) "
    + "ON CONFLICT(cursor_key) DO UPDATE SET meta_json=excluded.meta_json", meta,
  );
  const expectNoCompiledView = async () => {
    const { content } = await brain.getFrozenPrefix("default");
    expect(content).toContain("Local fallback memory");
    expect(content).not.toContain("Worktree only");
    expect(content).not.toContain("已发布");
    expect(knowledge()).toMatchObject({ knowledge_md: "", user_preferences: "" });
    expect(preferences()).toBe("");
    expect(readCompiledMemory(db, memoryDir, "review").content).toBe("");
  };
  try {
    expect((await brain.getFrozenPrefix("default")).content).toContain("Worktree only MEMORY.md");
    expect(knowledge().knowledge_md).toContain("Worktree only knowledge/");
    expect(preferences()).toContain("Worktree only USER.md");
    select(JSON.stringify({ rev }));
    const published = await brain.getFrozenPrefix("default");
    expect(published.publishedRevision).toBe(rev);
    expect(published.content).toContain("已发布 🧭 MEMORY.md");
    expect(published.content).toContain("已发布 🧭 USER.md");
    expect(published.content).not.toContain("Worktree only");
    expect(knowledge().knowledge_md).toContain("已发布 🧭 knowledge/");
    expect(preferences()).toContain("已发布 🧭 USER.md");
    expect(readCompiledMemory(db, memoryDir, "review").content).toContain("已发布 🧭 bots/review/MEMORY.md");

    // The visible text is identical, but changing line endings changes the hashed body bytes.
    for (const path of paths) {
      const target = join(viewDir, path);
      writeFileSync(target, readFileSync(target, "utf8").replaceAll("\r\n", "\n"));
    }
    await expectNoCompiledView();
    select(JSON.stringify({ rev: "deadbeef" }));
    await expectNoCompiledView();
    select(JSON.stringify({ rev: "../invalid" }));
    await expectNoCompiledView();
  } finally { await brain.closeAll(); }
}));
