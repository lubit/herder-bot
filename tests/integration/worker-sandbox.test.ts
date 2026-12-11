import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ChatLedger, openDatabase } from "../../src/core/db.ts";
import { HcClient } from "../../src/core/hc-client.ts";
import type { HcTerminal } from "../../src/core/hc-client.ts";

const wrapper = resolve(import.meta.dir, "../../bin/hc-bot-wrap.ts");
const replyModule = resolve(import.meta.dir, "../../src/worker/reply.ts");
const now = 40_000;

async function load<T>(pending: Promise<T>): Promise<T> {
  await expect(pending).resolves.toBeDefined();
  return pending;
}

async function inFixture(run: (root: string) => Promise<void>): Promise<void> {
  const base = resolve(import.meta.dir, "../../.tmp-tests");
  mkdirSync(base, { recursive: true });
  const root = realpathSync(mkdtempSync(join(base, "worker-")));
  try { await run(root); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

function shell(command: string, ...args: string[]): [string, ...string[]] {
  return ["/bin/sh", "-c", command, "worker-fixture", ...args];
}

function wrapperArgs(worktree: string, attemptDir: string, argv: readonly string[], gitDir?: string): readonly string[] {
  return ["--worktree", worktree, "--attempt-dir", attemptDir, ...(gitDir ? ["--git-dir", gitDir] : []), "--", ...argv];
}

function runWrapper(worktree: string, attemptDir: string, argv: readonly string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, ["--config=/dev/null", "--no-env-file", "--no-install", wrapper, ...wrapperArgs(worktree, attemptDir, argv)],
    { env, encoding: "utf8", timeout: 5_000 });
}

test("the wrapper gives a real child a small environment and only its attempt address", async () => {
  const { planWorkerLaunch } = await load(import("../../bin/hc-bot-wrap.ts"));
  await inFixture(async (root) => {
    const worktree = join(root, "project");
    const attemptDir = join(root, "attempts", "one");
    mkdirSync(worktree, { mode: 0o700 });
    mkdirSync(attemptDir, { recursive: true, mode: 0o700 });
    const env = { HOME: root, PATH: "/usr/bin:/bin", HC_SOCKET: join(root, "core.sock"),
      HC_TERMINAL_SOCKET: join(root, "terminal.sock"), HC_SCOPE: "default", HC_TERMINAL_ID: "t9",
      ANTHROPIC_API_KEY: "fixture", GITHUB_TOKEN: "fixture", AWS_PROFILE: "fixture", SSH_AUTH_SOCK: "fixture",
      NODE_OPTIONS: "fixture", ARBITRARY_CREDENTIAL: "fixture", HC_BOT_ATTEMPT_DIR: join(root, "untrusted"),
      CLAUDE_CODE_SILENT_TURN_REMINDER: "1" };
    const argv = shell("/usr/bin/env");
    const launch = planWorkerLaunch({ worktree, attemptDir, argv }, env);
    const isolated = spawnSync(argv[0], argv.slice(1), { cwd: launch.cwd, env: launch.env, encoding: "utf8" });
    expect(isolated.status).toBe(0);
    const childEnv = isolated.stdout.split("\n");
    for (const key of Object.keys(env).filter((name) => /^(?:HC_|ANTHROPIC_|GITHUB_|AWS_|SSH_|NODE_|ARBITRARY_)/.test(name))) {
      if (key !== "HC_BOT_ATTEMPT_DIR") expect(childEnv.some((line) => line.startsWith(key + "="))).toBe(false);
    }
    expect(childEnv).toContain("HC_BOT_ATTEMPT_DIR=" + attemptDir);
    expect(childEnv).toContain("CLAUDE_CODE_SILENT_TURN_REMINDER=0");
  });
});

test("Seatbelt denies the host socket, private reads, and writes outside the worker areas", async () => {
  const { planWorkerLaunch } = await load(import("../../bin/hc-bot-wrap.ts"));
  await inFixture(async (root) => {
    if (process.platform !== "darwin") return;
    const home = join(root, 'fake home "quoted"');
    const worktree = join(root, "worktree");
    const state = join(root, "state");
    const attemptDir = join(state, "attempts", "self");
    const peer = join(state, "attempts", "peer");
    const privateDirs = [".ssh", ".aws", ".gnupg", "Library/Keychains", ".local/state/herdr-core"].map((p) => join(home, p));
    for (const sub of [worktree, attemptDir, peer, ...privateDirs]) {
      mkdirSync(sub, { recursive: true, mode: 0o700 });
      writeFileSync(join(sub, "sentinel"), "fixture");
    }
    // The socket denial must win even inside an allowed read tree.
    const hostSocket = join(worktree, "host.sock");
    writeFileSync(hostSocket, "fixture");
    const hostFile = join(root, "host-data");
    writeFileSync(hostFile, "fixture");
    symlinkSync(join(home, ".ssh", "sentinel"), join(worktree, "private-link"));
    symlinkSync(root, join(worktree, "outside-link"));
    const outside = join(root, "unexpected");
    const env = { HOME: home, PATH: "/usr/bin:/bin", HC_SOCKET: hostSocket, HERDR_BOT_STATE_DIR: state };
    const argv = shell([
      'test -z "${HC_SOCKET+x}" || exit 11',
      'if (printf x > "$1") 2>/dev/null; then exit 13; fi',
      'if (printf x > outside-link/unexpected) 2>/dev/null; then exit 14; fi',
      'if "$2" ls --json >/dev/null 2>&1; then exit 15; fi',
      'test -f "$3" || exit 16',
      'shift 2',
      'for candidate in "$@" private-link; do',
      '  if /bin/cat "$candidate" >/dev/null 2>&1; then exit 12; fi',
      'done',
      'printf x > work-proof && printf x > "$HC_BOT_ATTEMPT_DIR/reply-proof"',
    ].join("\n"), outside, join(process.env.HOME!, ".local/bin/hc"), hostFile, hostSocket, join(peer, "sentinel"),
    ...privateDirs.map((path) => join(path, "sentinel")));

    const launch = planWorkerLaunch({ worktree, attemptDir, argv }, env);
    const profile = launch.args[1]!;
    expect(launch.command).toBe("/usr/bin/sandbox-exec");
    expect(launch.args[0]).toBe("-p");
    expect(profile).not.toContain("(deny file-read-data)");
    const readRules = profile.split("\n");
    const scopedRead = readRules.find((line) => line.startsWith("(deny file-read-data "));
    const metadata = readRules.find((line) => line.startsWith("(allow file-read-metadata "));
    for (const path of ["/Users", "/Volumes", "/private/tmp", "/private/var/folders", dirname(home)]) {
      expect(scopedRead).toContain(JSON.stringify(path));
      expect(metadata).toContain(JSON.stringify(path));
    }
    const readAllow = readRules.findIndex((line) => line.startsWith("(allow file-read* file-read-data "));
    expect(readAllow).toBeGreaterThanOrEqual(0);
    for (const path of [worktree, attemptDir, realpathSync(process.execPath), dirname(process.execPath)]) {
      expect(readRules[readAllow]).toContain(JSON.stringify(path));
    }
    const readDenials = readRules.slice(readAllow + 1)
      .filter((line) => line.startsWith("(deny file-read* file-read-data ")).join("\n");
    for (const path of [dirname(peer), hostSocket, ...privateDirs]) {
      expect(readDenials).toContain(JSON.stringify(path));
    }
    expect(profile).toContain("(deny file-write*)");
    expect(profile).toContain("(allow file-write*");
    expect(profile).toContain("(deny network* (remote unix-socket))");
    const result = runWrapper(worktree, attemptDir, argv, env);
    expect(result.error).toBeUndefined();
    if (/sandbox_apply: Operation not permitted/.test(result.stderr)) {
      expect(result.status).not.toBe(0);
      expect(existsSync(join(worktree, "work-proof"))).toBe(false);
      expect(existsSync(join(attemptDir, "reply-proof"))).toBe(false);
    } else {
      expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
      expect(readFileSync(join(worktree, "work-proof"), "utf8")).toBe("x");
      expect(readFileSync(join(attemptDir, "reply-proof"), "utf8")).toBe("x");
    }
    expect(existsSync(outside)).toBe(false);
  });
});

test("the wrapper rejects overlapping worker directories and reports invalid invocations", async () => {
  const { planWorkerLaunch, runWorkerWrapper } = await load(import("../../bin/hc-bot-wrap.ts"));
  await inFixture(async (root) => {
    const attemptDir = join(root, "nested");
    mkdirSync(attemptDir, { mode: 0o700 });
    expect(() => planWorkerLaunch({ worktree: root, attemptDir, argv: ["/usr/bin/true"] })).toThrow(/overlap/i);
    const link = join(root, "link");
    symlinkSync(attemptDir, link);
    expect(() => planWorkerLaunch({ worktree: root, attemptDir: link, argv: ["/usr/bin/true"] })).toThrow(/private attempt/i);
    expect(() => runWorkerWrapper([])).toThrow(/usage/i);
    const invalid = spawnSync(process.execPath, ["--no-env-file", wrapper], { encoding: "utf8" });
    expect(invalid.status).not.toBe(0);
    expect(invalid.stderr).toMatch(/usage/i);
  });
});

test("the wrapper preserves the exit status and never runs the child if Seatbelt cannot start", async () => {
  const { runWorkerWrapper } = await load(import("../../bin/hc-bot-wrap.ts"));
  await inFixture(async (root) => {
    const worktree = join(root, "worktree");
    const attemptDir = join(root, "attempts", "self");
    const gitDir = join(root, "git");
    for (const dir of [worktree, attemptDir, gitDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const gitHead = join(gitDir, "HEAD");
    writeFileSync(gitHead, "fixture\n");
    const script = shell('test "$(/bin/cat "$1")" = fixture || exit 12\nprintf ran > "$HC_BOT_ATTEMPT_DIR/proof" || exit 13\nexit 27', gitHead);
    const args = wrapperArgs(worktree, attemptDir, script, gitDir);
    const env = { HOME: root, PATH: "/usr/bin:/bin" };
    if (process.platform !== "darwin") {
      expect(() => runWorkerWrapper(args, env)).toThrow(/requires macOS Seatbelt/);
      return;
    }
    const probe = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1) (allow default)", "/usr/bin/true"],
      { env, encoding: "utf8", timeout: 5_000 });
    expect(probe.error).toBeUndefined();
    const exitCode = await runWorkerWrapper(args, env);
    const proof = join(attemptDir, "proof");
    if (/sandbox_apply: Operation not permitted/u.test(probe.stderr)) {
      expect(probe.status).toBe(exitCode);
      expect(exitCode).not.toBe(0);
      expect(existsSync(proof)).toBe(false);
    } else {
      expect(probe.status).toBe(0);
      expect(exitCode).toBe(27);
      expect(readFileSync(proof, "utf8")).toBe("ran");
    }
  });
});

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
}

