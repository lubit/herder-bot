import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { planWorkerLaunch, runWorkerWrapper } from "../../bin/hc-bot-wrap.ts";
import { ChatLedger, openDatabase } from "../../src/core/db.ts";
import { HcClient } from "../../src/core/hc-client.ts";
import type { HcResult, HcTerminal } from "../../src/core/hc-client.ts";
import { WORKER_ENV_OVERRIDES } from "../../src/core/herdr-agents.ts";
import { ControlPlane } from "../../src/worker/control-plane.ts";
import { agentMismatch, inspectTerminalInstance } from "../../src/worker/instance-guard.ts";

const live: HcTerminal = {
  address: "t9", created_ms: 5000, identity: "ghostty 1.3.2", state: "live",
  instance_id: "instance-1", native_session_id: "native-1",
  foreground: { name: "Python" }, status: { app: "codex", state: "idle" },
};

async function load<T>(pending: Promise<T>): Promise<T> {
  await expect(pending).resolves.toBeDefined();
  return pending;
}

async function withWorker(run: (fixture: {
  readonly db: ReturnType<typeof openDatabase>;
  readonly ledger: ChatLedger;
  readonly worker: Awaited<ReturnType<import("../../src/worker/dispatcher.ts").WorkerDispatcher["dispatch"]>>;
  readonly dispatcher: import("../../src/worker/dispatcher.ts").WorkerDispatcher;
  readonly changeTerminal: (patch: Partial<HcTerminal>) => void;
  readonly restartCore: () => void;
  readonly actions: readonly (readonly string[])[];
  readonly runArgs: readonly string[];
  readonly terminal: HcTerminal;
  readonly repoPath: string;
}) => Promise<void>, options: {
  readonly botId?: string;
  readonly agent?: "codex" | "agy";
  readonly isolation?: "host" | "sandbox";
  readonly launchArgv?: readonly string[];
  readonly startup?: readonly Partial<HcTerminal>[];
  readonly startupTimeoutMs?: number;
  readonly onSend?: () => HcResult | undefined;
  readonly keepAfterKill?: boolean;
} = {}): Promise<void> {
  const { WorkerDispatcher } = await load(import("../../src/worker/dispatcher.ts"));
  const base = resolve(import.meta.dir, "../../.tmp-tests");
  mkdirSync(base, { recursive: true });
  const root = realpathSync(mkdtempSync(join(base, "guard-")));
  const db = openDatabase(":memory:");
  try {
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
    git("init", "-q");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false",
      "-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture", "--allow-empty");
    const ledger = new ChatLedger(db);
    const botId = options.botId ?? "main";
    const agent = options.agent ?? "codex";
    const chatId = ledger.createChat({ channel: "test", botId });
    const configDir = join(root, "config");
    const botDir = join(configDir, "bots", botId);
    mkdirSync(botDir, { recursive: true });
    writeFileSync(join(botDir, "bot.toml"), [
      ...(options.isolation ? ["[worker]", 'isolation = "' + options.isolation + '"'] : []),
      "[agents." + agent + "]", "argv = " + JSON.stringify(options.launchArgv ?? ["/fixture/" + botId + "/" + agent, "--fixture"]), "",
    ].join("\n"));
    let terminal: HcTerminal = agent === "agy"
      ? { ...live, foreground: { name: "antigravity" }, status: { app: "antigravity", state: "idle" } }
      : live;
    let corePid = 101;
    let actions: readonly (readonly string[])[] = [];
    let runArgs: readonly string[] = [];
    let startupIndex = 0;
    let lastGet = "";
    const hc = new HcClient(async (_, args) => {
      function json(value: unknown) { return { exitCode: 0, stdout: JSON.stringify(value), stderr: "" }; }
      switch (args[0]) {
        case "server": return json({ core: { id: "host-a" }, pid: corePid });
        case "run": {
          runArgs = args;
          const name = args[args.indexOf("--name") + 1];
          const labels = Object.fromEntries(args.slice(0, args.indexOf("--")).flatMap((arg, index) => {
            if (arg !== "--label") return [];
            const pair = args[index + 1]!;
            const separator = pair.indexOf("=");
            return [[pair.slice(0, separator), pair.slice(separator + 1)]];
          }));
          terminal = { ...terminal, name, labels };
          return json(terminal);
        }
        case "get": {
          lastGet = args[1]!;
          const starting = options.startup?.[startupIndex++];
          return json(starting ? { ...terminal, ...starting } : terminal);
        }
        default:
          actions = [...actions, args];
          if (args[0] === "send") {
            expect(args[2]).toBe(lastGet);
            const response = options.onSend?.();
            if (response) return response;
          }
          if (args[0] === "kill") {
            terminal = { ...terminal, state: "finished", foreground: null, status: null,
              labels: { ...terminal.labels, ...(options.keepAfterKill ? { "herdr.tab": "new-tab" } : {}) } };
          }
          return json({});
      }
    });
    const dispatcher = new WorkerDispatcher(db, hc, {
      configDir, stateDir: join(root, "state"), worktreesDir: join(root, "worktrees"), startupTimeoutMs: options.startupTimeoutMs ?? 2_000,
    });
    const worker = await dispatcher.dispatch({ chatId, externalId: "task", repoPath: root, agent,
      taskSpec: "initial task", spaceId: "sp-fixture" });
    if (!options.onSend) expect(actions).toEqual([["send", "--", worker.terminalId, "initial task"]]);
    actions = [];
    await run({ db, ledger, worker, dispatcher, runArgs, repoPath: root,
      get terminal() { return terminal; },
      changeTerminal: (patch) => { terminal = { ...terminal, ...patch }; },
      restartCore: () => { corePid += 1; },
      get actions() { return actions; },
    });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const mismatches: readonly (readonly [string, Partial<HcTerminal>, string])[] = [
  ["created_ms changes at t9", { created_ms: 5001 }, "created_ms_changed"],
  ["terminal identity changes", { identity: "another terminal" }, "identity_changed"],
  ["instance id changes", { instance_id: "instance-2" }, "instance_changed"],
  ["native session changes", { native_session_id: "native-2" }, "native_session_changed"],
  ["foreground becomes zsh", { foreground: { name: "-zsh" } }, "shell_foreground"],
  ["foreground becomes bash", { foreground: { name: "/bin/bash" } }, "shell_foreground"],
  ["foreground becomes sh", { foreground: { name: "sh" } }, "shell_foreground"],
  ["foreground becomes fish", { foreground: { name: "fish" } }, "shell_foreground"],
  ["terminal finishes", { state: "finished", foreground: null, status: null }, "terminal_not_live"],
  ["reported app changes", { status: { app: "claude", state: "idle" } }, "app_changed"],
  ["foreground is missing", { foreground: null }, "app_unconfirmed"],
  ["address changes", { address: "t10" }, "terminal_changed"],
  ["attempt label changes", { labels: {} }, "instance_changed"],
];

for (const [name, patch, reason] of mismatches) {
  test(`${name} blocks delivery and closes the active generation`, async () => {
    await withWorker(async (fixture) => {
      const { db, ledger, worker, dispatcher, changeTerminal } = fixture;
      changeTerminal(patch);
      expect(await dispatcher.send(worker.workId, "follow-up")).toEqual({ status: "stale_session", reason });
      expect(await dispatcher.control(worker.workId, { kind: "kill" })).toEqual({ status: "stale_session", reason });
      expect(fixture.actions).toEqual([]);
      const work = db.query<{ current: number; closed_at: number }>(
        "SELECT current, closed_at FROM bot_work WHERE work_id = ?",
      ).get(worker.workId);
      expect(work?.current).toBe(0);
      expect(typeof work?.closed_at).toBe("number");
      const event = ledger.eventsAfter(worker.chatId).at(-1);
      const payload = JSON.parse(event!.payload_json);
      expect([payload.status, payload.reason]).toEqual(["stale_session", reason]);
    });
  });
}

test("control rejects a restarted Core before sending any terminal command", async () => {
  await withWorker(async (fixture) => {
    fixture.restartCore();
    expect(await fixture.dispatcher.control(fixture.worker.workId, { kind: "label", labels: ["owner=bot"] }))
      .toEqual({ status: "stale_session", reason: "core_session_changed" });
    expect(fixture.actions).toEqual([]);
  });
});

test("verified actions use the bound terminal address and never request force", async () => {
  await withWorker(async (fixture) => {
    const { worker, dispatcher } = fixture;
    expect(await dispatcher.send(worker.workId, "--literal text")).toEqual({ status: "ok" });
    expect(await dispatcher.control(worker.workId, { kind: "label", labels: ["owner=bot"] })).toEqual({ status: "ok" });
    expect(fixture.actions).toEqual([
      ["send", "--", worker.terminalId, "--literal text"],
      ["label", "--", worker.terminalId, "owner=bot"],
    ]);
  });
});

test("Worker waits for the host launcher and the Python bridge to report ready", async () => {
  const stages = ["-zsh", "sh", "bun", "hc-bot-wrap.ts"].map((name) => ({ foreground: { name }, status: null }));
  const bridge = { name: "Python", argv: ["/opt/python/Python", "-u", "/fixture/catpaw-gateway/scripts/codex.py"] };
  await withWorker(async ({ terminal, worker }) => {
    expect(terminal.labels).toMatchObject({ bot_attempt: worker.attemptId, "herdr.bot": "main", "herdr.bot_isolation": "host" });
  }, { startup: [...stages, { foreground: bridge, status: null }] });
});

test("Agy waits for an app report and auth/permission prompts during startup and allows live inspection", () => {
  const terminal = { ...live, foreground: { name: "antigravity" } };
  for (const status of [null, { state: "idle" as const }]) {
    const unannounced = { ...terminal, status };
    expect(agentMismatch("agy", unannounced, "starting")).toBe("starting");
    expect(agentMismatch("agy", unannounced, "live")).toBeUndefined();
  }
  for (const kind of ["auth", "permission"]) {
    const blocked = { ...terminal, status: { app: "antigravity", state: "blocked", kind } };
    expect(agentMismatch("agy", blocked, "starting")).toBe("starting");
    expect(agentMismatch("agy", blocked, "live")).toBeUndefined();
  }
  for (const state of ["idle", "working"]) {
    expect(agentMismatch("agy", { ...terminal, status: { app: "antigravity", state } }, "starting")).toBeUndefined();
  }
});

test("host Agy forwards session-only worktree trust through the login shell", async () => {
  const launchArgv = ["/bin/zsh", "-lic", '"$@"', "--", "agy", "--fixture"];
  await withWorker(async ({ runArgs, worker }) => {
    expect(runArgs.slice(-launchArgv.length - 2)).toEqual([
      ...launchArgv, "--settings", JSON.stringify({ trustedWorkspaces: [realpathSync(worker.worktreePath)] }),
    ]);
  }, { agent: "agy", launchArgv });
});

for (const [name, isolation, args] of [
  ["host Agy preserves a separate settings argument", "host", ["--settings", "{}"]],
  ["host Agy preserves an inline settings argument", "host", ["--settings={}"]],
  ["sandbox Agy does not receive automatic worktree trust", "sandbox", ["--fixture"]],
] as const) {
  test(name, async () => {
    const launchArgv = ["/fixture/agy", ...args];
    await withWorker(async ({ runArgs }) => {
      expect(runArgs.slice(runArgs.lastIndexOf("--") + 1)).toEqual(launchArgv);
    }, { agent: "agy", isolation, launchArgv });
  });
}

const blockedSend = { exitCode: 1, stdout: "", stderr: '{"error":{"kind":"blocked"}}' };

test("Worker retries an unavailable initial delivery and stops after success", async () => {
  let attempts = 0;
  await withWorker(async () => {
    expect(attempts).toBe(2);
  }, { agent: "agy", onSend: () => ++attempts === 1 ? blockedSend : undefined });
});

test("Worker stops retrying an unavailable initial delivery at the startup deadline", async () => {
  let attempts = 0;
  await expect(withWorker(async () => {}, {
    startupTimeoutMs: 50,
    onSend: () => { attempts++; return blockedSend; },
  })).rejects.toThrow("Worker initial delivery: unavailable");
  expect(attempts).toBe(1);
});

test("Host Worker Wrapper merges configuration and filters daemon state without changing the sandbox default", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "herdr-worker-wrap-")));
  try {
    const worktree = join(root, "worktree");
    const attemptDir = join(root, "attempts", "current");
    mkdirSync(worktree);
    mkdirSync(attemptDir, { recursive: true, mode: 0o700 });
    const argv = ["/bin/sh", "-c", 'test "$NO_PROXY" = configured && test -z "$HERDR_BOT_TOKEN" || exit 1; exit 42'];
    const env = {
      HOME: join(root, "home"), TMPDIR: join(root, "tmp"), ZDOTDIR: join(root, "zsh"), PATH: "/usr/bin:/bin",
      HTTPS_PROXY: "http://localhost:7897", https_proxy: "http://localhost:7897", NO_PROXY: "host", no_proxy: "host",
      HERDR_BOT_TOKEN: "daemon-token-fixture", HC_BOT_ATTEMPT_DIR: "stale-attempt", PWD: root,
      [WORKER_ENV_OVERRIDES]: JSON.stringify({ NO_PROXY: "configured", LITELLM_LOCAL_MODEL_COST_MAP: "1",
        HERDR_BOT_OTHER_SECRET: "config-secret-fixture", HC_BOT_ATTEMPT_DIR: "config-attempt" }),
    };
    const launch = planWorkerLaunch({ worktree, attemptDir, argv, isolation: "host", envOverrides: true }, env);
    expect([launch.command, launch.args, launch.cwd]).toEqual([argv[0], argv.slice(1), worktree]);
    expect(launch.env).toEqual({ HOME: env.HOME, TMPDIR: env.TMPDIR, ZDOTDIR: env.ZDOTDIR, PATH: env.PATH,
      HTTPS_PROXY: env.HTTPS_PROXY, https_proxy: env.https_proxy, NO_PROXY: "configured", no_proxy: env.no_proxy,
      LITELLM_LOCAL_MODEL_COST_MAP: "1", PWD: worktree, HC_BOT_ATTEMPT_DIR: attemptDir,
      GIT_OPTIONAL_LOCKS: "0", CLAUDE_CODE_SILENT_TURN_REMINDER: "0" });
    const flags = ["--worktree", worktree, "--attempt-dir", attemptDir, "--isolation", "host", "--env-overrides"];
    expect(await runWorkerWrapper([...flags, "--", ...argv], env)).toBe(42);
    expect(() => planWorkerLaunch({ worktree, attemptDir, argv, isolation: "host", envOverrides: true }, {}))
      .toThrow("Invalid Worker environment overrides");

    const sandbox = planWorkerLaunch({ worktree, attemptDir, argv }, env);
    expect(sandbox.command).toBe("/usr/bin/sandbox-exec");
    expect(sandbox.env).toMatchObject({ HOME: attemptDir, TMPDIR: attemptDir, PWD: worktree, HC_BOT_ATTEMPT_DIR: attemptDir });
    expect(sandbox.env.HTTPS_PROXY).toBeUndefined();
    expect(sandbox.env[WORKER_ENV_OVERRIDES]).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Guard checks Python script argv when the terminal has no agent report", async () => {
  const core = { hostId: "host-a", coreSessionId: "101" };
  await withWorker(async ({ terminal, worker }) => {
    const script = "/fixture/catpaw-gateway/scripts/codex.py";
    const wrapped = { ...terminal, status: null, foreground: { name: "Python", argv: ["/opt/python/Python", "-u", script] } };
    const hc = { get: async () => wrapped, coreSession: async () => core };
    expect(await inspectTerminalInstance(hc, worker.fingerprint, "starting")).toEqual({ status: "unavailable" });
    expect((await inspectTerminalInstance(hc, worker.fingerprint)).status).toBe("ok");
    for (const argv of [["Python"], ["Python", "-c", script], ["Python", "/fixture/other.py", script]]) {
      expect(agentMismatch("codex", { ...wrapped, foreground: { name: "Python", argv } })).toBe("app_unconfirmed");
    }
    expect(agentMismatch("codex", { ...wrapped, status: { app: "claude-code" } })).toBe("app_changed");
    expect(agentMismatch("codex", { ...wrapped, foreground: { name: "zsh" }, status: { app: "codex" } })).toBe("shell_foreground");
  });
});

