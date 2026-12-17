import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Database } from "bun:sqlite";
import { readEpisodeScope, type EpisodeRow } from "../../src/core/db.ts";
import { canonicalRepoId } from "../../src/core/repo-id.ts";
import { runReflection } from "../../src/evolution/reflection.ts";
import { searchMemory } from "../../src/memory/search.ts";
import { collectExecution, readExecution, readToolRecord, transcriptTools } from "../../src/memory/tool-evidence.ts";

const exec = promisify(execFile);
const line = (value: unknown) => JSON.stringify(value) + "\n";
const claude = (text: string, extra = {}) => ({ type: "user", message: { role: "user", content: text }, ...extra });
let root: string;
let db: Database | undefined;
beforeEach(() => { root = mkdtempSync("/tmp/hb-tail-"); });
afterEach(() => {
  db?.close();
  db = undefined;
  rmSync(root, { recursive: true, force: true });
});

async function load<T>(module: Promise<T>): Promise<T> {
  await expect(module).resolves.toBeDefined();
  return module;
}

async function setup(options = {}) {
  const { Harvester } = await load(import("../../src/memory/harvester.ts"));
  const { openDatabase } = await load(import("../../src/core/db.ts"));
  const file = join(root, "bot.sqlite");
  const ledger = openDatabase(file);
  db = ledger;
  return { ledger, file, Harvester, harvester: new Harvester(ledger, { hostId: "host-a", ...options }), openDatabase };
}

function records(ledger: Database) {
  return ledger.query<{ kind: string; text: string; byte_offset: number }>(
    "SELECT kind, text, byte_offset FROM ingest_records ORDER BY rowid",
  ).all();
}

test("checkpoints complete UTF-8 lines and resumes after a process restart without copying secrets", async () => {
  const { ledger, harvester, file, Harvester, openDatabase } = await setup({ secrets: ["approved-fixture"] });
  const path = join(root, "claude.jsonl");
  const first = line(claude("检查 sqlite 账本 🔍 api_key=fixture-value approved-fixture"));
  const pending = line(claude("稍后完成 🚀"));
  const split = Buffer.byteLength(pending) - Buffer.byteLength('🚀"}}\n') + 2;
  const pendingBytes = Buffer.from(pending);
  writeFileSync(path, Buffer.concat([Buffer.from(first), pendingBytes.subarray(0, split)]));
  const source = { harness: "claude" as const, path };
  const initial = await harvester.tail(source);
  expect(initial.imported).toBe(1);
  expect(initial.byteOffset).toBe(Buffer.byteLength(first));
  expect(records(ledger)[0]?.text).toBe("检查 sqlite 账本 🔍 api_key=[REDACTED] [REDACTED]");
  expect(await harvester.tail(source)).toEqual({ ...initial, imported: 0 });
  ledger.close();
  const restarted = openDatabase(file);
  db = restarted;
  appendFileSync(path, pendingBytes.subarray(split));
  const again = new Harvester(restarted, { hostId: "host-a" });
  expect((await again.tail(source)).imported).toBe(1);
  expect(records(restarted)).toEqual([
    { kind: "user_message", text: "检查 sqlite 账本 🔍 api_key=[REDACTED] [REDACTED]", byte_offset: 0 },
    { kind: "user_message", text: "稍后完成 🚀", byte_offset: Buffer.byteLength(first) },
  ]);
});

test("starts a distinct generation on replacement and same-inode truncation with immediate regrowth", async () => {
  const { ledger, harvester } = await setup();
  const path = join(root, "session.jsonl");
  const input = { harness: "claude" as const, path };
  writeFileSync(path, line(claude("first")));
  const first = await harvester.tail(input);
  renameSync(path, path + ".old");
  writeFileSync(path, line(claude("second")));
  const second = await harvester.tail(input);
  expect(second.sourceId).toBe(first.sourceId);
  expect(second.inodeGen).not.toBe(first.inodeGen);
  const before = statSync(path).ino;
  writeFileSync(path, line(claude("third, is larger than the previous contents")));
  expect(statSync(path).ino).toBe(before);
  const third = await harvester.tail(input);
  expect(third.inodeGen).not.toBe(second.inodeGen);
  expect(records(ledger).map(({ text, byte_offset }) => [text, byte_offset])).toEqual([
    ["first", 0], ["second", 0], ["third, is larger than the previous contents", 0],
  ]);
});