type DispatcherModule = typeof import("../../src/worker/dispatcher.ts");
type Dispatcher = InstanceType<DispatcherModule["WorkerDispatcher"]>;
type Worker = Awaited<ReturnType<Dispatcher["dispatch"]>>;
type WorkFixture = {
  readonly db: ReturnType<typeof openDatabase>;
  readonly ledger: ChatLedger;
  readonly dispatcher: Dispatcher;
  readonly markHumanKept: DispatcherModule["markHumanKept"];
  readonly worker: Worker;
  readonly dispatch: (externalId: string) => Promise<Worker>;
  readonly runArgs: readonly string[];
  readonly controls: readonly (readonly string[])[];
  readonly changeTerminal: (worker: Worker, patch: Partial<HcTerminal>) => void;
  readonly beforeKillReturns: (callback: () => void) => void;
};

async function withWorker(run: (fixture: WorkFixture) => Promise<void>): Promise<void> {
  const { WorkerDispatcher, markHumanKept } = await load(import("../../src/worker/dispatcher.ts"));
  await inFixture(async (root) => {
    const repoPath = join(root, "fixture-repo");
    mkdirSync(repoPath);
    git(repoPath, "init", "-q");
    git(repoPath, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false",
      "-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture", "--allow-empty");
    const db = openDatabase(":memory:");
    try {
      const ledger = new ChatLedger(db);
      const chatId = ledger.createChat({ channel: "test" });
      let terminals: readonly HcTerminal[] = [];
      let runArgs: readonly string[] = [];
      let controls: readonly (readonly string[])[] = [];
      let onKill = () => {};
      const change = (name: string | undefined, patch: Partial<HcTerminal>) => {
        terminals = terminals.map((t) => t.name === name ? { ...t, ...patch } : t);
      };
      const hc = new HcClient(async (_, args) => {
        const json = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
        switch (args[0]) {
          case "server": return json({ core: { id: "fixture-core" }, pid: 123 });
          case "run": {
            runArgs = args;
            const label = args[args.indexOf("--label") + 1]!.split("=");
            const terminal = {
              name: args[args.indexOf("--name") + 1], address: "t" + (terminals.length + 1), labels: { [label[0]!]: label[1]! },
              created_ms: 1000, status_ms: 1200, identity: "ghostty stable", state: "live",
              status: { app: "codex", state: "idle" }, foreground: { name: "codex" },
            };
            terminals = [...terminals, terminal];
            return json(terminal);
          }
          case "get": return json(terminals.find((t) => t.address === args[1] || t.name === args[1]) ?? null);
          case "send": return json({ sent: true });
          case "kill":
            controls = [...controls, args];
            change(args.at(-1), { state: "finished", status: null, foreground: null });
            onKill();
            return json({});
          case "rm":
            controls = [...controls, args];
            return json({});
          default: throw new Error("Unexpected hc arguments: " + args[0]);
        }
      });
      const dispatcher = new WorkerDispatcher(db, hc, {
        stateDir: join(root, "state"), worktreesDir: join(root, "worktrees"), clock: () => 1000,
      });
      const dispatch = (externalId: string) => dispatcher.dispatch({
        chatId, externalId, repoPath, agent: "codex", taskSpec: "Do the fixture work",
      });
      const worker = await dispatch("task-1");
      await run({ db, ledger, dispatcher, markHumanKept, worker, dispatch,
        get runArgs() { return runArgs; }, get controls() { return controls; },
        changeTerminal: (target, patch) => change(target.terminalName, patch),
        beforeKillReturns: (callback) => { onKill = callback; },
      });
    } finally { db.close(); }
  });
}

