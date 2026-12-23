import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildOrcaBoardPayload } from "../../src/chat/board-routes.ts";
import { HerdrLocalChannelAdapter } from "../../src/chat/channel.ts";
import { SqliteChatStore } from "../../src/chat/contracts.ts";
import { loadConfig, type BotConfig } from "../../src/core/config.ts";
import { openDatabase, saveEpisode } from "../../src/core/db.ts";
import { ensureEvolutionTables } from "../../src/evolution/evaluator.ts";
import { ensureWorkerStorage } from "../../src/worker/dispatcher.ts";
import { actOnOrcaItem, buildOrcaBoardSnapshot, createOrcaItem, discoverBots } from "../../src/core/orca-board.ts";

const scratch = resolve(import.meta.dir, "../../.tmp-tests");
const now = 100_000_000;

describe("Orca board domain", () => {
  let root: string;
  let config: BotConfig;
  let db: Database;

  beforeEach(() => {
    mkdirSync(scratch, { recursive: true });
    root = mkdtempSync(join(scratch, "board-"));
    config = loadConfig({ HERDR_BOT_CONFIG_DIR: join(root, "config"), HERDR_BOT_STATE_DIR: join(root, "state") });
    db = openDatabase(":memory:");
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
    try { rmdirSync(scratch); } catch (error) {
      if (!["ENOENT", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  });

  function addBot(id: string, soul: string, toml?: string) {
    const dir = join(config.configDir, "bots", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SOUL.md"), soul);
    if (toml !== undefined) writeFileSync(join(dir, "bot.toml"), toml);
    return dir;
  }

  function chat(id: string, updatedAt: number, channel = "herdr_local") {
    db.run("INSERT INTO chats(chat_id, channel, created_at, updated_at) VALUES (?, ?, 1, ?)", id, channel, updatedAt);
  }

  function worker(id: string, terminal: string, closedAt: number | null, current = 1) {
    db.run("INSERT INTO bot_work(work_id,source,external_id,generation,run_id,attempt_id,host_id,terminal_id,human_kept,current,created_at,closed_at) VALUES (?, 'codex', ?, 1, ?, ?, 'host', ?, 1, ?, ?, ?)",
      id, "Fix " + id, id, "attempt-" + id, terminal, current, now - 100, closedAt);
  }

  function episode(id: string, index: number, path: string, verified: "verified" | "pitfall" | "unverified", deleted = false) {
    saveEpisode(db, { episode_id: id, host_id: "local", space_id: "space", repo_slug: "repo", harness: "codex",
      title: id, goal: "", verified_level: verified, summary_md: "ledger preview secret-token", pitfalls_md: null,
      user_corrections_json: null, git_commits_json: null, md_path: path, created_at: index, deleted_at: deleted ? now : null });
  }

  it("discovers main first and reads TOML metadata with a SOUL fallback", () => {
    addBot("review", "# Review fallback\n\nHelp with\nreviews.\n\nAnother paragraph.", 'name = "Review Bot"\n');
    addBot("ops", "# Operations\n\nOperational help.\n", "[invalid");
    addBot(".hidden", "# Hidden\n");
    symlinkSync(join(config.configDir, "bots", "ops"), join(config.configDir, "bots", "symlink"));
    const bots = discoverBots(config);
    expect(bots.map(({ botId, name, description }) => ({ botId, name, description }))).toEqual([
      { botId: "main", name: "Herdr Bot", description: "Prefer verified evidence and respect the memory policy of each Space." },
      { botId: "ops", name: "Operations", description: "Operational help." },
      { botId: "review", name: "Review Bot", description: "Help with reviews." },
    ]);
    expect(Object.isFrozen(bots) && Object.isFrozen(bots[0])).toBe(true);
    rmSync(join(config.configDir, "bots"), { recursive: true });
    expect(discoverBots(config).map(({ name }) => name)).toEqual(["Herdr Bot"]);
  });

  it("splits all four lanes without duplicating Workers and keeps short IDs across pagination", () => {
    chat("default", 100);
    worker("linked", "t1", null);
    worker("unlisted", "t2", null);
    worker("recent", "t3", now - 10, 0);
    worker("old", "t4", now - 86_400_001, 0);
    createOrcaItem(db, { itemId: "gate", title: "Approve", kind: "skill_proposal", status: "needs_you", now: 101,
      payload: { choices: ["yes", "no"], skill_slug: "lint", version: 2 } });
    createOrcaItem(db, { itemId: "started", title: "Run", status: "working", now: 102, payload: { work_id: "linked" } });
    createOrcaItem(db, { itemId: "next", title: "Plan", now: 103 });
    createOrcaItem(db, { itemId: "finished", title: "Done", status: "done", now: 104 });
    createOrcaItem(db, { itemId: "abandoned", title: "Canceled", status: "canceled", now: 105 });

    const snapshot = buildOrcaBoardSnapshot(db, config, { closedLimit: 1, now });
    const { board } = snapshot;
    const { itemId, shortId, choices, proposal } = board.needs_you[0]!;
    expect({ itemId, shortId, choices, proposal }).toEqual({
      itemId: "gate", shortId: "#1", choices: ["yes", "no"], proposal: { skill_slug: "lint", version: 2 },
    });
    expect(board.in_progress.map((item) => item.itemId)).toEqual(["unlisted", "started"]);
    expect(board.planned.map((item) => item.itemId)).toEqual(["next"]);
    expect(board.closed.map((item) => [item.itemId, item.shortId])).toEqual([["abandoned", "#5"]]);
    expect(board.remainingClosedCount).toBe(1);
    const { botId, needsYouCount, workingCount, badgeCount } = snapshot.bots[0]!;
    expect({ botId, needsYouCount, workingCount, badgeCount }).toEqual({ botId: "main", needsYouCount: 1, workingCount: 2, badgeCount: 3 });
    const workers = snapshot.bots[0]!.homeChat.workers;
    expect(workers.map((entry) => entry.workId).sort()).toEqual(["linked", "recent", "unlisted"]);
    expect(workers.find((entry) => entry.workId === "linked")).toEqual({
      workId: "linked", title: "Run", branch: "bot/linked", agent: "codex", terminalId: "t1", status: "working", humanKept: true, createdAt: now - 100,
    });
    expect(Object.isFrozen(board.in_progress) && Object.isFrozen(board.needs_you[0]!.choices)).toBe(true);
    expect(Object.isFrozen(snapshot.bots[0]!.homeChat.workers[0])).toBe(true);
    const expanded = buildOrcaBoardSnapshot(db, config, { closedLimit: 10, now });
    expect(expanded.board.closed.map((item) => item.shortId)).toEqual(["#5", "#4"]);
    expect(buildOrcaBoardSnapshot(db, config, { closedLimit: 0, now }).board.remainingClosedCount).toBe(2);
  });

  it("isolates Bot namespaces and renders the latest turn in a bounded single line", () => {
    addBot("review", "# Reviewer\n\nReviews pull requests.");
    chat("main", 50);
    chat("legacy-topic", 70, "external");
    chat("review:home", 60);
    chat("review:older", 80);
    chat("review:recent", 90);
    db.run("INSERT INTO chat_turns(turn_id, chat_id, client_msg_id, user_text, status, reply_md) VALUES (?, ?, ?, ?, 'succeeded', ?)",
      "turn-1", "review:recent", "test-1", "Start review", "Review approved\n" + "界".repeat(100));
    db.run("INSERT INTO chat_turns(turn_id, chat_id, client_msg_id, user_text, status) VALUES (?, ?, ?, ?, 'queued')",
      "turn-2", "legacy-topic", "test-2", "Unanswered request");
    ensureWorkerStorage(db);
    worker("review-live", "t8", null);
    db.run("INSERT INTO bot_worker_attempts(work_id,chat_id,repo_path,worktree_path,attempt_path,last_activity_at,fingerprint_json) VALUES (?, ?, 'repo','tree','attempt', ?, ?)",
      "review-live", "review:home", now, JSON.stringify({ expected_app: "agy" }));
    createOrcaItem(db, { chatId: "review:home", itemId: "review-only", title: "Review task", now: 65 });
    createOrcaItem(db, { itemId: "main-only", title: "Main task", now: 40 });

    const snapshot = buildOrcaBoardSnapshot(db, config, { botId: "review", now });
    const [main, review] = snapshot.bots;
    expect(main?.homeChat).toEqual({ chatId: "default", updatedAt: 50, workers: [] });
    const { chatId, summary, channel } = main!.threads[0]!;
    expect({ chatId, summary, channel }).toEqual({ chatId: "legacy-topic", summary: "Unanswered request", channel: "external" });
    const home = review!.homeChat;
    expect([home.chatId, home.updatedAt]).toEqual(["review:home", 60]);
    expect(home.workers.map(({ workId, agent }) => ({ workId, agent }))).toEqual([{ workId: "review-live", agent: "agy" }]);
    expect(review?.threads.map((thread) => thread.chatId)).toEqual(["review:recent", "review:older"]);
    expect(review?.subtitle).toBe("Review approved " + "界".repeat(63) + "…");
    expect(review?.subtitle).toHaveLength(80);
    expect(snapshot.board.planned.map((item) => item.itemId)).toEqual(["review-only"]);
    expect(buildOrcaBoardSnapshot(db, config).board.planned.map((item) => item.itemId)).toEqual(["main-only"]);
    expect(() => buildOrcaBoardSnapshot(db, config, { botId: "../review" })).toThrow(/bot/i);
  });

  it("projects the configured Worker agent and falls back to source for legacy Board records", () => {
    chat("default", now);
    worker("current", "t1", null);
    worker("legacy", "t2", null);
    worker("empty", "t3", null);
    worker("non-text", "t4", null);
    for (const [itemId, agent] of [["current", "agy"], ["empty", ""], ["non-text", 1]] as const) {
      createOrcaItem(db, { itemId, chatId: "default", title: itemId, status: "working", payload: { agent } });
    }

    const board = buildOrcaBoardPayload({ db, botDir: config.botDir, memoryDir: config.memoryDir,
      store: new SqliteChatStore(db), localAdapter: new HerdrLocalChannelAdapter() }) as {
        bots: { home_chat: { workers: { work_id: string; agent: string }[] } }[];
      };
    const agents = Object.fromEntries(board.bots[0]!.home_chat.workers.map(({ work_id, agent }) => [work_id, agent]));
    expect(agents).toEqual({ current: "agy", legacy: "codex", empty: "codex", "non-text": "codex" });
  });

  it("summarizes active versions and provides safe redacted previews of the latest five memories", () => {
    config = loadConfig({ HERDR_BOT_CONFIG_DIR: config.configDir, HERDR_BOT_STATE_DIR: config.stateDir });
    config = { ...config, bot: { ...config.bot, dlp: { secrets: ["secret-token"] } } };
    writeFileSync(join(config.botDir, "SOUL.md"), "# Bot\n\nsecret-token\n");
    writeFileSync(join(config.memoryDir, "USER.md"), "password=private-value");
    const outside = join(root, "outside.md");
    writeFileSync(outside, "outside should never be read");
    rmSync(join(config.botDir, "MEMORY.md"));
    symlinkSync(outside, join(config.botDir, "MEMORY.md"));
    writeFileSync(join(config.memoryDir, "real.md"), "saved preview secret-token");
    symlinkSync(outside, join(config.memoryDir, "link.md"));
    episode("real", 7, "real.md", "verified");
    episode("absolute", 6, join(config.memoryDir, "real.md"), "verified");
    episode("link", 5, "link.md", "pitfall");
    episode("escape", 4, "../../outside.md", "unverified");
    episode("missing", 3, "missing.md", "unverified");
    episode("older", 2, "older.md", "pitfall");
    episode("deleted", 9, "deleted.md", "verified", true);
    db.run("INSERT INTO skills_registry VALUES ('global', 1, 'script', '*', 'active', 'test', 'manifest', '[]', 1), ('scoped', 2, 'skill', 'repo', 'active', 'test', 'manifest', '[]', 2), ('fallback', 1, 'skill', 'repo', 'active', 'test', 'manifest', '[]', 3), ('draft', 1, 'sop', '*', 'shadow', 'test', 'manifest', '[]', 4)");
    db.run("INSERT INTO autonomy_grants(skill_slug,repo_scope,level,active_version,updated_at) VALUES ('global','*',4,1,1), ('scoped','repo',3,2,1), ('scoped','*',4,1,1), ('fallback','repo',4,2,1)");
    ensureEvolutionTables(db);
    db.run("INSERT INTO evolution_runs(run_id,skill_slug,repo_scope,category,level,autonomous,oracle_passed,created_at) VALUES ('run','scoped','repo','test',3,1,1,1)");

    const { transparentFiles: files, skillsAndStats } = buildOrcaBoardSnapshot(db, config);
    expect(skillsAndStats.episodes).toEqual({ total: 6, verified: 2, pitfall: 2 });
    expect(skillsAndStats.skills.map(({ skillSlug, level }) => [skillSlug, level]).sort()).toEqual([["fallback", 1], ["global", 4], ["scoped", 3]]);
    const { totalRuns, independentCompletionRate } = skillsAndStats.stats;
    expect({ totalRuns, independentCompletionRate }).toEqual({ totalRuns: 1, independentCompletionRate: 1 });
    expect(files.soul).toEqual({ path: join(config.botDir, "SOUL.md"), exists: true, preview: "# Bot\n\n[REDACTED]" });
    expect(files.memory).toEqual({ path: join(config.botDir, "MEMORY.md"), exists: false, preview: "" });
    expect(files.user.preview).toBe("password=[REDACTED]");
    expect(files.episodes.map((item) => item.episodeId)).toEqual(["real", "absolute", "link", "escape", "missing"]);
    const { path, exists, preview } = files.episodes[0]!;
    expect({ path, exists, preview }).toEqual({ path: join(config.memoryDir, "real.md"), exists: true, preview: "saved preview [REDACTED]" });
    expect(files.episodes.slice(2).map(({ preview }) => preview)).toEqual(Array(3).fill("ledger preview [REDACTED]"));
    expect(files.episodes[3]?.path).toBeNull();
    expect(JSON.stringify(files)).not.toMatch(/secret-token|private-value|outside should never be read/);
    expect(Object.isFrozen(files.episodes[0]) && Object.isFrozen(skillsAndStats.stats.byCategory)).toBe(true);
  });

  it("guards item transitions with versions and records the approved choice", () => {
    const planned = createOrcaItem(db, { title: "  Implement task  ", now: 1 });
    const started = actOnOrcaItem(db, { itemId: planned.itemId, action: "start", expectedVersion: 1 });
    const { title, status, version, shortId } = started;
    expect({ title, status, version, shortId }).toEqual({ title: "Implement task", status: "working", version: 2, shortId: planned.shortId });
    expect(() => actOnOrcaItem(db, { itemId: planned.itemId, action: "cancel", expectedVersion: 1 })).toThrow(/version/i);
    const deferred = actOnOrcaItem(db, { itemId: planned.itemId, action: "defer" });
    expect([deferred.status, deferred.version]).toEqual(["waiting", 3]);
    const closed = actOnOrcaItem(db, { itemId: planned.itemId, action: "close" });
    expect([closed.status, closed.version]).toEqual(["done", 4]);
    expect(() => actOnOrcaItem(db, { itemId: planned.itemId, action: "start" })).toThrow(/transition|closed/i);
    const approval = createOrcaItem(db, { kind: "approval", title: "Approve deploy", status: "needs_you", payload: { choices: ["yes"] } });
    expect(() => actOnOrcaItem(db, { itemId: approval.itemId, action: "start" })).toThrow(/transition|approval/i);
    expect(() => actOnOrcaItem(db, { itemId: approval.itemId, action: "approve", choice: "bad" })).toThrow(/choice/i);
    const approved = actOnOrcaItem(db, { itemId: approval.itemId, action: "approve", choice: "yes", expectedVersion: 1 });
    expect([approved.status, approved.version, approved.payload]).toEqual(["done", 2, { choices: ["yes"], choice: "yes" }]);
    const cancel = createOrcaItem(db, { title: "Cancel me" });
    const canceled = actOnOrcaItem(db, { itemId: cancel.itemId, action: "cancel" });
    expect([canceled.status, canceled.version]).toEqual(["canceled", 2]);
    const active = createOrcaItem(db, { title: "Approve this task", status: "needs_you" });
    const working = actOnOrcaItem(db, { itemId: active.itemId, action: "approve" });
    expect([working.status, working.version]).toEqual(["working", 2]);
    expect(() => actOnOrcaItem(db, { itemId: "missing", action: "close" })).toThrow(/not found/i);
    expect(() => createOrcaItem(db, { title: "  " })).toThrow(/title/i);
  });
});