test("recognizes Codex metadata and mirrored messages, and persists interrupt-based corrections", async () => {
  const { harvester, ledger } = await setup();
  const path = join(root, "rollout.jsonl");
  const input = { harness: "codex" as const, path };
  const context = { type: "turn_context", payload: { cwd: join(root, "target-repo") } };
  const mirrored = { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "初始任务" }] } };
  writeFileSync(path, [
    { type: "session_meta", payload: { id: "session1", cwd: root } }, context, mirrored,
    { type: "event_msg", payload: { type: "user_message", message: "初始任务" } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "不要误判助手输出" }] } },
    { type: "event_msg", payload: { type: "turn_aborted", reason: "interrupted" } },
  ].map(line).join(""));
  expect((await harvester.tail(input)).imported).toBe(2);
  appendFileSync(path, line({ type: "event_msg", payload: { type: "user_message", message: "换一个实现" } }) +
    line({ type: "event_msg", payload: { type: "user_message", message: "不要改这一层" } }));
  expect((await harvester.tail(input)).imported).toBe(2);
  expect(records(ledger).map(({ kind }) => kind)).toEqual([
    "user_message", "assistant_message", "user_correction", "user_correction",
  ]);
  expect(ledger.query("SELECT native_session_id, repo_slug FROM ingest_sources").get())
    .toEqual({ native_session_id: "session1", repo_slug: "target-repo" });
});

test("keeps a growing session out of memory until completion and recognizes Codex abort markers", async () => {
  const { harvester, ledger } = await setup({ memoryDir: join(root, "memory") });
  const path = join(root, "draft.jsonl");
  const event = (message: string) => line({ type: "event_msg", payload: { type: "user_message", message } });
  const params = { harness: "codex" as const, path };
  for (const text of ["draft", "<turn_aborted>\nThe user interrupted the previous turn on purpose.\n</turn_aborted>", "change direction"]) {
    appendFileSync(path, event(text));
    await harvester.tail(params);
  }
  expect(records(ledger).map(({ kind }) => kind)).toEqual(["user_message", "user_correction"]);
  expect(ledger.query("SELECT COUNT(*) AS n FROM episodes").get()).toEqual({ n: 0 });
  await harvester.tail(params, { finalize: true });
  expect(ledger.query("SELECT COUNT(*) AS n FROM episodes").get()).toEqual({ n: 1 });
});

test("resolves a Hook terminal's Space policy before attempting to open its transcript", async () => {
  const { Harvester, ledger } = await setup();
  let terminals: readonly string[] = [];
  const hc = { get: async (terminal: string) => {
    terminals = [...terminals, terminal];
    return { address: terminal, labels: { space_id: "private" }, cwd: "/private/work" };
  } };
  const harvester = new Harvester(ledger, { hostId: "host-a", spaces: { private: { memory: "off" } } }, hc);
  const path = join(root, "private-hook.jsonl");
  writeFileSync(path, line(claude("sensitive episode")));
  const [result] = await harvester.handleHook({ harness: "claude", terminalId: "t13", payload: { transcript_path: path } });
  expect(terminals).toEqual(["t13"]);
  expect(result?.skipped).toBe(true);
  expect(ledger.query("SELECT COUNT(*) AS n FROM ingest_sources").get()).toEqual({ n: 0 });
});