test("Worker uses the saved chat owner and emits the standard linkage labels", async () => {
  await withWorker(async ({ dispatcher, worker, runArgs, repoPath, terminal, db }) => {
    expect(terminal.labels).toEqual({
      bot_attempt: worker.attemptId, "herdr.bot": "review", "herdr.bot_work": worker.workId,
      "herdr.bot_repo": repoPath, "herdr.bot_git_common": realpathSync(join(repoPath, ".git")),
      "herdr.bot_agent": "codex", "herdr.bot_isolation": "sandbox", "herdr.bot_space": "sp-fixture",
    });
    expect(runArgs.slice(runArgs.lastIndexOf("--") - 2)).toEqual(["--isolation", "sandbox", "--", "/fixture/review/codex", "--fixture"]);
    const input = { chatId: worker.chatId, externalId: "different-task", repoPath, agent: "codex" as const, taskSpec: "fixture" };
    await expect(dispatcher.dispatch({ ...input, botId: "main" })).rejects.toThrow(/does not match/);
    await expect(dispatcher.dispatch({ ...input, runTag: "unknown-run" })).rejects.toThrow(/does not belong/);

    const controls = new ControlPlane(db, {
      dispatch: async (task) => { expect(task.botId).toBe("review"); return worker; },
      control: (workId, command) => dispatcher.control(workId, command),
    });
    const dispatched = await controls.dispatchWorker({ chat_id: worker.chatId, bot_id: "main", repo_path: repoPath, task_spec: "fixture" });
    expect(dispatched.work_id).toBe(worker.workId);
  }, { botId: "review" });
});

