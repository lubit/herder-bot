import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BrainEngine } from "../../src/chat/brain.ts";
import { HerdrLocalChannelAdapter, InboundHub } from "../../src/chat/channel.ts";
import { SqliteChatStore } from "../../src/chat/contracts.ts";
import { registerOrcaRunRoutes } from "../../src/chat/routes/orca-runs.ts";
import { ChatServer } from "../../src/chat/server.ts";
import { createStyler } from "../../src/chat/tui-format.ts";
import { createTuiRunCommands, formatHistoryTurnForTui, routeTuiRunEvent } from "../../src/chat/tui-runs.ts";
import { ChatLedger, openDatabase } from "../../src/core/db.ts";
import { HcClient, type HcTerminal } from "../../src/core/hc-client.ts";
import { readRuns } from "../../src/core/orca-board.ts";
import { readWorkerAnswer, stageWorkerEvent } from "../../src/worker/attempt-protocol.ts";
import { ControlPlane, OrchestrationForbiddenError } from "../../src/worker/control-plane.ts";
import { botLabel, botRunLabel, readWorkerAttempt, WorkerDispatcher } from "../../src/worker/dispatcher.ts";
import { attemptLabel } from "../../src/worker/instance-guard.ts";
import { RunSupervisor } from "../../src/worker/run-supervisor.ts";
import { SqliteRunStore } from "../../src/worker/run-store.ts";

interface MockTerminalRecord {
  address: string;
  name: string;
  labels: Record<string, string>;
  state: "live" | "finished";
  status: { state: string; app: string };
  foreground: { name: string; pid: number };
  identity: string;
  instance_id: string;
  created_ms: number;
  status_ms: number;
}

function createGitRepo(root: string, name: string): string {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  execFileSync("/usr/bin/git", ["-C", repo, "init", "-q"], { stdio: "ignore" });
  execFileSync("/usr/bin/git", ["-C", repo, "config", "user.email", "test@example.com"], { stdio: "ignore" });
  execFileSync("/usr/bin/git", ["-C", repo, "config", "user.name", "Tester"], { stdio: "ignore" });
  writeFileSync(join(repo, "README.md"), "# fixture\n");
  execFileSync("/usr/bin/git", ["-C", repo, "add", "README.md"], { stdio: "ignore" });
  execFileSync("/usr/bin/git", ["-C", repo, "commit", "-qm", "init"], { stdio: "ignore" });
  return realpathSync(repo);
}