test("collects the Git baseline on working and distills tracked sessions on done or terminal loss", async () => {
  const { harvester, ledger } = await setup({ memoryDir: join(root, "memory") });
  const repo = join(root, "terminal-repo");
  mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "commit", "-q", "--allow-empty", "-m", "baseline");
  const path = join(root, "terminal.jsonl");
  writeFileSync(path, line(claude("test terminal evidence")));
  const source = { harness: "claude" as const, path };
  await harvester.observeTerminal(source, { address: "t1", cwd: repo, status: { state: "working" } });
  git(repo, "commit", "-q", "--allow-empty", "-m", "terminal change");
  await harvester.observeTerminal(source, { address: "t1", cwd: repo, status: { state: "done" } });
  expect(ledger.query("SELECT verified_level FROM episodes").get()).toEqual({ verified_level: "verified" });
  appendFileSync(path, line(claude("subsequent interrupted workflow")));
  await harvester.observeTerminal(source, { address: "t1", cwd: repo, status: "working" });
  await harvester.observeTerminal({ ...source, terminalId: "t1" }, null);
  expect(ledger.query<{ summary_md: string }>("SELECT summary_md FROM episodes").get()?.summary_md).toContain("subsequent interrupted workflow");
});

test("skips opted-out spaces before storage and normalizes Antigravity structured text", async () => {
  const { harvester, ledger } = await setup({ spaces: { private: { memory: "off" } } });
  const missing = await harvester.tail({ harness: "antigravity", path: join(root, "missing.jsonl"), spaceId: "private" });
  expect(missing.skipped).toBe(true);
  const path = join(root, "agy.jsonl");
  writeFileSync(path, line({ role: "user", content: "no store" }) +
    line({ type: "session_meta", space_id: "private" }));
  expect((await harvester.tail({ harness: "antigravity", path })).skipped).toBe(true);
  expect(ledger.query("SELECT COUNT(*) AS n FROM ingest_sources").get()).toEqual({ n: 0 });
  writeFileSync(path, "bad json\n" + line({ role: "model", parts: [{ text: "ag result" }, { functionCall: { name: "skip" } }] }) +
    line({ role: "user", content: { parts: [{ text: "别改接口" }] } }));
  const input = { harness: "antigravity" as const, path };
  const concurrent = await Promise.all([harvester.tail(input), harvester.tail(input)]);
  expect(concurrent.map(({ imported }) => imported).sort()).toEqual([0, 2]);
  expect(records(ledger).map(({ kind, text }) => [kind, readToolRecord(text)])).toEqual([
    ["assistant_message", { message: "ag result", events: [{ kind: "tool_use", id: "skip", tool: "skip", files: [], anonymous: true }] }],
    ["user_correction", { message: "别改接口", events: [] }],
  ]);
});

test("downgrades a published transcript after a restart if it crosses repositories with the same slug", async () => {
  const allowed = join(root, "first", "app");
  const foreign = join(root, "second", "app");
  for (const path of [allowed, foreign]) { mkdirSync(path, { recursive: true }); git(path, "init", "-q"); }
  const canonical = canonicalRepoId(allowed);
  expect(canonicalRepoId(foreign)).not.toBe(canonical);
  const options = { botId: "review", hostId: "host-a", memoryDir: join(root, "memory"), allowedCanonicalRepoIds: new Set([canonical]) };
  const { ledger, harvester, file, Harvester, openDatabase } = await setup(options);
  const source = { harness: "claude" as const, path: join(root, "bound.jsonl") };
  const episode = (db: Database) => db.query<{ git_commits_json: string; summary_md: string }>("SELECT * FROM episodes").get()!;
  writeFileSync(source.path, line(claude("Citrine migration", { cwd: allowed })));
  await harvester.tail(source, { finalize: true, trustedRepoId: canonical });
  expect(readEpisodeScope(episode(ledger))).toMatchObject({ scope: "repo_shared", canonical_repo_id: canonical });
  const outsider = { botId: "another", repoIds: new Set([canonical]) };
  expect(searchMemory(ledger, { query: "citrine" }, outsider)).toHaveLength(1);

  ledger.close();
  const restarted = openDatabase(file);
  db = restarted;
  appendFileSync(source.path, line(claude("Citrine private follow-up", { cwd: foreign })));
  const next = new Harvester(restarted, options);
  expect((await next.tail(source)).imported).toBe(1);
  expect(readEpisodeScope(episode(restarted))).toMatchObject({ bot_id: "review", scope: "bot_private", canonical_repo_id: null });
  expect(episode(restarted).summary_md).toContain("private follow-up");
  expect(searchMemory(restarted, { query: "citrine" }, outsider)).toEqual([]);

  const singleRepo = { ...source, path: join(root, "foreign.jsonl") };
  writeFileSync(singleRepo.path, line(claude("Jade migration", { cwd: foreign })));
  await next.tail(singleRepo, { finalize: true });
  expect(searchMemory(restarted, { query: "jade" }, { ...outsider, repoIds: new Set([canonicalRepoId(foreign)]) })).toEqual([]);
  expect(searchMemory(restarted, { query: "jade" }, { botId: "review", repoIds: new Set() })).toHaveLength(1);
});