test("a child Bot's explicit host setting controls the Worker launch", async () => {
  await withWorker(async ({ runArgs, terminal }) => {
    expect(terminal.labels?.["herdr.bot_isolation"]).toBe("host");
    expect(runArgs.slice(runArgs.lastIndexOf("--") - 2)).toEqual(["--isolation", "host", "--", "/fixture/review/codex", "--fixture"]);
  }, { botId: "review", isolation: "host" });
});

test("idle reaping skips a Worker attached by the app under either pane label", async () => {
  await withWorker(async ({ worker, dispatcher, actions, terminal, changeTerminal }) => {
    for (const label of ["herdr.tab", "herdr.space"]) {
      changeTerminal({ labels: { bot_attempt: worker.attemptId, [label]: "attached" } });
      expect(await dispatcher.reapIdleWorkers({ now: Date.now() + 100_000, idleTtlMs: 1_000 })).toEqual([]);
      expect(actions).toEqual([]);
      expect(terminal.state).toBe("live");
    }
  });
});

test("idle reaping preserves a terminal attached before removal", async () => {
  await withWorker(async (fixture) => {
    const { worker, dispatcher } = fixture;
    expect(await dispatcher.reapIdleWorkers({ now: Date.now() + 100_000, idleTtlMs: 1_000 })).toEqual([]);
    expect(fixture.actions).toEqual([["kill", "--", worker.terminalName]]);
    expect(fixture.terminal.labels?.["herdr.tab"]).toBe("new-tab");
  }, { keepAfterKill: true });
});

test("a terminal that finishes before control is marked stale immediately", async () => {
  await withWorker(async (fixture) => {
    fixture.changeTerminal({ state: "finished", foreground: null });
    expect(await fixture.dispatcher.control(fixture.worker.workId, { kind: "kill" }))
      .toEqual({ status: "stale_session", reason: "terminal_not_live" });
    expect(fixture.actions).toEqual([]);
  });
});
