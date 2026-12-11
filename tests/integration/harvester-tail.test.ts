import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Database } from "bun:sqlite";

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
  expect(records(ledger).map(({ kind, text }) => [kind, text])).toEqual([
    ["assistant_message", "ag result"], ["user_correction", "别改接口"],
  ]);
});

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