test("pairs failures, edits, and retries only in the same execution directory", async () => {
  const memoryDir = join(root, "memory");
  const { harvester, ledger } = await setup({ memoryDir });
  const a = join(root, "checkout", "a");
  const b = join(root, "checkout", "b");
  for (const cwd of [a, b]) mkdirSync(cwd, { recursive: true });
  git(dirname(a), "init", "-q");
  const canonical = canonicalRepoId(a);
  expect(canonicalRepoId(b)).toBe(canonical);
  const source = { harness: "claude" as const, path: join(root, "execution.jsonl") };
  const event = (part: unknown) => line({ message: { content: [part] } });
  const use = (id: string, name: string, input: object) => event({ type: "tool_use", id, name, input });
  const result = (id: string, payload: object) => event({ type: "tool_result", tool_use_id: id, ...payload });
  writeFileSync(source.path, line(claude("Repair the example tests", { cwd: a }))
    + use("failure", "Bash", { command: "bun test", workdir: a }) + result("failure", { exit_code: 1 })
    + use("edit", "Edit", { file_path: "test.ts", cwd: a }) + result("edit", { is_error: false })
    + use("other-dir", "Bash", { command: "bun test", workdir: b }) + result("other-dir", { exit_code: 0 }));
  await harvester.tail(source, { finalize: true, trustedRepoId: canonical });
  const episode = () => ledger.query<EpisodeRow>("SELECT * FROM episodes").get()!;
  expect(episode().verified_level).toBe("unverified");
  expect(readExecution(episode())?.fixes).toEqual([]);
  const calls = records(ledger).flatMap(({ text }) => readToolRecord(text).events).filter(({ kind }) => kind === "tool_use");
  expect(calls.map(({ id, cwd, repoId }) => ({ id, cwd, repoId }))).toEqual([
    { id: "failure", cwd: realpathSync(a), repoId: canonical }, { id: "edit", cwd: realpathSync(a), repoId: canonical },
    { id: "other-dir", cwd: realpathSync(b), repoId: canonical },
  ]);

  appendFileSync(source.path, use("same-dir", "Bash", { command: "bun test", workdir: a }) + result("same-dir", { exit_code: 0 }));
  await harvester.tail(source, { finalize: true });
  expect(episode().verified_level).toBe("verified");
  expect(readExecution(episode())?.fixes).toEqual([
    { command: "bun test", failed: 1, files: ["test.ts"], cwd: realpathSync(a), repoId: canonical },
  ]);
}, 10_000);