test("dispatch reserves one active work generation and starts a named wrapper in the linked worktree", async () => {
  await withWorker(async (fixture) => {
    const { worker, db, ledger } = fixture;
    expect(git(worker.worktreePath, "branch", "--show-current")).toBe("bot/" + worker.runId);
    expect(worker.worktreePath).toMatch(/\/worktrees\/fixture-repo\/bot-[^/]+$/);
    expect(lstatSync(worker.attemptDir).mode & 0o777).toBe(0o700);
    expect(lstatSync(wrapper).mode & 0o111).toBeGreaterThan(0);
    expect(fixture.runArgs).toContain(wrapper);
    expect(fixture.runArgs).toContain(worker.attemptDir);
    expect(fixture.runArgs).toContain(worker.worktreePath);
    expect(fixture.runArgs).toContain(worker.terminalName);
    expect(fixture.runArgs).not.toContain("Do the fixture work");
    await expect(fixture.dispatch("task-1")).rejects.toThrow(/active/i);
    expect(db.query("SELECT generation, terminal_id, current FROM bot_work").all()).toEqual([
      { generation: 1, terminal_id: worker.terminalId, current: 1 },
    ]);
    expect(ledger.eventsAfter(worker.chatId).map((event) => event.kind)).toEqual(["worker_card"]);
  });
});

