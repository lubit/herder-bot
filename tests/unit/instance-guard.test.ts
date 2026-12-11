import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { ChatLedger, openDatabase } from "../../src/core/db.ts";
import { HcClient } from "../../src/core/hc-client.ts";
import type { HcTerminal } from "../../src/core/hc-client.ts";

const live = {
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
}) => Promise<void>): Promise<void> {
  const { WorkerDispatcher } = await load(import("../../src/worker/dispatcher.ts"));
  const base = resolve(import.meta.dir, "../../.tmp-tests");
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "guard-"));
  const db = openDatabase(":memory:");
  try {
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
    git("init", "-q");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false",
      "-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture", "--allow-empty");
    const ledger = new ChatLedger(db);
    const chatId = ledger.createChat({ channel: "test" });
    let terminal: HcTerminal = live;
    let corePid = 101;
    let actions: readonly (readonly string[])[] = [];
    const hc = new HcClient(async (_, args) => {
      function json(value: unknown) { return { exitCode: 0, stdout: JSON.stringify(value), stderr: "" }; }
      switch (args[0]) {
        case "server": return json({ core: { id: "host-a" }, pid: corePid });
        case "run": {
          const name = args[args.indexOf("--name") + 1];
          const label = args[args.indexOf("--label") + 1]!.split("=");
          terminal = { ...terminal, name, labels: { [label[0]!]: label[1]! } };
          return json(terminal);
        }
        case "get": return json(terminal);
        default:
          actions = [...actions, args];
          return json({});
      }
    });
    const dispatcher = new WorkerDispatcher(db, hc, {
      stateDir: join(root, "state"), worktreesDir: join(root, "worktrees"),
    });
    const worker = await dispatcher.dispatch({ chatId, externalId: "task", repoPath: root, agent: "codex", taskSpec: "initial task" });
    actions = [];
    await run({ db, ledger, worker, dispatcher,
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

test("verified actions use the unique terminal name and never request force", async () => {
  await withWorker(async (fixture) => {
    const { worker, dispatcher } = fixture;
    expect(await dispatcher.send(worker.workId, "--literal text")).toEqual({ status: "ok" });
    expect(await dispatcher.control(worker.workId, { kind: "label", labels: ["owner=bot"] })).toEqual({ status: "ok" });
    expect(fixture.actions).toEqual([
      ["send", "--", worker.terminalName, "--literal text"],
      ["label", "--", worker.terminalName, "owner=bot"],
    ]);
  });
});

test("a terminal that finishes before control is marked stale immediately", async () => {
  await withWorker(async (fixture) => {
    fixture.changeTerminal({ state: "finished", foreground: null });
    expect(await fixture.dispatcher.control(fixture.worker.workId, { kind: "kill" }))
      .toEqual({ status: "stale_session", reason: "terminal_not_live" });
    expect(fixture.actions).toEqual([]);
  });
});