test("publishes shared Level A facts only from a server-bound repository", async () => {
  const cwd = join(root, "checkout");
  mkdirSync(cwd);
  git(cwd, "init", "-q");
  const canonical = canonicalRepoId(cwd);
  const memoryDir = join(root, "memory");
  const { harvester, ledger } = await setup({ memoryDir, allowedCanonicalRepoIds: new Set([canonical]) });
  const transcript = (name: string, tool: string, version: string) => {
    const path = join(root, name + ".jsonl");
    writeFileSync(path, line(claude(name, { cwd })) + line({ message: { content: [
      { type: "tool_use", id: "version", name: "Bash", input: { command: tool + " --version" } },
      { type: "tool_result", tool_use_id: "version", exit_code: 0, content: version },
    ] } }));
    return path;
  };
  const selfReported = transcript("Self reported checkout", "node", "v20.0.1");
  await harvester.handleHook({ harness: "claude", payload: { transcript_path: selfReported, cwd, hook_event_name: "Stop" } });
  await harvester.tail({ harness: "claude", path: transcript("Server bound checkout", "bun", "1.3.10") },
    { finalize: true, trustedRepoId: canonical });
  const episodes = ledger.query<EpisodeRow>("SELECT * FROM episodes ORDER BY title").all();
  expect(episodes.map((episode) => [episode.title, readEpisodeScope(episode)?.scope, episode.verified_level])).toEqual([
    ["Self reported checkout", "bot_private", "verified"], ["Server bound checkout", "repo_shared", "verified"],
  ]);
  expect(runReflection({ db: ledger, memoryDir }).memory_changes).toBe(2);
  expect(ledger.query("SELECT title, scope, canonical_repo_id, verified_level FROM memory_items ORDER BY title").all()).toEqual([
    { title: "Observed environment: bun --version", scope: "repo_shared", canonical_repo_id: canonical, verified_level: "verified" },
    { title: "Observed environment: node --version", scope: "bot_private", canonical_repo_id: null, verified_level: "verified" },
  ]);
  expect(searchMemory(ledger, { query: "node" }, { botId: "review", repoIds: new Set([canonical]) })).toEqual([]);
}, 10_000);

const geminiUse = (command: string, id?: string) => ({ functionCall: { id, name: "run_shell_command", args: { command } } });
const geminiResult = (output: string, id?: string) => ({ functionResponse: { id, name: "run_shell_command", response: { exit_code: 0, output } } });

test("overlapping Gemini calls without IDs never become Level A facts, including across checkpoints", async () => {
  const cwd = join(root, "checkout");
  mkdirSync(cwd);
  git(cwd, "init", "-q");
  const canonical = canonicalRepoId(cwd);
  const memoryDir = join(root, "memory");
  const { harvester, ledger } = await setup({ memoryDir, allowedCanonicalRepoIds: new Set([canonical]) });
  const source = { harness: "antigravity" as const, path: join(root, "gemini.jsonl") };
  const event = (part: unknown) => line({ parts: [part] });
  writeFileSync(source.path, line({ role: "user", parts: [{ text: "Check the platform versions" }], cwd }) + event(geminiUse("node --version")));
  await harvester.tail(source, { trustedRepoId: canonical });
  appendFileSync(source.path, event(geminiUse("bun --version")) + event(geminiResult("v20.0.1"))
    + event(geminiUse("node --version")) + event(geminiResult("1.3.10")) + event(geminiResult("v20.0.1")));
  await harvester.tail(source, { finalize: true });
  const tools = records(ledger).flatMap(({ text }) => readToolRecord(text).events);
  expect(tools).toHaveLength(6);
  expect(tools.every(({ anonymous }) => anonymous === true)).toBe(true);
  const episode = ledger.query<EpisodeRow>("SELECT * FROM episodes").get()!;
  expect(readEpisodeScope(episode)).toMatchObject({ scope: "repo_shared", canonical_repo_id: canonical });
  expect(episode.verified_level).toBe("unverified");
  expect(readExecution(episode)).toMatchObject({ fixes: [], observations: [] });
  const head = git(memoryDir, "rev-parse", "HEAD");
  expect(runReflection({ db: ledger, memoryDir })).toMatchObject({ episodes: 1, memory_changes: 0, commit: null });
  expect(ledger.query("SELECT * FROM memory_items").all()).toEqual([]);
  expect(git(memoryDir, "rev-parse", "HEAD")).toBe(head);
}, 10_000);