test("an attempt stages a private atomic reply and only its bound chat can consume it once", async () => {
  const { consumeWorkerReply } = await load(import("../../src/worker/reply.ts"));
  await withWorker(async ({ db, worker, ledger, dispatch }) => {
    const peer = await dispatch("task-2");
    const env = { ...process.env, HC_BOT_ATTEMPT_DIR: worker.attemptDir };
    const source = "import { stageWorkerReply } from " + JSON.stringify(replyModule) + ";"
      + ' stageWorkerReply({ text: "fixed token=fixture-secret", choices: ["Merge hf_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234"], quiet: true, diff_summary: "registered-secret" });';
    const stage = spawnSync(process.execPath, ["--no-env-file", "-e", source],
      { env, cwd: worker.worktreePath, encoding: "utf8", timeout: 5_000 });
    expect({ status: stage.status, stderr: stage.stderr }).toEqual({ status: 0, stderr: "" });
    expect(readdirSync(worker.attemptDir)).toEqual(["reply.json"]);
    const reply = join(worker.attemptDir, "reply.json");
    expect(lstatSync(reply).mode & 0o777).toBe(0o600);
    expect(readFileSync(reply, "utf8")).toContain("fixture-secret");
    expect(consumeWorkerReply(db, { workId: worker.workId, terminalId: peer.terminalId })).toBeNull();
    expect(consumeWorkerReply(db, { workId: peer.workId, terminalId: peer.terminalId })).toBeNull();
    const bound = { workId: worker.workId, terminalId: worker.terminalId, secrets: ["registered-secret"] };
    expect(consumeWorkerReply(db, bound)).toEqual({ text: "fixed token=[REDACTED]", choices: ["Merge [REDACTED]"], quiet: true,
      diff_summary: "[REDACTED]" });
    expect(consumeWorkerReply(db, bound)).toBeNull();
    expect(existsSync(reply)).toBe(false);
    const item = db.query<{ chat_id: string; status: string; payload_json: string }>(
      "SELECT chat_id, status, payload_json FROM bot_items WHERE item_id = ?").get(worker.workId)!;
    expect(item.chat_id).toBe(worker.chatId);
    expect(item.status).toBe("needs_you");
    const events = ledger.eventsAfter(worker.chatId);
    expect(events).toHaveLength(3);
    const { work_id, terminal_id, quiet, needs_you, summary } = JSON.parse(events.at(-1)!.payload_json);
    expect({ work_id, terminal_id, quiet, needs_you, summary }).toEqual({
      work_id: worker.workId, terminal_id: worker.terminalId, quiet: true, needs_you: true, summary: "fixed token=[REDACTED]",
    });
    const durable = JSON.stringify({ item, events });
    for (const secret of ["fixture-secret", "hf_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234", "registered-secret"]) expect(durable).not.toContain(secret);
  });
});

