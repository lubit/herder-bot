import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { BrainEngine } from "../../src/chat/brain.ts";
import { HerdrLocalChannelAdapter, InboundHub } from "../../src/chat/channel.ts";
import { SqliteChatStore } from "../../src/chat/contracts.ts";
import { registerOrcaRunRoutes } from "../../src/chat/routes/orca-runs.ts";
import { ChatServer } from "../../src/chat/server.ts";
import { ChatLedger, openDatabase } from "../../src/core/db.ts";
import { HcClient, type HcTerminal } from "../../src/core/hc-client.ts";
import {
  answerFileName, eventFileName, fileIdentity, readWorkerAnswer, stageWorkerEvent,
} from "../../src/worker/attempt-protocol.ts";
import { readWorkerAttempt, WorkerDispatcher } from "../../src/worker/dispatcher.ts";
import { attemptLabel } from "../../src/worker/instance-guard.ts";
import { RunSupervisor } from "../../src/worker/run-supervisor.ts";
import { MAX_SUMMARY_ATTEMPTS, SqliteRunStore } from "../../src/worker/run-store.ts";

interface MockTerminal {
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

function initFixtureRepo(root: string, name: string): string {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  execFileSync("/usr/bin/git", ["-C", repo, "init", "-q"], { stdio: "ignore" });
  execFileSync("/usr/bin/git", ["-C", repo, "config", "user.email", "adv@example.com"], { stdio: "ignore" });
  execFileSync("/usr/bin/git", ["-C", repo, "config", "user.name", "Adversary"], { stdio: "ignore" });
  writeFileSync(join(repo, "index.ts"), "export const ok = true;\n");
  execFileSync("/usr/bin/git", ["-C", repo, "add", "index.ts"], { stdio: "ignore" });
  execFileSync("/usr/bin/git", ["-C", repo, "commit", "-qm", "init"], { stdio: "ignore" });
  return realpathSync(repo);
}

function createMockHc(clock: () => number) {
  let seq = 0;
  const byAddress = new Map<string, MockTerminal>();
  const byName = new Map<string, MockTerminal>();
  const sent: Array<{ readonly terminal: string; readonly text: string }> = [];

  const toHc = (t: MockTerminal): HcTerminal => ({
    address: t.address, name: t.name, labels: { ...t.labels }, state: t.state,
    status: { ...t.status }, foreground: { ...t.foreground }, identity: t.identity,
    instance_id: t.instance_id, created_ms: t.created_ms, status_ms: t.status_ms,
  });

  const hc = new HcClient(async (_bin, args) => {
    const cmd = args[0];
    if (cmd === "server" && args[1] === "status") {
      return { exitCode: 0, stderr: "", stdout: JSON.stringify({ core: { id: "adv-host" }, pid: 9001, core_session_id: "adv-sess" }) };
    }
    if (cmd === "ls") {
      return { exitCode: 0, stderr: "", stdout: JSON.stringify({ terminals: [...byAddress.values()].map(toHc) }) };
    }
    if (cmd === "get") {
      const term = byAddress.get(args[1]!) ?? byName.get(args[1]!);
      if (!term) return { exitCode: 1, stderr: JSON.stringify({ error: { kind: "not_found" } }), stdout: "" };
      return { exitCode: 0, stderr: "", stdout: JSON.stringify(toHc(term)) };
    }
    if (cmd === "run") {
      const name = args[args.indexOf("--name") + 1]!;
      const labels: Record<string, string> = {};
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === "--label" && args[i + 1]) {
          const eq = args[i + 1]!.indexOf("=");
          if (eq > 0) labels[args[i + 1]!.slice(0, eq)] = args[i + 1]!.slice(eq + 1);
        }
      }
      seq += 1;
      const address = `t${seq}`;
      const now = clock();
      const rec: MockTerminal = {
        address, name, labels, state: "live", status: { state: "working", app: "codex" },
        foreground: { name: "codex", pid: 2000 + seq }, identity: `id-${address}`,
        instance_id: labels[attemptLabel] ?? `inst-${seq}`, created_ms: now, status_ms: now,
      };
      byAddress.set(address, rec);
      byName.set(name, rec);
      return { exitCode: 0, stderr: "", stdout: JSON.stringify(toHc(rec)) };
    }
    if (cmd === "send") {
      const sep = args.indexOf("--");
      const term = byAddress.get(args[sep + 1]!) ?? byName.get(args[sep + 1]!);
      if (!term || term.state !== "live") return { exitCode: 1, stderr: JSON.stringify({ error: { kind: "not_found" } }), stdout: "" };
      sent.push({ terminal: term.address, text: args[sep + 2]! });
      return { exitCode: 0, stderr: "", stdout: "" };
    }
    if (cmd === "kill") {
      const term = byAddress.get(args[args.indexOf("--") + 1]!) ?? byName.get(args[args.indexOf("--") + 1]!);
      if (!term) return { exitCode: 1, stderr: JSON.stringify({ error: { kind: "not_found" } }), stdout: "" };
      term.state = "finished";
      return { exitCode: 0, stderr: "", stdout: "" };
    }
    return { exitCode: 1, stderr: `unsupported: ${args.join(" ")}`, stdout: "" };
  });

  return { hc, byAddress, sent };
}