test("Gemini evidence pairs serial calls by name and concurrent calls by their explicit IDs", () => {
  const collect = (parts: readonly unknown[], completeHistory = true) =>
    collectExecution(transcriptTools({ parts }, (value) => value).events, { completeHistory }).observations;
  const expected = [{ command: "node --version", output: "v20.0.1" }, { command: "bun --version", output: "1.3.10" }];
  expect(collect([geminiUse("node --version"), geminiResult("v20.0.1"), geminiUse("bun --version"), geminiResult("1.3.10")])).toEqual(expected);
  expect(collect([geminiUse("node --version", "a"), geminiUse("bun --version", "b"),
    geminiResult("v20.0.1", "a"), geminiResult("1.3.10", "b")])).toEqual(expected);
  const shell = "run_shell_command";
  const mixed = [geminiUse("node --version"), geminiUse("bun --version", shell),
    geminiResult("v20.0.1"), geminiResult("1.3.10", shell)];
  expect(collect(mixed)).toEqual(expected);
  expect(collect(mixed, false)).toEqual([expected[1]]);
  const legacy = transcriptTools({ parts: [geminiUse("node --version")] }, (value) => value).events
    .map(({ anonymous: _anonymous, ...event }) => event);
  const overlap = transcriptTools({ parts: [geminiUse("bun --version"), geminiResult("v20.0.1")] }, (value) => value).events;
  expect(collectExecution([...legacy, ...overlap]).observations).toEqual([]);
});

test("Harvester cannot verify a Gemini response if an earlier invocation was outside the tool window", async () => {
  const memoryDir = join(root, "memory");
  const { harvester, ledger } = await setup({ memoryDir });
  const source = { harness: "antigravity" as const, path: join(root, "long-gemini.jsonl") };
  const event = (part: unknown) => line({ parts: [part] });
  writeFileSync(source.path, line({ role: "user", parts: [{ text: "Check the platform versions" }], cwd: root })
    + event(geminiUse("node --version")) + event(geminiResult("ignored", "unpaired-id")).repeat(4000)
    + event(geminiUse("bun --version")) + event(geminiResult("v20.0.1")) + event(geminiResult("1.3.10")));
  await harvester.tail(source, { finalize: true });
  const episode = ledger.query<EpisodeRow>("SELECT * FROM episodes").get()!;
  expect(episode.verified_level).toBe("unverified");
  expect(readExecution(episode)).toMatchObject({ fixes: [], observations: [] });
  expect(runReflection({ db: ledger, memoryDir })).toMatchObject({ episodes: 1, memory_changes: 0, commit: null });
}, 10_000);

for (const gap of ["inline truncation", "an oversized line", "a legacy checkpoint"] as const) {
  test("Gemini calls cannot become Level A facts after resuming from " + gap, async () => {
    const cwd = join(root, "checkout");
    mkdirSync(cwd);
    git(cwd, "init", "-q");
    const canonical = canonicalRepoId(cwd);
    const memoryDir = join(root, "memory");
    const options = { memoryDir, allowedCanonicalRepoIds: new Set([canonical]) };
    const { harvester, ledger, file, openDatabase, Harvester } = await setup(options);
    const source = { harness: "antigravity" as const, path: join(root, "incomplete.jsonl") };
    const event = (part: unknown) => line({ parts: [part] });
    const firstCall = geminiUse("node --version");
    const dropped = gap === "an oversized line"
      ? line({ parts: [firstCall], padding: "x".repeat(2 * 1024 * 1024) })
      : line({ parts: [...Array.from({ length: 32 }, () => ({ text: "Leading part" })), firstCall] });
    const prefix = line({ role: "user", parts: [{ text: "Check the platform versions" }], cwd }) + dropped;
    writeFileSync(source.path, prefix);
    expect(await harvester.tail(source, { trustedRepoId: canonical })).toMatchObject({ byteOffset: Buffer.byteLength(prefix), imported: 1 });
    const truncation = "SELECT json_extract(git_evidence_json, '$.inlineTruncated') AS truncated FROM ingest_checkpoints";
    if (gap === "a legacy checkpoint") {
      ledger.run("UPDATE ingest_checkpoints SET git_evidence_json = json_remove(git_evidence_json, '$.inlineTruncated')");
      expect(ledger.query(truncation).get()).toEqual({ truncated: null });
    } else {
      expect(ledger.query(truncation).get()).toEqual({ truncated: 1 });
    }
    ledger.close();
    const restarted = openDatabase(file);
    db = restarted;

    appendFileSync(source.path, event(geminiUse("bun --version")) + event(geminiResult("v20.0.1")) + event(geminiResult("1.3.10")));
    await new Harvester(restarted, { hostId: "host-a", ...options }).tail(source, { finalize: true });
    const episode = restarted.query<EpisodeRow>("SELECT * FROM episodes").get()!;
    expect(readEpisodeScope(episode)).toMatchObject({ scope: "repo_shared", canonical_repo_id: canonical });
    expect(episode.verified_level).toBe("unverified");
    expect(readExecution(episode)).toMatchObject({ fixes: [], observations: [] });
    expect(restarted.query(truncation).get()).toEqual({ truncated: 1 });
    const head = git(memoryDir, "rev-parse", "HEAD");
    expect(runReflection({ db: restarted, memoryDir })).toMatchObject({ episodes: 1, memory_changes: 0, commit: null });
    expect(restarted.query("SELECT * FROM memory_items").all()).toEqual([]);
    expect(git(memoryDir, "rev-parse", "HEAD")).toBe(head);
  }, 10_000);
}