function createMockHc(getNow: () => number) {
  let seq = 0;
  const byAddress = new Map<string, MockTerminalRecord>();
  const byName = new Map<string, MockTerminalRecord>();
  const sentMessages: Array<{ terminal: string; text: string }> = [];
  const killedTerminals: string[] = [];
  const runArgLists: Array<readonly string[]> = [];

  const toHcTerminal = (t: MockTerminalRecord): HcTerminal => ({
    address: t.address,
    name: t.name,
    labels: { ...t.labels },
    state: t.state,
    status: { ...t.status },
    foreground: { ...t.foreground },
    identity: t.identity,
    instance_id: t.instance_id,
    created_ms: t.created_ms,
    status_ms: t.status_ms,
  });

  const hc = new HcClient(async (_bin, args) => {
    const cmd = args[0];
    if (cmd === "server" && args[1] === "status") {
      return { exitCode: 0, stderr: "", stdout: JSON.stringify({ core: { id: "host-test" }, pid: 4242, core_session_id: "sess-1" }) };
    }
    if (cmd === "ls") {
      return { exitCode: 0, stderr: "", stdout: JSON.stringify({ terminals: [...byAddress.values()].map(toHcTerminal) }) };
    }
    if (cmd === "get") {
      const target = args[1]!;
      const term = byAddress.get(target) ?? byName.get(target);
      if (!term) return { exitCode: 1, stderr: JSON.stringify({ error: { kind: "not_found" } }), stdout: "" };
      return { exitCode: 0, stderr: "", stdout: JSON.stringify(toHcTerminal(term)) };
    }
    if (cmd === "run") {
      runArgLists.push([...args]);
      const nameIdx = args.indexOf("--name");
      const name = nameIdx >= 0 ? args[nameIdx + 1]! : `term-${++seq}`;
      const labels: Record<string, string> = {};
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === "--label" && args[i + 1]) {
          const pair = args[i + 1]!;
          const eq = pair.indexOf("=");
          if (eq > 0) labels[pair.slice(0, eq)] = pair.slice(eq + 1);
        }
      }
      seq += 1;
      const address = `t${seq}`;
      const now = getNow();
      const rec: MockTerminalRecord = {
        address,
        name,
        labels,
        state: "live",
        status: { state: "working", app: "codex" },
        foreground: { name: "codex", pid: 1000 + seq },
        identity: `id-${address}`,
        instance_id: labels[attemptLabel] ?? `inst-${seq}`,
        created_ms: now,
        status_ms: now,
      };
      byAddress.set(address, rec);
      byName.set(name, rec);
      return { exitCode: 0, stderr: "", stdout: JSON.stringify(toHcTerminal(rec)) };
    }
    if (cmd === "send") {
      const sepIdx = args.indexOf("--");
      const target = args[sepIdx + 1]!;
      const text = args[sepIdx + 2]!;
      const term = byAddress.get(target) ?? byName.get(target);
      if (!term || term.state !== "live") {
        return { exitCode: 1, stderr: JSON.stringify({ error: { kind: "not_found" } }), stdout: "" };
      }
      sentMessages.push({ terminal: term.address, text });
      return { exitCode: 0, stderr: "", stdout: "" };
    }
    if (cmd === "kill") {
      const sepIdx = args.indexOf("--");
      const target = args[sepIdx + 1]!;
      const term = byAddress.get(target) ?? byName.get(target);
      if (!term) return { exitCode: 1, stderr: JSON.stringify({ error: { kind: "not_found" } }), stdout: "" };
      term.state = "finished";
      killedTerminals.push(term.address);
      return { exitCode: 0, stderr: "", stdout: "" };
    }
    if (cmd === "rm") {
      const sepIdx = args.indexOf("--");
      const target = args[sepIdx + 1]!;
      const term = byAddress.get(target) ?? byName.get(target);
      if (!term) return { exitCode: 1, stderr: JSON.stringify({ error: { kind: "not_found" } }), stdout: "" };
      byAddress.delete(term.address);
      byName.delete(term.name);
      return { exitCode: 0, stderr: "", stdout: "" };
    }
    return { exitCode: 1, stderr: `unsupported hc command: ${args.join(" ")}`, stdout: "" };
  });

  return { hc, byAddress, byName, sentMessages, killedTerminals, runArgLists };
}