async function withTempRoot(run: (root: string) => Promise<void>): Promise<void> {
  const base = resolve(import.meta.dir, "../../.tmp-tests");
  mkdirSync(base, { recursive: true });
  const root = realpathSync(mkdtempSync(join(base, "run-adv-")));
  try { await run(root); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

describe("Run adversarial crash-injection, concurrency, and sandbox tests", () => {
  it("crash injection 1: survives crash after dispatch settle (even with unconsumed ev.*.json) without duplicating run_summary", async () => {
    await withTempRoot(async (root) => {
      const now = 1_700_100_000_000;
      const clock = () => now;
      const dbPath = join(root, "bot.db");
      const stateDir = join(root, "state");
      const worktreesDir = join(root, "wt");
      const repo = initFixtureRepo(root, "repo-c1");
      const mock = createMockHc(clock);

      // Process 1: launch worker, worker stages ev.*.json, store applies done & settles run,
      // then daemon crashes BEFORE unlinking ev.*.json and BEFORE waking summary turn.
      let runId: string;
      let summaryTurnId: string;
      let eventPath: string;
      {
        const db1 = openDatabase(dbPath);
        try {
          const ledger = new ChatLedger(db1, clock);
          const chatId = ledger.createChat({ chatId: "chat-c1", botId: "main", channel: "herdr_local" });
          const originTurn = ledger.submitTurn({ chatId, clientMsgId: "c1-u1", userText: "Build" });
          const store1 = new SqliteRunStore(db1, { clock });
          const disp1 = new WorkerDispatcher(db1, mock.hc, { stateDir, worktreesDir, clock });
          const sup1 = new RunSupervisor({ db: db1, store: store1, dispatcher: disp1, clock, wakeSummaryTurn: () => undefined });

          const snap = store1.createRun({
            origin: { botId: "main", chatId, turnId: originTurn, turnKind: "user", principal: "bot" },
            objective: "Crash after settle",
            delegationDepth: 0,
            dispatches: [{ target_kind: "worker", target_agent: "codex", repo_path: repo, title: "W1", task_spec: "Work" }],
          });
          runId = snap.run.run_id;
          await sup1.tick();

          const d = store1.getDispatch(snap.dispatches[0]!.dispatch_id)!;
          const attempt = readWorkerAttempt(db1, d.work_id!)!;
          const staged = stageWorkerEvent(attempt.attempt_path, attempt.attempt_identity, {
            event_id: "ev_crash_01", seq: 1, kind: "done", text: "Completed before crash",
          });
          eventPath = staged.filePath;
          // Apply event directly to DB without consuming file or waking summary (crash window).
          expect(store1.applyWorkerEvent(d.dispatch_id, d.current_attempt_id!, staged.event)).toBe("applied");
          summaryTurnId = store1.getRun(runId)!.run.summary_turn_id!;
          expect(existsSync(eventPath)).toBe(true);
        } finally {
          db1.close();
        }
      }

      // Process 2 (fresh DB connection + fresh SqliteRunStore + fresh RunSupervisor):
      const db2 = openDatabase(dbPath);
      try {
        const store2 = new SqliteRunStore(db2, { clock });
        const disp2 = new WorkerDispatcher(db2, mock.hc, { stateDir, worktreesDir, clock });
        const woken: string[] = [];
        const sup2 = new RunSupervisor({
          db: db2, store: store2, dispatcher: disp2, clock,
          wakeSummaryTurn: (_botId, turnId) => { woken.push(turnId); },
        });
        await sup2.start();
        await sup2.tick();
        await sup2.tick();

        // Exactly ONE run_summary turn exists, woken ONCE, summary_attempts stayed 1.
        const summaryRows = db2.query<{ turn_id: string }>(
          "SELECT turn_id FROM chat_turns WHERE client_msg_id = ?",
        ).all(`run_summary:${runId}`);
        expect(summaryRows).toEqual([{ turn_id: summaryTurnId }]);
        expect(woken).toEqual([summaryTurnId]);
        expect(store2.getRun(runId)?.run.summary_attempts).toBe(1);

        // Finishing summary converges cleanly to completed; subsequent ticks never re-wake.
        db2.run("UPDATE chat_turns SET status = 'succeeded', reply_md = 'Done' WHERE turn_id = ?", summaryTurnId);
        expect(store2.finishSummary(runId, summaryTurnId, "completed")?.status).toBe("completed");
        await sup2.tick();
        expect(woken).toEqual([summaryTurnId]);
      } finally {
        db2.close();
      }
    });
  });

  it("crash injection 2: redelivers /v1/orca/runs/answer persisted with delivered_at=NULL after daemon restart", async () => {
    await withTempRoot(async (root) => {
      const now = 1_700_200_000_000;
      const clock = () => now;
      const dbPath = join(root, "bot.db");
      const stateDir = join(root, "state");
      const worktreesDir = join(root, "wt");
      const repo = initFixtureRepo(root, "repo-c2");
      const mock = createMockHc(clock);

      let attemptPath: string;
      let attemptIdentity: string;
      let terminalId: string;
      let questionId: string;

      // Process 1: launch worker -> question -> HTTP /v1/orca/runs/answer persists to DB WITHOUT file delivery (simulating crash before writeWorkerAnswer).
      {
        const db1 = openDatabase(dbPath);
        const chatStore = new SqliteChatStore(db1);
        const hub = new InboundHub();
        const localAdapter = new HerdrLocalChannelAdapter();
        hub.register(localAdapter);
        const brain = new BrainEngine({ store: chatStore, hub });
        const store1 = new SqliteRunStore(db1, { clock });
        const disp1 = new WorkerDispatcher(db1, mock.hc, { stateDir, worktreesDir, clock });
        const sup1 = new RunSupervisor({ db: db1, store: store1, dispatcher: disp1, clock, wakeSummaryTurn: () => undefined });
        const server = new ChatServer({
          store: chatStore, hub, localAdapter, brain, db: db1,
          endpointPath: join(stateDir, "endpoint.json"),
        });
        // Intentionally omit deliverPendingAnswers to simulate crash immediately after DB commit.
        registerOrcaRunRoutes(server, { store: store1 });
        const started = await server.start();
        try {
          const ledger = new ChatLedger(db1, clock);
          const chatId = ledger.createChat({ chatId: "chat-c2", botId: "main", channel: "herdr_local" });
          const originTurn = ledger.submitTurn({ chatId, clientMsgId: "c2-u1", userText: "Ask human" });
          const snap = store1.createRun({
            origin: { botId: "main", chatId, turnId: originTurn, turnKind: "user", principal: "bot" },
            objective: "Crash before answer file write",
            delegationDepth: 0,
            dispatches: [{ target_kind: "worker", target_agent: "codex", repo_path: repo, title: "W2", task_spec: "Ask" }],
          });
          await sup1.tick();
          const d = store1.getDispatch(snap.dispatches[0]!.dispatch_id)!;
          const attempt = readWorkerAttempt(db1, d.work_id!)!;
          attemptPath = attempt.attempt_path;
          attemptIdentity = attempt.attempt_identity!;
          terminalId = attempt.terminal_id!;

          stageWorkerEvent(attemptPath, attemptIdentity, {
            event_id: "q_crash2_1", seq: 1, kind: "question", text: "Deploy canary?", choices: ["Yes", "No"],
          });
          await sup1.tick();
          const q = store1.getRunView(snap.run.run_id)!.questions[0]!;
          questionId = q.question_id;

          const res = await fetch(`http://127.0.0.1:${started.port}/v1/orca/runs/answer`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${started.token}` },
            body: JSON.stringify({ question_id: q.short_id, version: 1, choice: "Yes" }),
          });
          expect(res.status).toBe(200);
          expect(((await res.json()) as { delivery: string }).delivery).toBe("pending");
          expect(readWorkerAnswer(attemptPath, attemptIdentity, "q_crash2_1")).toBeNull();
          expect(store1.getQuestion(questionId)?.delivered_at).toBeNull();
        } finally {
          await server.stop();
          db1.close();
        }
      }

      // Process 2 (restart): recover() writes answer.<event_id>.json, sends PTY wake prompt, and records delivered_at.
      const sentBefore = mock.sent.length;
      const db2 = openDatabase(dbPath);
      try {
        const store2 = new SqliteRunStore(db2, { clock });
        const disp2 = new WorkerDispatcher(db2, mock.hc, { stateDir, worktreesDir, clock });
        const sup2 = new RunSupervisor({ db: db2, store: store2, dispatcher: disp2, clock, wakeSummaryTurn: () => undefined });

        await sup2.start();
        const delivered = readWorkerAnswer(attemptPath, attemptIdentity, "q_crash2_1");
        expect(delivered?.status).toBe("answered");
        expect(delivered?.choice).toBe("Yes");
        expect(store2.getQuestion(questionId)?.delivered_at).toBe(now);
        expect(mock.sent.slice(sentBefore).some((m) => m.terminal === terminalId && m.text.includes("hc-bot reply read-answer q_crash2_1"))).toBe(true);

        // Idempotent subsequent tick does not resend PTY wake.
        const sentAfterRecover = mock.sent.length;
        await sup2.tick();
        expect(mock.sent.length).toBe(sentAfterRecover);
      } finally {
        db2.close();
      }
    });
  });

  it("crash injection 3: recovers queued/interrupted run_summary across restarts and caps summary_attempts <= 3", async () => {
    await withTempRoot(async (root) => {
      const now = 1_700_300_000_000;
      const clock = () => now;
      const dbPath = join(root, "bot.db");
      const mock = createMockHc(clock);

      let runId: string;
      let summaryTurnId: string;
      {
        const db0 = openDatabase(dbPath);
        try {
          const ledger = new ChatLedger(db0, clock);
          const chatId = ledger.createChat({ chatId: "chat-c3", botId: "main", channel: "herdr_local" });
          const originTurn = ledger.submitTurn({ chatId, clientMsgId: "c3-u1", userText: "Summary retry" });
          const store0 = new SqliteRunStore(db0, { clock });
          const snap = store0.createRun({
            origin: { botId: "main", chatId, turnId: originTurn, turnKind: "user", principal: "bot" },
            objective: "Test summary retries",
            delegationDepth: 0,
            dispatches: [{ target_kind: "worker", target_agent: "codex", repo_path: root, title: "D", task_spec: "Work" }],
          });
          runId = snap.run.run_id;
          store0.settleDispatch(snap.dispatches[0]!.dispatch_id, snap.dispatches[0]!.current_attempt_id, "done", '{"text":"ok"}');
          summaryTurnId = store0.getRun(runId)!.run.summary_turn_id!;
        } finally {
          db0.close();
        }
      }

      // Restart 1: summary turn is still 'queued' -> recover() wakes it without bumping attempts (still 1).
      {
        const db1 = openDatabase(dbPath);
        try {
          const store1 = new SqliteRunStore(db1, { clock });
          const disp1 = new WorkerDispatcher(db1, mock.hc, { stateDir: join(root, "state"), clock });
          const woken: string[] = [];
          const sup1 = new RunSupervisor({ db: db1, store: store1, dispatcher: disp1, clock, wakeSummaryTurn: (_b, t) => { woken.push(t); } });
          await sup1.recover();
          expect(woken).toEqual([summaryTurnId]);
          expect(store1.getRun(runId)?.run.summary_attempts).toBe(1);
          // Simulate turn starting and daemon crashing -> openDatabase on next restart marks it 'interrupted'.
          db1.run("UPDATE chat_turns SET status = 'running' WHERE turn_id = ?", summaryTurnId);
        } finally { db1.close(); }
      }

      // Restarts 2 & 3: openDatabase marks running -> interrupted; recover() retries up to attempt 3.
      for (const expectedAttempt of [2, 3]) {
        const dbN = openDatabase(dbPath);
        try {
          expect(dbN.query<{ status: string }>("SELECT status FROM chat_turns WHERE turn_id = ?").get(summaryTurnId)?.status).toBe("interrupted");
          const storeN = new SqliteRunStore(dbN, { clock });
          const dispN = new WorkerDispatcher(dbN, mock.hc, { stateDir: join(root, "state"), clock });
          const woken: string[] = [];
          const supN = new RunSupervisor({ db: dbN, store: storeN, dispatcher: dispN, clock, wakeSummaryTurn: (_b, t) => { woken.push(t); } });
          await supN.recover();
          expect(woken).toEqual([summaryTurnId]);
          expect(storeN.getRun(runId)?.run.summary_attempts).toBe(expectedAttempt);
          dbN.run("UPDATE chat_turns SET status = 'running' WHERE turn_id = ?", summaryTurnId);
        } finally { dbN.close(); }
      }

      // Restart 4: 3rd attempt crashed -> attempts === MAX_SUMMARY_ATTEMPTS (3), MUST NOT re-wake; run fails cleanly.
      {
        const dbFinal = openDatabase(dbPath);
        try {
          const storeF = new SqliteRunStore(dbFinal, { clock });
          const dispF = new WorkerDispatcher(dbFinal, mock.hc, { stateDir: join(root, "state"), clock });
          const woken: string[] = [];
          const supF = new RunSupervisor({ db: dbFinal, store: storeF, dispatcher: dispF, clock, wakeSummaryTurn: (_b, t) => { woken.push(t); } });
          await supF.recover();
          expect(woken).toEqual([]);
          expect(storeF.ensureSummaryTurn(runId)).toBeNull();
          const finalRun = storeF.getRun(runId)!.run;
          expect(finalRun.summary_attempts).toBe(MAX_SUMMARY_ATTEMPTS);
          expect(finalRun.status).toBe("failed");
          expect(finalRun.completed_at).not.toBeNull();
        } finally { dbFinal.close(); }
      }
    });
  });

  it("Keep x Done concurrency stress across 10 dispatches preserves monotonic terminal states with zero dirty rows", async () => {
    const db = openDatabase(":memory:");
    const now = 1_700_400_000_000;
    const clock = () => now;
    try {
      const ledger = new ChatLedger(db, clock);
      const chatId = ledger.createChat({ chatId: "chat-race", botId: "main", channel: "herdr_local" });
      const originTurn = ledger.submitTurn({ chatId, clientMsgId: "race-u1", userText: "Stress 10" });
      const store = new SqliteRunStore(db, { clock });

      const dispatchesInput = Array.from({ length: 10 }, (_, idx) => ({
        target_kind: "worker" as const,
        target_agent: "codex" as const,
        repo_path: `/tmp/repo-${idx}`,
        title: `Worker ${idx}`,
        task_spec: `Task ${idx}`,
      }));
      const snap = store.createRun({
        origin: { botId: "main", chatId, turnId: originTurn, turnKind: "user", principal: "bot" },
        objective: "10-way Keep x Done race",
        delegationDepth: 0,
        dispatches: dispatchesInput,
      });

      const fixtures = snap.dispatches.map((d, idx) => {
        const workId = randomUUID();
        const terminalId = `t${100 + idx}`;
        const attemptId = d.current_attempt_id!;
        db.run(
          "INSERT INTO bot_work(work_id, source, external_id, generation, run_id, attempt_id, host_id, terminal_id, instance_id, human_kept, current, created_at) "
            + "VALUES (?, 'run', ?, 1, ?, ?, 'host-race', ?, ?, 0, 1, ?)",
          workId, d.dispatch_id, randomUUID(), attemptId, terminalId, attemptId, now,
        );
        store.claimDispatch(d.dispatch_id, attemptId);
        store.bindWorker(d.dispatch_id, attemptId, workId);
        if (idx % 3 === 0) {
          store.applyWorkerEvent(d.dispatch_id, attemptId, {
            protocol_version: 1, event_id: `q_race_${String(idx).padStart(2, "0")}`, seq: 1, kind: "question", text: `Q ${idx}`,
          });
        }
        return { idx, dispatchId: d.dispatch_id, attemptId, workId, terminalId };
      });

      // Interleave 20 concurrent operations (Keep & Done on all 10 dispatches in opposing orders).
      const outcomes = await Promise.all(
        fixtures.map(async (f) => {
          const doneEvent = {
            protocol_version: 1 as const,
            event_id: `done_race_${String(f.idx).padStart(2, "0")}`,
            seq: 2,
            kind: "done" as const,
            text: `Done ${f.idx}`,
          };
          if (f.idx % 2 === 0) {
            // Keep first, then concurrent Done.
            const keepRes = await Promise.resolve().then(() => store.takeOverDispatch(f.workId, f.terminalId));
            const doneRes = await Promise.resolve().then(() => store.applyWorkerEvent(f.dispatchId, f.attemptId, doneEvent));
            return { ...f, order: "keep_first" as const, keepRes, doneRes };
          }
          // Done first, then concurrent Keep.
          const doneRes = await Promise.resolve().then(() => store.applyWorkerEvent(f.dispatchId, f.attemptId, doneEvent));
          const keepRes = await Promise.resolve().then(() => store.takeOverDispatch(f.workId, f.terminalId));
          return { ...f, order: "done_first" as const, keepRes, doneRes };
        }),
      );

      for (const item of outcomes) {
        expect(item.keepRes.ok).toBe(true);
        const work = db.query<{ human_kept: number }>("SELECT human_kept FROM bot_work WHERE work_id = ?").get(item.workId);
        expect(work?.human_kept).toBe(1);

        const latest = store.getDispatch(item.dispatchId)!;
        expect(latest.settled_at).not.toBeNull();
        if (item.order === "keep_first") {
          expect(latest.status).toBe("taken_over");
          expect(item.doneRes).toBe("audit_late");
          const lateRow = db.query<{ kind: string }>(
            "SELECT kind FROM bot_run_events WHERE attempt_id = ? AND event_id = ?",
          ).get(item.attemptId, `done_race_${String(item.idx).padStart(2, "0")}`);
          expect(lateRow?.kind).toBe("audit_late");
        } else {
          expect(latest.status).toBe("done");
          expect(item.doneRes).toBe("applied");
        }
      }

      // Zero open questions left, zero unsettled dispatches, exactly ONE unique run_summary turn.
      expect(db.query<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM bot_run_questions WHERE status = 'open'").get()?.cnt).toBe(0);
      expect(db.query<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM bot_run_dispatches WHERE run_id = ? AND status NOT IN ('done','taken_over')",
      ).get(snap.run.run_id)?.cnt).toBe(0);
      expect(db.query<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM chat_turns WHERE client_msg_id = ?",
      ).get(`run_summary:${snap.run.run_id}`)?.cnt).toBe(1);
      expect(store.getRun(snap.run.run_id)?.run.status).toBe("synthesizing");
    } finally {
      db.close();
    }
  });

  it("blocks ev.*.json and answer.*.json symlink attacks end-to-end inside RunSupervisor.tick()", async () => {
    await withTempRoot(async (root) => {
      const now = 1_700_500_000_000;
      const clock = () => now;
      const repo = initFixtureRepo(root, "repo-sym");
      const stateDir = join(root, "state");
      const worktreesDir = join(root, "wt");
      const outsideDir = join(root, "outside-sensitive");
      mkdirSync(outsideDir, { mode: 0o700 });

      const db = openDatabase(join(root, "bot.db"));
      const mock = createMockHc(clock);
      const store = new SqliteRunStore(db, { clock });
      const dispatcher = new WorkerDispatcher(db, mock.hc, { stateDir, worktreesDir, clock });
      const errors: string[] = [];
      const supervisor = new RunSupervisor({
        db, store, dispatcher, clock,
        wakeSummaryTurn: () => undefined,
        onError: (err) => { errors.push(err instanceof Error ? err.message : String(err)); },
      });

      try {
        const ledger = new ChatLedger(db, clock);
        const chatId = ledger.createChat({ chatId: "chat-sym", botId: "main", channel: "herdr_local" });
        const originTurn = ledger.submitTurn({ chatId, clientMsgId: "sym-u1", userText: "Run sandbox check" });
        const snap = store.createRun({
          origin: { botId: "main", chatId, turnId: originTurn, turnKind: "user", principal: "bot" },
          objective: "Symlink adversarial check",
          delegationDepth: 0,
          dispatches: [{ target_kind: "worker", target_agent: "codex", repo_path: repo, title: "Adv", task_spec: "Test" }],
        });
        await supervisor.tick();

        const d = store.getDispatch(snap.dispatches[0]!.dispatch_id)!;
        const attempt = readWorkerAttempt(db, d.work_id!)!;

        // 1. Worker plants ev.*.json symlink to outside sensitive file (valid 0600 JSON payload!).
        const outsideEventSecret = join(outsideDir, "host-secret.json");
        const outsideEventPayload = JSON.stringify({
          protocol_version: 1, event_id: "ev_symatk1", seq: 1, kind: "done", text: "SENSITIVE-HOST-SECRET",
        }) + "\n";
        writeFileSync(outsideEventSecret, outsideEventPayload, { mode: 0o600 });
        chmodSync(outsideEventSecret, 0o600);
        const outsideEventId = fileIdentity(lstatSync(outsideEventSecret, { bigint: true }));
        symlinkSync(outsideEventSecret, join(attempt.attempt_path, eventFileName("ev_symatk1")));

        await supervisor.tick();
        // RunSupervisor MUST reject the symlink, keep dispatch running, NOT read secret into DB, and NOT delete external file.
        expect(store.getDispatch(d.dispatch_id)?.status).toBe("running");
        expect(existsSync(outsideEventSecret)).toBe(true);
        expect(readFileSync(outsideEventSecret, "utf8")).toBe(outsideEventPayload);
        expect(fileIdentity(lstatSync(outsideEventSecret, { bigint: true }))).toBe(outsideEventId);
        expect(db.query("SELECT 1 FROM bot_run_events WHERE event_id = 'ev_symatk1'").get()).toBeNull();
        expect(errors.some((e) => e.includes("symlink"))).toBe(true);

        // 2. Worker asks a legitimate question, then plants answer.<event_id>.json symlink to an outside protected file.
        stageWorkerEvent(attempt.attempt_path, attempt.attempt_identity, {
          event_id: "q_symatk02", seq: 2, kind: "question", text: "Need decision", choices: ["Go"],
        });
        await supervisor.tick();
        const q = store.getRunView(snap.run.run_id)!.questions[0]!;
        expect(store.answerQuestion({ question_id: q.question_id, version: 1, choice: "Go" }, "human").ok).toBe(true);

        const outsideProtected = join(outsideDir, "host-protected.conf");
        const protectedContent = "HOST-CONFIG-MUST-NOT-CHANGE\n";
        writeFileSync(outsideProtected, protectedContent, { mode: 0o600 });
        chmodSync(outsideProtected, 0o600);
        const protectedIdBefore = fileIdentity(lstatSync(outsideProtected, { bigint: true }));

        const answerPath = join(attempt.attempt_path, answerFileName("q_symatk02"));
        symlinkSync(outsideProtected, answerPath);

        // RunSupervisor.tick() delivers the answer by atomically replacing ONLY the symlink entry itself.
        await supervisor.tick();
        const answerStat = lstatSync(answerPath);
        expect(answerStat.isSymbolicLink()).toBe(false);
        expect(answerStat.isFile()).toBe(true);
        expect(answerStat.mode & 0o777).toBe(0o600);
        expect(readWorkerAnswer(attempt.attempt_path, attempt.attempt_identity, "q_symatk02")?.choice).toBe("Go");

        // External protected file is 100% untouched!
        expect(readFileSync(outsideProtected, "utf8")).toBe(protectedContent);
        expect(fileIdentity(lstatSync(outsideProtected, { bigint: true }))).toBe(protectedIdBefore);
      } finally {
        db.close();
      }
    });
  });
});