function put(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

test("backfills recent Claude subagents, Codex archives and Antigravity transcripts exactly once", async () => {
  const { harvester, ledger } = await setup({ memoryDir: join(root, "memory") });
  const { backfill } = await load(import("../../src/memory/backfill.ts"));
  const files = [".claude/projects/proj/s/subagents/agent-a.jsonl", ".codex/sessions/2026/12/recent.jsonl",
    ".codex/archived_sessions/archived.jsonl", ".gemini/antigravity/transcripts/agy.jsonl"];
  put(join(root, files[0]!), line(claude("Claude subagent")));
  for (const file of files.slice(1, 3)) put(join(root, file), line({ type: "event_msg", payload: { type: "user_message", message: file } }));
  put(join(root, files[3]!), line({ role: "user", content: "Agy" }));
  const old = join(root, ".claude/projects/proj/old.jsonl");
  put(old, line(claude("excluded")));
  const past = new Date(Date.now() - 5 * 86_400_000);
  utimesSync(old, past, past);
  const options = { harvester, days: 2, homeDir: root };
  expect(await backfill(options)).toEqual({ files: 4, imported: 4, skipped: 0 });
  expect(await backfill(options)).toEqual({ files: 4, imported: 0, skipped: 0 });
  expect(records(ledger)).toHaveLength(4);
  expect(ledger.query("SELECT COUNT(*) AS n FROM episodes").get()).toEqual({ n: 4 });
  await expect(backfill({ ...options, days: -1 })).rejects.toThrow();
});

test("backfills through the configured entry point and accepts a complete final JSONL record without a newline", async () => {
  const { backfill } = await load(import("../../src/memory/backfill.ts"));
  const { openDatabase } = await load(import("../../src/core/db.ts"));
  const env = { HERDR_BOT_CONFIG_DIR: join(root, "config"), HERDR_BOT_STATE_DIR: join(root, "state") };
  put(join(root, ".claude/projects/test/session.jsonl"), JSON.stringify(claude("completed final line")));
  const configuration = { homeDir: root, env, days: 1 };
  expect(await backfill(configuration)).toEqual({ files: 1, imported: 1, skipped: 0 });
  expect(await backfill(configuration)).toEqual({ files: 1, imported: 0, skipped: 0 });
  db = openDatabase(join(env.HERDR_BOT_STATE_DIR, "botd.sqlite"));
  expect(records(db)[0]?.text).toBe("completed final line");
  expect(db.query("SELECT COUNT(*) AS n FROM episodes").get()).toEqual({ n: 1 });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgSign=false", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

test("reads Git and explicit test outcomes and distills a completed Hook session", async () => {
  const memoryDir = join(root, "memory");
  const { harvester, ledger } = await setup({ memoryDir });
  const { readGitEvidence } = await load(import("../../src/memory/harvester.ts"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "commit", "-q", "--allow-empty", "-m", "baseline");
  const head = git(repo, "rev-parse", "HEAD");
  const path = join(root, "repo.jsonl");
  writeFileSync(path, line(claude("修复错误", { cwd: repo })));
  await harvester.handleHook({ harness: "claude", payload: { transcript_path: path, hook_event_name: "SessionStart", cwd: repo } });
  expect((await readGitEvidence(repo)).verifiedLevel).toBe("unverified");
  git(repo, "commit", "-q", "--allow-empty", "-m", "fix lookup");
  writeFileSync(join(repo, "unstaged.txt"), "status");
  const indexBefore = git(repo, "status", "--porcelain");
  const evidence = await readGitEvidence(repo, { previousHead: head });
  expect(evidence.verifiedLevel).toBe("verified");
  expect(evidence.status).toEqual(["?? unstaged.txt"]);
  expect(evidence.commits[0]).toContain("fix lookup");
  expect((await readGitEvidence(repo, { previousHead: head, testExitCode: 2 })).verifiedLevel).toBe("pitfall");
  expect((await readGitEvidence(root, { testExitCode: 0 })).verifiedLevel).toBe("verified");
  expect(git(repo, "status", "--porcelain")).toBe(indexBefore);
  await harvester.handleHook({ harness: "claude", payload: { transcript_path: path, hook_event_name: "Stop", cwd: repo } });
  expect(ledger.query("SELECT verified_level, repo_slug FROM episodes").get()).toEqual({ verified_level: "verified", repo_slug: "repo" });
  await harvester.handleHook({ harness: "claude", payload: { transcript_path: path, hook_event_name: "Stop", cwd: repo } });
  expect(ledger.query("SELECT verified_level FROM episodes").get()).toEqual({ verified_level: "verified" });
  expect(git(memoryDir, "rev-list", "--count", "HEAD")).toBe("1");
});

test("receives all executable Hook scripts on a private socket and quietly returns with no daemon", async () => {
  const { startHookListener } = await load(import("../../src/memory/harvester.ts"));
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  chmodSync(stateDir, 0o755);
  const names = ["claude", "codex", "agy"];
  const send = (name: string) => new Promise<number | null>((resolve, reject) => {
    const script = join(import.meta.dir, "../../hooks", name + "-hook.sh");
    expect(statSync(script).mode & 0o100).toBe(0o100);
    const child = execFile(script, { env: { ...process.env, HERDR_BOT_STATE_DIR: stateDir, HC_TERMINAL_ID: "t13" } });
    child.on("error", reject);
    child.on("exit", resolve);
    child.stdin!.end(line({ transcript_path: "/fixture/run.jsonl", hook_event_name: "Stop" }));
  });
  expect(await send("claude")).toBe(0);
  let received: readonly string[] = [];
  const listener = await startHookListener(stateDir, (event) => { received = [...received, event.harness + "/" + event.terminalId]; });
  try {
    expect(statSync(stateDir).mode & 0o777).toBe(0o700);
    await expect(startHookListener(stateDir, () => undefined)).rejects.toThrow();
    const bad = connect(listener.path);
    bad.on("error", () => undefined);
    bad.end('{"harness":"unknown","payload":{}}\n');
    expect(await Promise.all(names.map(send))).toEqual([0, 0, 0]);
    for (let i = 0; i < 50 && received.length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect([...received].sort()).toEqual(["antigravity/t13", "claude/t13", "codex/t13"]);
  } finally {
    await listener.close();
  }
  expect(await send("agy")).toBe(0);
  expect((await exec("/bin/sh", ["-n", "hooks/claude-hook.sh"])).stderr).toBe("");
});