test("invalid replies cannot overwrite a reply or redirect consumption through a link", async () => {
  const { stageWorkerReply, consumeWorkerReply } = await load(import("../../src/worker/reply.ts"));
  await withWorker(async ({ db, worker, ledger }) => {
    const env = { HC_BOT_ATTEMPT_DIR: worker.attemptDir };
    expect(() => stageWorkerReply({ text: "no attempt" }, {})).toThrow();
    const file = stageWorkerReply({ text: "valid" }, env);
    expect(() => stageWorkerReply({ text: "replace", choices: [""] }, env)).toThrow();
    expect(JSON.parse(readFileSync(file, "utf8")).text).toBe("valid");
    rmSync(file);
    const borrowed = join(worker.worktreePath, "borrowed.json");
    writeFileSync(borrowed, '{"text":"borrowed"}', { mode: 0o600 });
    const bound = { workId: worker.workId, terminalId: worker.terminalId };
    symlinkSync(borrowed, file);
    expect(() => consumeWorkerReply(db, bound)).toThrow();
    rmSync(file);
    linkSync(borrowed, file);
    expect(() => consumeWorkerReply(db, bound)).toThrow();
    rmSync(file);
    writeFileSync(file, '{"text":"injected","terminal_id":"t42"}', { mode: 0o600 });
    expect(() => consumeWorkerReply(db, bound)).toThrow();
    expect(ledger.eventsAfter(worker.chatId)).toHaveLength(1);
    renameSync(worker.attemptDir, worker.attemptDir + "-old");
    mkdirSync(worker.attemptDir, { mode: 0o700 });
    stageWorkerReply({ text: "replacement directory" }, env);
    expect(() => consumeWorkerReply(db, bound)).toThrow(/attempt/i);
    expect(ledger.eventsAfter(worker.chatId)).toHaveLength(1);
  });
});