async function withWorkspace(run: (root: string) => Promise<void>): Promise<void> {
  const base = resolve(import.meta.dir, "../../.tmp-tests");
  mkdirSync(base, { recursive: true });
  const root = realpathSync(mkdtempSync(join(base, "run-lifecycle-")));
  try {
    await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("Run lifecycle integration", () => {
  it("orchestrates dual parallel workers -> question & HTTP answer -> done -> wakeSummaryTurn", async () => {
    await withWorkspace(async (root) => {
      let now = 1_700_000_000_000;
      const clock = () => now;
      const repoA = createGitRepo(root, "repo-a");
      const repoB = createGitRepo(root, "repo-b");
      const stateDir = join(root, "state");
      const worktreesDir = join(root, "worktrees");
      const db = openDatabase(join(root, "bot.db"));

      const mock = createMockHc(clock);
      const runStore = new SqliteRunStore(db, { clock });
      const dispatcher = new WorkerDispatcher(db, mock.hc, { stateDir, worktreesDir, clock });
      const controlPlane = new ControlPlane(db, dispatcher, [], runStore);
      const woken: Array<{ botId: string; turnId: string }> = [];
      const supervisor = new RunSupervisor({
        db,
        store: runStore,
        dispatcher,
        clock,
        wakeSummaryTurn: (botId, turnId) => { woken.push({ botId, turnId }); },
      });

      const chatStore = new SqliteChatStore(db);
      const hub = new InboundHub();
      const localAdapter = new HerdrLocalChannelAdapter();
      hub.register(localAdapter);
      const brain = new BrainEngine({ store: chatStore, hub });
      const server = new ChatServer({
        store: chatStore,
        hub,
        localAdapter,
        brain,
        db,
        endpointPath: join(stateDir, "endpoint.json"),
      });
      registerOrcaRunRoutes(server, {
        store: runStore,
        deliverPendingAnswers: () => supervisor.deliverPendingAnswers(),
        stopWorker: (workId) => dispatcher.control(workId, { kind: "kill" }),
      });

      const started = await server.start();
      const headers = { "Content-Type": "application/json", Authorization: `Bearer ${started.token}` };
      try {
        const ledger = new ChatLedger(db, clock);
        const chatId = ledger.createChat({ chatId: "chat-dual", botId: "main", channel: "herdr_local" });
        const originTurn = ledger.submitTurn({ chatId, clientMsgId: "u-1", userText: "Fix repos A and B" });

        const dispatched = controlPlane.dispatchRun(
          {
            objective: "Coordinate fixes across repo-a and repo-b",
            dispatches: [
              { target_kind: "worker", target_agent: "codex", repo_path: repoA, title: "Fix A", task_spec: "Fix A" },
              { target_kind: "worker", target_agent: "codex", repo_path: repoB, title: "Fix B", task_spec: "Fix B" },
            ],
          },
          { botId: "main", chatId, turnId: originTurn, turnKind: "user", principal: "bot" },
        );
        expect(dispatched.ok).toBe(true);
        expect(dispatched.dispatches).toHaveLength(2);

        // First tick launches both workers in parallel with herdr.bot & herdr.bot_run labels.
        await supervisor.tick();
        const afterLaunch = runStore.getRunView(dispatched.run_id)!;
        expect(afterLaunch.dispatches.every((d) => d.status === "running" && d.work_id !== null)).toBe(true);
        expect(mock.runArgLists).toHaveLength(2);
        for (const args of mock.runArgLists) {
          expect(args).toContain(`${botLabel}=main`);
          expect(args).toContain(`${botRunLabel}=${dispatched.run_id}`);
        }

        const [d1, d2] = afterLaunch.dispatches;
        const a1 = readWorkerAttempt(db, d1!.work_id!)!;
        const a2 = readWorkerAttempt(db, d2!.work_id!)!;

        // Worker 1 stages a flat question event; supervisor scans & consumes it.
        stageWorkerEvent(a1.attempt_path, a1.attempt_identity, {
          event_id: "q_work1_01", seq: 1, kind: "question",
          text: "Should I bump minor version?", choices: ["Yes", "No"], allow_text: false,
        });
        await supervisor.tick();
        const waitingView = runStore.getRunView(dispatched.run_id)!;
        expect(waitingView.dispatches[0]!.status).toBe("waiting_for_input");
        const q1 = waitingView.questions[0]!;
        expect(q1.status).toBe("open");

        // waiting_for_input worker MUST be exempt from idle reaping even when idle past TTL.
        mock.byAddress.get(a1.terminal_id!)!.status.state = "idle";
        now += 600_000;
        const reaped = await dispatcher.reapIdleWorkers({ now, idleTtlMs: 60_000 });
        expect(reaped).not.toContain(d1!.work_id!);
        expect(runStore.getDispatch(d1!.dispatch_id)?.status).toBe("waiting_for_input");

        // HTTP GET /v1/orca/runs lists the run.
        const listRes = await fetch(`http://127.0.0.1:${started.port}/v1/orca/runs?bot_id=main&status=open`, { headers });
        expect(listRes.status).toBe(200);
        const listBody = (await listRes.json()) as { ok: boolean; runs: Array<{ run: { run_id: string } }> };
        expect(listBody.runs.map((r) => r.run.run_id)).toContain(dispatched.run_id);

        // HTTP POST /v1/orca/runs/answer: 409 on version mismatch, 422 on invalid choice, 200 on valid choice.
        const r409 = await fetch(`http://127.0.0.1:${started.port}/v1/orca/runs/answer`, {
          method: "POST", headers, body: JSON.stringify({ question_id: q1.short_id, version: 99, choice: "Yes" }),
        });
        expect(r409.status).toBe(409);

        const r422 = await fetch(`http://127.0.0.1:${started.port}/v1/orca/runs/answer`, {
          method: "POST", headers, body: JSON.stringify({ question_id: q1.short_id, version: 1, choice: "Maybe" }),
        });
        expect(r422.status).toBe(422);

        const r200 = await fetch(`http://127.0.0.1:${started.port}/v1/orca/runs/answer`, {
          method: "POST", headers, body: JSON.stringify({ question_id: q1.short_id, version: 1, choice: "Yes" }),
        });
        expect(r200.status).toBe(200);
        const ansBody = (await r200.json()) as { ok: boolean; delivery: string };
        expect(ansBody.delivery).toBe("written");

        // Worker 1 reads answer.<event_id>.json and received self-contained PTY wake prompt.
        const diskAnswer = readWorkerAnswer(a1.attempt_path, a1.attempt_identity, "q_work1_01");
        expect(diskAnswer?.status).toBe("answered");
        expect(diskAnswer?.choice).toBe("Yes");
        expect(mock.sentMessages.some((m) => m.terminal === a1.terminal_id && m.text.includes("hc-bot reply read-answer q_work1_01"))).toBe(true);

        // Both workers stage done -> tick settles both and wakes summary turn exactly once.
        stageWorkerEvent(a1.attempt_path, a1.attempt_identity, {
          event_id: "ev_done1_1", seq: 2, kind: "done", text: "Repo A patched",
        });
        stageWorkerEvent(a2.attempt_path, a2.attempt_identity, {
          event_id: "ev_done2_1", seq: 1, kind: "done", text: "Repo B patched",
        });
        await supervisor.tick();
        await supervisor.tick();

        const finalView = runStore.getRunView(dispatched.run_id)!;
        expect(finalView.run.status).toBe("synthesizing");
        expect(finalView.run.summary_turn_id).toBeTruthy();
        expect(woken).toEqual([{ botId: "main", turnId: finalView.run.summary_turn_id! }]);

        // orca-board readRuns exposes the run snapshot cleanly.
        expect(readRuns(db, "main").map((r) => r.run.run_id)).toContain(dispatched.run_id);
      } finally {
        await server.stop();
        db.close();
      }
    });
  });

  it("recovers starting terminals (rebind vs fail), redelivers offline answers, and retries interrupted summaries", async () => {
    await withWorkspace(async (root) => {
      const now = 1_700_000_000_000;
      const clock = () => now;
      const repo = createGitRepo(root, "repo-rec");
      const stateDir = join(root, "state");
      const worktreesDir = join(root, "worktrees");
      const db = openDatabase(join(root, "bot.db"));
      const mock = createMockHc(clock);
      const runStore = new SqliteRunStore(db, { clock });
      const dispatcher = new WorkerDispatcher(db, mock.hc, { stateDir, worktreesDir, clock });

      try {
        const ledger = new ChatLedger(db, clock);
        const chatId = ledger.createChat({ chatId: "chat-rec", botId: "main", channel: "herdr_local" });
        const originTurn = ledger.submitTurn({ chatId, clientMsgId: "rec-1", userText: "Recover me" });

        // 1. Run with 2 starting dispatches: dRebind has a live terminal in hc.ls() (bot_work crashed before storing terminal_id),
        //    dMissing has no terminal in hc.ls().
        const run1 = runStore.createRun({
          origin: { botId: "main", chatId, turnId: originTurn, turnKind: "user", principal: "bot" },
          objective: "Recovery run",
          delegationDepth: 0,
          dispatches: [
            { target_kind: "worker", target_agent: "codex", repo_path: repo, title: "Rebindable", task_spec: "Task 1" },
            { target_kind: "worker", target_agent: "codex", repo_path: repo, title: "Lost", task_spec: "Task 2" },
          ],
        });
        const [dRebind, dMissing] = run1.dispatches;
        const rebindAttemptId = dRebind!.current_attempt_id!;
        runStore.claimDispatch(dRebind!.dispatch_id, rebindAttemptId);
        runStore.claimDispatch(dMissing!.dispatch_id, dMissing!.current_attempt_id!);

        // Simulate crash between hc.runTerminal and DB terminal_id update for dRebind.
        const attemptDir = join(stateDir, "attempts", rebindAttemptId);
        mkdirSync(attemptDir, { recursive: true, mode: 0o700 });
        const rebindWorkId = randomUUID();
        const termName = "bot-" + rebindAttemptId.replaceAll("-", "").slice(0, 28);
        db.run(
          "INSERT INTO bot_work(work_id, source, external_id, generation, run_id, attempt_id, host_id, created_at) VALUES (?, 'run', ?, 1, ?, ?, 'host-test', ?)",
          rebindWorkId, dRebind!.dispatch_id, randomUUID(), rebindAttemptId, now,
        );
        db.run(
          "INSERT INTO bot_worker_attempts(work_id, chat_id, repo_path, worktree_path, attempt_path, last_activity_at) VALUES (?, ?, ?, ?, ?, ?)",
          rebindWorkId, chatId, repo, join(worktreesDir, "wt-rebind"), attemptDir, now,
        );
        mock.byAddress.set("t77", {
          address: "t77",
          name: termName,
          labels: { [attemptLabel]: rebindAttemptId },
          state: "live",
          status: { state: "working", app: "codex" },
          foreground: { name: "codex", pid: 7777 },
          identity: "id-t77",
          instance_id: rebindAttemptId,
          created_ms: now,
          status_ms: now,
        });
        mock.byName.set(termName, mock.byAddress.get("t77")!);

        // 2. Run with an offline-saved answer (delivered_at = NULL) waiting for redelivery.
        const run2 = runStore.createRun({
          origin: { botId: "main", chatId, turnId: originTurn, turnKind: "user", principal: "bot" },
          objective: "Offline answer run",
          delegationDepth: 0,
          dispatches: [{ target_kind: "worker", target_agent: "codex", repo_path: repo, title: "Q worker", task_spec: "Ask" }],
        });
        const dQ = run2.dispatches[0]!;
        const qAttempt = dQ.current_attempt_id!;
        runStore.claimDispatch(dQ.dispatch_id, qAttempt);
        const wQ = await dispatcher.dispatch({
          chatId, source: "run", externalId: dQ.dispatch_id, repoPath: repo,
          agent: "codex", taskSpec: "Ask", attemptId: qAttempt, botId: "main", runTag: run2.run.run_id,
        });
        runStore.bindWorker(dQ.dispatch_id, qAttempt, wQ.workId);
        runStore.applyWorkerEvent(dQ.dispatch_id, qAttempt, {
          protocol_version: 1, event_id: "q_offline1", seq: 1, kind: "question", text: "Continue?",
        });
        // Answer via TUI offline (no daemon -> delivered_at stays NULL, no answer file written yet).
        const tuiCmds = createTuiRunCommands({ db, botId: "main", getDaemon: async () => undefined });
        const qView = runStore.getRunView(run2.run.run_id)!.questions[0]!;
        const offlineMsg = await tuiCmds["/answer"](`${qView.short_id} Yes go ahead`);
        expect(offlineMsg).toContain("delivered_at=NULL");
        expect(readWorkerAnswer(wQ.attemptDir, wQ.attemptIdentity, "q_offline1")).toBeNull();

        // 3. Run with an interrupted run_summary turn ready to retry on restart.
        const run3 = runStore.createRun({
          origin: { botId: "main", chatId, turnId: originTurn, turnKind: "user", principal: "bot" },
          objective: "Interrupted summary run",
          delegationDepth: 0,
          dispatches: [{ target_kind: "worker", target_agent: "codex", repo_path: repo, title: "S", task_spec: "Done" }],
        });
        runStore.settleDispatch(run3.dispatches[0]!.dispatch_id, run3.dispatches[0]!.current_attempt_id, "done", '{"text":"ok"}');
        const interruptedTurnId = runStore.getRun(run3.run.run_id)!.run.summary_turn_id!;
        db.run("UPDATE chat_turns SET status = 'interrupted' WHERE turn_id = ?", interruptedTurnId);

        // Restart fresh supervisor and run recover().
        const woken: Array<{ botId: string; turnId: string }> = [];
        const supervisor = new RunSupervisor({
          db,
          store: runStore,
          dispatcher,
          clock,
          wakeSummaryTurn: (botId, turnId) => { woken.push({ botId, turnId }); },
        });
        await supervisor.start();

        // Starting dispatch A rebound -> running; dispatch B missing -> failed(dispatch_failed).
        const rebindAfter = runStore.getDispatch(dRebind!.dispatch_id)!;
        expect(rebindAfter.status).toBe("running");
        expect(rebindAfter.work_id).toBe(rebindWorkId);
        expect(runStore.getDispatch(dMissing!.dispatch_id)?.status).toBe("failed");

        // Offline answer delivered on recover -> answer file exists & delivered_at populated.
        expect(readWorkerAnswer(wQ.attemptDir, wQ.attemptIdentity, "q_offline1")?.text).toBe("Yes go ahead");
        expect(runStore.listUndeliveredAnswers()).toHaveLength(0);

        // Interrupted summary re-queued (attempts=2) and woken.
        expect(runStore.getRun(run3.run.run_id)?.run.summary_attempts).toBe(2);
        expect(woken).toEqual([{ botId: "main", turnId: interruptedTurnId }]);
      } finally {
        db.close();
      }
    });
  });

  it("nudges silent idle workers once and settles failed(no_reply) after grace period", async () => {
    await withWorkspace(async (root) => {
      let now = 1_700_000_000_000;
      const clock = () => now;
      const repo = createGitRepo(root, "repo-silent");
      const db = openDatabase(join(root, "bot.db"));
      const mock = createMockHc(clock);
      const runStore = new SqliteRunStore(db, { clock });
      const dispatcher = new WorkerDispatcher(db, mock.hc, { stateDir: join(root, "state"), worktreesDir: join(root, "wt"), clock });
      const woken: string[] = [];
      const supervisor = new RunSupervisor({
        db,
        store: runStore,
        dispatcher,
        clock,
        idleNoReplyMs: 10_000,
        nudgeGraceMs: 5_000,
        wakeSummaryTurn: (_botId, turnId) => { woken.push(turnId); },
      });

      try {
        const ledger = new ChatLedger(db, clock);
        const chatId = ledger.createChat({ chatId: "chat-silent", botId: "main", channel: "herdr_local" });
        const originTurn = ledger.submitTurn({ chatId, clientMsgId: "s-1", userText: "Run silent test" });
        const snap = runStore.createRun({
          origin: { botId: "main", chatId, turnId: originTurn, turnKind: "user", principal: "bot" },
          objective: "Silent worker test",
          delegationDepth: 0,
          dispatches: [{ target_kind: "worker", target_agent: "codex", repo_path: repo, title: "Silent", task_spec: "Do stuff" }],
        });

        await supervisor.tick();
        const d = runStore.getDispatch(snap.dispatches[0]!.dispatch_id)!;
        const work = readWorkerAttempt(db, d.work_id!)!;
        const initialSendCount = mock.sentMessages.length;

        // Worker goes idle without staging any event.
        mock.byAddress.get(work.terminal_id!)!.status.state = "idle";
        now += 11_000;
        await supervisor.tick();
        expect(mock.sentMessages.length).toBe(initialSendCount + 1);
        expect(mock.sentMessages.at(-1)!.text).toContain("hc-bot reply --kind done");
        expect(runStore.getDispatch(d.dispatch_id)?.status).toBe("running");

        // Still idle after nudgeGraceMs -> settled failed(no_reply), killed, summary woken.
        now += 6_000;
        await supervisor.tick();
        const settled = runStore.getDispatch(d.dispatch_id)!;
        expect(settled.status).toBe("failed");
        expect(settled.result_json).toContain("no_reply");
        expect(mock.killedTerminals).toContain(work.terminal_id!);
        expect(woken).toHaveLength(1);
      } finally {
        db.close();
      }
    });
  });

  it("blocks orchestration tools during a running run_summary turn and handles TUI rendering & kept-worker cancel", async () => {
    await withWorkspace(async (root) => {
      const now = 1_700_000_000_000;
      const clock = () => now;
      const repo = createGitRepo(root, "repo-gate");
      const db = openDatabase(join(root, "bot.db"));
      const mock = createMockHc(clock);
      const runStore = new SqliteRunStore(db, { clock });
      const dispatcher = new WorkerDispatcher(db, mock.hc, { stateDir: join(root, "state"), worktreesDir: join(root, "wt"), clock });
      const controlPlane = new ControlPlane(db, dispatcher, [], runStore);

      try {
        const ledger = new ChatLedger(db, clock);
        const chatId = ledger.createChat({ chatId: "chat-gate", botId: "main", channel: "herdr_local" });
        const originTurn = ledger.submitTurn({ chatId, clientMsgId: "g-1", userText: "Initial request" });

        // 1. Server-side gate: while run_summary turn is running on chatId, both dispatchRun & dispatchWorker MUST fail.
        const summaryTurnId = `turn_${randomUUID()}`;
        db.run(
          "INSERT INTO chat_turns(turn_id, chat_id, client_msg_id, user_text, turn_kind, status) VALUES (?, ?, 'run_summary:r1', '[run:r1 summary]', 'run_summary', 'running')",
          summaryTurnId, chatId,
        );
        let runGateErr: unknown;
        try {
          controlPlane.dispatchRun({
            chat_id: chatId,
            objective: "Recursive dispatch",
            dispatches: [{ target_kind: "worker", target_agent: "codex", repo_path: repo, title: "Loop", task_spec: "Loop" }],
          });
        } catch (err) {
          runGateErr = err;
        }
        expect(runGateErr instanceof OrchestrationForbiddenError).toBe(true);

        let workerGateErr: unknown;
        try {
          await controlPlane.dispatchWorker({
            chat_id: chatId, repo_path: repo, task_spec: "Recursive worker",
          });
        } catch (err) {
          workerGateErr = err;
        }
        expect(workerGateErr instanceof OrchestrationForbiddenError).toBe(true);

        // Once summary finishes, dispatch is allowed again.
        db.run("UPDATE chat_turns SET status = 'succeeded', reply_md = 'Summary complete' WHERE turn_id = ?", summaryTurnId);

        // 2. TUI 3-state async rendering: idle print, replying buffer, startup replay [run ... 汇总].
        const styler = createStyler(false);
        const summaryEvent = {
          kind: "turn_done" as const,
          turn_id: summaryTurnId,
          payload: { turn_kind: "run_summary" as const, run_id: "run_abc123", status: "succeeded", reply_md: "All done!" },
        };
        const idleRoute = routeTuiRunEvent(summaryEvent, { isReplying: false, styler });
        expect(idleRoute).toEqual({ handled: true, action: "print", text: "[run run_abc123 汇总]\nAll done!" });
        const busyRoute = routeTuiRunEvent(summaryEvent, { isReplying: true, styler });
        expect(busyRoute).toEqual({ handled: true, action: "buffer", text: "[run run_abc123 汇总]\nAll done!" });
        expect(routeTuiRunEvent(
          { kind: "delta", turn_id: summaryTurnId, payload: { turn_kind: "run_summary", text: "partial" } },
          { isReplying: false, styler },
        )).toEqual({ handled: true, action: "ignore" });
        const replay = formatHistoryTurnForTui(
          { turn_id: summaryTurnId, turn_kind: "run_summary", client_msg_id: "run_summary:run_abc123", user_text: "[run:run_abc123 summary]", reply_md: "All done!" },
          styler,
        );
        expect(replay).toContain("[run run_abc123 汇总]");
        expect(replay).not.toContain("you>");

        // 3. Cancel on a human-kept worker preserves taken_over without killing PTY.
        const runSnap = runStore.createRun({
          origin: { botId: "main", chatId, turnId: originTurn, turnKind: "user", principal: "bot" },
          objective: "Cancel kept test",
          delegationDepth: 0,
          dispatches: [{ target_kind: "worker", target_agent: "codex", repo_path: repo, title: "Kept", task_spec: "Keep me" }],
        });
        const d = runSnap.dispatches[0]!;
        runStore.claimDispatch(d.dispatch_id, d.current_attempt_id!);
        const worker = await dispatcher.dispatch({
          chatId, source: "run", externalId: d.dispatch_id, repoPath: repo,
          agent: "codex", taskSpec: "Keep me", attemptId: d.current_attempt_id!, botId: "main", runTag: runSnap.run.run_id,
        });
        runStore.bindWorker(d.dispatch_id, d.current_attempt_id!, worker.workId);
        // Mark human_kept directly on bot_work, then cancel via /cancel.
        db.run("UPDATE bot_work SET human_kept = 1 WHERE work_id = ?", worker.workId);
        const tuiCmds = createTuiRunCommands({ db, botId: "main", getDaemon: async () => undefined });
        const cancelMsg = await tuiCmds["/cancel"](d.dispatch_id);
        expect(cancelMsg).toContain("taken_over");
        expect(runStore.getDispatch(d.dispatch_id)?.status).toBe("taken_over");
        expect(mock.killedTerminals).not.toContain(worker.terminalId);
        expect(existsSync(worker.worktreePath)).toBe(true);
      } finally {
        db.close();
      }
    });
  });
});