test("a failed reply rename leaves no temporary file and preserves the destination", async () => {
  const { stageWorkerReply } = await load(import("../../src/worker/reply.ts"));
  await inFixture(async (root) => {
    mkdirSync(join(root, "reply.json"));
    expect(() => stageWorkerReply({ text: "fixture" }, { HC_BOT_ATTEMPT_DIR: root })).toThrow();
    expect(readdirSync(root)).toEqual(["reply.json"]);
  });
});

test("the idle reaper skips Keep and busy workers and reaps only the expired idle generation", async () => {
  await withWorker(async (fixture) => {
    const { dispatcher, markHumanKept, db, worker } = fixture;
    const idle = await fixture.dispatch("idle");
    const busy = await fixture.dispatch("busy");
    fixture.changeTerminal(busy, { status: { app: "codex", state: "working" } });
    expect(markHumanKept(db, { workId: worker.workId, terminalId: idle.terminalId })).toBe(false);
    expect(markHumanKept(db, { workId: worker.workId, terminalId: worker.terminalId })).toBe(true);
    expect(await dispatcher.send(worker.workId, "do not send")).toEqual({ status: "human_kept" });
    expect(await dispatcher.reapIdleWorkers({ now, idleTtlMs: 1000 })).toEqual([idle.workId]);
    expect(fixture.controls).toEqual([["kill", "--", idle.terminalName], ["rm", "--", idle.terminalName]]);
    expect(existsSync(worker.worktreePath)).toBe(true);
    expect(existsSync(busy.worktreePath)).toBe(true);
    expect(existsSync(idle.worktreePath)).toBe(false);
    expect(db.query("SELECT human_kept, current, closed_at FROM bot_work WHERE work_id = ?").get(worker.workId))
      .toEqual({ human_kept: 1, current: 1, closed_at: null });
    const next = await fixture.dispatch("idle");
    expect(next.generation).toBe(2);
  });
});

test("Keep arriving during kill prevents rm and worktree cleanup", async () => {
  await withWorker(async (fixture) => {
    const { worker, dispatcher, markHumanKept, db } = fixture;
    fixture.beforeKillReturns(() => {
      expect(markHumanKept(db, { workId: worker.workId, terminalId: worker.terminalId })).toBe(true);
    });
    expect(await dispatcher.reapIdleWorkers({ now, idleTtlMs: 1000 })).toEqual([]);
    expect(fixture.controls).toEqual([["kill", "--", worker.terminalName]]);
    expect(existsSync(worker.worktreePath)).toBe(true);
  });
});

test("the reaper marks reused addresses stale without issuing a command or removing their worktree", async () => {
  await withWorker(async (fixture) => {
    const { worker, ledger, dispatcher } = fixture;
    fixture.changeTerminal(worker, { created_ms: 2000 });
    expect(await dispatcher.reapIdleWorkers({ now, idleTtlMs: 1000 })).toEqual([]);
    expect(fixture.controls).toEqual([]);
    expect(existsSync(worker.worktreePath)).toBe(true);
    expect(JSON.parse(ledger.eventsAfter(worker.chatId).at(-1)!.payload_json).status).toBe("stale_session");
  });
});
