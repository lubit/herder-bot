import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { HerdrLocalChannelAdapter, InboundHub } from "../../src/chat/channel.ts";
import { SqliteChatStore, type ModelProvider } from "../../src/chat/contracts.ts";
import { ChatServer } from "../../src/chat/server.ts";
import { runBotTui, type TuiOptions } from "../../src/chat/tui.ts";
import { loadConfig } from "../../src/core/config.ts";
import { openDatabase } from "../../src/core/db.ts";
import { HcClient } from "../../src/core/hc-client.ts";
import { BotRuntimeManager } from "../../src/daemon/bot-runtime-manager.ts";
import { assertAttemptDirectory, readWorkerAnswer } from "../../src/worker/attempt-protocol.ts";
import { WorkerDispatcher } from "../../src/worker/dispatcher.ts";
import { attemptLabel } from "../../src/worker/instance-guard.ts";
import { SqliteRunStore } from "../../src/worker/run-store.ts";
import { RunSupervisor } from "../../src/worker/run-supervisor.ts";

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(10);
  if (!predicate()) throw new Error("Timed out waiting for condition");
}

interface FakeTerminal {
  readonly address: string;
  readonly name: string;
  readonly attemptId: string;
  readonly instanceId: string;
  readonly identity: string;
  readonly createdMs: number;
  state: "live" | "finished";
}

function createFakeHc() {
  const sent: Array<{ readonly target: string; readonly text: string }> = [];
  const byRef = new Map<string, FakeTerminal>();

  const hc = new HcClient(async (_bin, args) => {
    const cmd = args[0];
    if (cmd === "server" && args[1] === "status") {
      return { exitCode: 0, stderr: "", stdout: JSON.stringify({ core: { id: "host-tui" }, pid: process.pid, core_session_id: "sess-tui" }) };
    }
    if (cmd === "ls") {
      return { exitCode: 0, stderr: "", stdout: JSON.stringify({ terminals: [] }) };
    }
    if (cmd === "get") {
      const target = args[1] ?? "";
      const found = byRef.get(target);
      if (!found) return { exitCode: 1, stderr: JSON.stringify({ error: { kind: "not_found" } }), stdout: "" };
      return {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          address: found.address,
          name: found.name,
          labels: { [attemptLabel]: found.attemptId },
          state: found.state,
          status: { state: "working", app: "codex" },
          foreground: { name: "codex", pid: 1001 },
          identity: found.identity,
          instance_id: found.instanceId,
          created_ms: found.createdMs,
          status_ms: found.createdMs,
        }),
      };
    }
    if (cmd === "send") {
      const sepIdx = args.indexOf("--");
      const target = sepIdx >= 0 ? (args[sepIdx + 1] ?? "") : (args[1] ?? "");
      const text = sepIdx >= 0 ? (args[sepIdx + 2] ?? "") : (args[2] ?? "");
      sent.push({ target, text });
      return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true }) };
    }
    if (cmd === "kill") {
      const target = args[1] ?? "";
      const found = byRef.get(target);
      if (found) found.state = "finished";
      return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true }) };
    }
    return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true }) };
  });

  let seq = 0;
  return {
    hc,
    sent,
    registerTerminal(address: string, attemptId: string) {
      seq += 1;
      const name = `bot-${String(seq).padStart(28, "0")}`;
      const instanceId = `inst-${seq}`;
      const identity = `ident-${seq}`;
      const createdMs = Date.now();
      const term: FakeTerminal = { address, name, attemptId, instanceId, identity, createdMs, state: "live" };
      byRef.set(address, term);
      byRef.set(name, term);
      return JSON.stringify({
        host_id: "host-tui",
        core_session_id: "sess-tui",
        terminal_id: address,
        instance_id: instanceId,
        native_session_id: null,
        created_ms: createdMs,
        expected_app: "codex",
        identity,
        terminal_name: name,
        attempt_id: attemptId,
      });
    },
  };
}

function seedAttemptDir(root: string, name: string): { readonly attemptDir: string; readonly attemptIdentity: string } {
  const attemptDir = join(root, "attempts", name);
  mkdirSync(attemptDir, { recursive: true, mode: 0o700 });
  chmodSync(attemptDir, 0o700);
  const attemptIdentity = assertAttemptDirectory(attemptDir, null);
  return { attemptDir, attemptIdentity };
}

function createTuiEnv() {
  const root = mkdtempSync(join(tmpdir(), "herdr-tui-runs-"));
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HERDR_BOT_CONFIG_DIR: join(root, "config"),
    HERDR_BOT_STATE_DIR: join(root, "state"),
    HERDR_BOT_MODEL: "deterministic",
  };
  const config = loadConfig(env, "main");
  return { root, env, config };
}

function runNonTty(env: NodeJS.ProcessEnv, cwd: string, lines: readonly string[], options: TuiOptions = {}) {
  let captured = "";
  const output = new Writable({ write(data, _, done) { captured += data.toString(); done(); } });
  const input = Readable.from([lines.join("\n") + "\n"]);
  return {
    done: runBotTui({ env, cwd, repoSlug: "repo", input, output, terminal: false, pollIntervalMs: 5, ...options }),
    text: () => stripVTControlCharacters(captured),
  };
}

describe("Stage 9A TUI Orchestration Runs Integration", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("renders run_summary across idle, mid-reply buffering, and startup replay states while filtering cross-bot notices", async () => {
    const { root, env, config } = createTuiEnv();
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const db = openDatabase(config.dbPath);
    cleanups.push(() => db.close());
    const store = new SqliteChatStore(db);
    const hub = new InboundHub();
    const localAdapter = new HerdrLocalChannelAdapter();
    hub.register(localAdapter);

    const userStartedReplying = Promise.withResolvers<void>();
    const releaseUserReply = Promise.withResolvers<void>();
    const provider: ModelProvider = {
      id: "deterministic",
      async *stream(req) {
        if (req.userText.includes("<untrusted_run_results>")) {
          yield { kind: "delta", text: "Idle summary: all parallel tasks succeeded." };
          return;
        }
        if (req.userText === "hold-reply") {
          yield { kind: "delta", text: "First half of reply. " };
          userStartedReplying.resolve();
          await releaseUserReply.promise;
          yield { kind: "delta", text: "Second half of reply." };
          return;
        }
        yield { kind: "delta", text: "echo:" + req.userText };
      },
    };

    const runStore = new SqliteRunStore(db, {
      onChatEvent: (chatId, event) => {
        void hub.deliver({ channel: localAdapter.id, chat_id: chatId, event }).catch(() => undefined);
      },
    });
    const runtimes = new BotRuntimeManager({
      db, store, hub, env, baseConfig: config, modelProvider: provider,
    });
    const server = new ChatServer({
      store, hub, localAdapter, runtimes, runStore, db,
      botDir: config.botDir, configDir: config.configDir, memoryDir: config.memoryDir,
      endpointPath: join(config.stateDir, "endpoint.json"),
    });
    cleanups.push(async () => {
      await server.stop();
      await runtimes.closeAll();
      await hub.stopAll();
    });
    await server.start();

    // Launch live interactive TTY TUI on "default" (main bot).
    let raw = "";
    const input = new PassThrough();
    const output = new Writable({ write(data, _, done) { raw += data.toString(); done(); } });
    const tuiDone = runBotTui({ env, cwd: root, repoSlug: "repo", input, output, terminal: true });
    await waitFor(() => raw.includes("you> "));
    await Bun.sleep(40);

    // 1) Cross-bot system_notice (bot_id='other') must be ignored completely by main TUI.
    store.ensureChat({ chat_id: "default", bot_id: "main" });
    const foreignNotice = store.appendEvent({
      chat_id: "default",
      kind: "system_notice",
      payload: { text: "Foreign bot switched engine", provider: "claude", model: "foreign-model", bot_id: "other" },
    });
    await hub.deliver({ channel: localAdapter.id, chat_id: "default", event: foreignNotice });
    await Bun.sleep(40);
    expect(stripVTControlCharacters(raw)).not.toContain("Foreign bot switched engine");

    // 2) State A (Idle): settle a run and adopt its queued run_summary turn -> printed immediately while idle.
    const idleOrigin = store.submitTurn({ chat_id: "default", client_msg_id: "cm-idle-origin", user_text: "start idle run" }).turn;
    const created = runStore.createRun({
      origin: { botId: "main", chatId: "default", turnId: idleOrigin.turn_id, turnKind: "user", principal: "bot" },
      objective: "Idle summary test",
      delegationDepth: 0,
      dispatches: [{ target_kind: "worker", target_agent: "codex", repo_path: root, title: "W1", task_spec: "check" }],
    });
    const d1 = created.dispatches[0]!;
    runStore.claimDispatch(d1.dispatch_id, d1.current_attempt_id!);
    db.run(
      "INSERT INTO bot_work (work_id, source, external_id, generation, run_id, attempt_id, host_id, terminal_id, current, created_at)"
      + " VALUES ('work-idle-1', 'run', ?, 1, 'r-idle', ?, 'host-tui', 't-idle-1', 1, ?)",
      d1.dispatch_id, d1.current_attempt_id!, Date.now(),
    );
    expect(runStore.bindWorker(d1.dispatch_id, d1.current_attempt_id!, "work-idle-1")).not.toBeNull();
    expect(runStore.applyWorkerEvent(d1.dispatch_id, d1.current_attempt_id!, {
      protocol_version: 1, event_id: "ev_idle_done_01", seq: 1, kind: "done", text: "W1 ok",
    })).toBe("applied");
    const idleSummaryTurnId = runStore.getRun(created.run.run_id)!.run.summary_turn_id!;
    await runtimes.adoptQueuedTurn("main", idleSummaryTurnId);

    await waitFor(() => stripVTControlCharacters(raw).includes("Idle summary: all parallel tasks succeeded."));
    const afterIdlePlain = stripVTControlCharacters(raw);
    expect(afterIdlePlain).toContain(`[run ${created.run.run_id.slice(0, 18)} 汇总]`);
    expect(afterIdlePlain).not.toContain(`[run:${created.run.run_id} summary]`);

    // 3) State B (Mid-reply buffering): trigger user reply, emit a run_summary while streaming, verify no interleaving.
    input.write("hold-reply\n");
    await userStartedReplying.promise;
    await waitFor(() => stripVTControlCharacters(raw).includes("First half of reply."));

    const midSummaryEvent = store.appendEvent({
      chat_id: "default",
      turn_id: "turn-mid-summary",
      kind: "turn_done",
      payload: {
        status: "succeeded",
        turn_kind: "run_summary",
        run_id: "run-mid-reply",
        reply_md: "Buffered mid-reply summary output.",
      },
    });
    await hub.deliver({ channel: localAdapter.id, chat_id: "default", event: midSummaryEvent });
    await Bun.sleep(40);
    // Must NOT have printed yet while reply is still open.
    expect(stripVTControlCharacters(raw)).not.toContain("Buffered mid-reply summary output.");

    releaseUserReply.resolve();
    await waitFor(() => stripVTControlCharacters(raw).includes("Buffered mid-reply summary output."));
    const midPlain = stripVTControlCharacters(raw);
    const secondHalfIdx = midPlain.indexOf("Second half of reply.");
    const bufferedSummaryIdx = midPlain.indexOf("[run run-mid-reply 汇总]");
    expect(secondHalfIdx).toBeGreaterThan(-1);
    expect(bufferedSummaryIdx).toBeGreaterThan(secondHalfIdx);

    input.write("/exit\n");
    const res1 = await tuiDone;
    expect(res1.usedDaemon).toBe(true);
    expect(res1.turnsExecuted).toBe(1);

    // 4) State C (Startup replay): launch a second TTY TUI on "default" and check history replay formatting.
    let rawReplay = "";
    const replayInput = new PassThrough();
    const replayOutput = new Writable({ write(data, _, done) { rawReplay += data.toString(); done(); } });
    const replayDone = runBotTui({ env, cwd: root, repoSlug: "repo", input: replayInput, output: replayOutput, terminal: true });
    await waitFor(() => rawReplay.includes("you> "));
    replayInput.write("/exit\n");
    await replayDone;

    const replayPlain = stripVTControlCharacters(rawReplay);
    expect(replayPlain).toContain(`[run ${created.run.run_id.slice(0, 18)} 汇总]`);
    expect(replayPlain).toContain("Idle summary: all parallel tasks succeeded.");
    expect(replayPlain).not.toContain("you> [run:");
    expect(replayPlain).toContain("you> hold-reply");
    expect(replayPlain).toContain("assistant> First half of reply. Second half of reply.");
  });

  it("handles /runs, /run, /answer (422 invalid, 409 conflict, choice# and free text) and /keep rejection after done", async () => {
    const { root, env, config } = createTuiEnv();
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const db = openDatabase(config.dbPath);
    cleanups.push(() => db.close());
    const store = new SqliteChatStore(db);
    const hub = new InboundHub();
    const localAdapter = new HerdrLocalChannelAdapter();
    hub.register(localAdapter);

    const fakeHc = createFakeHc();
    const dispatcher = new WorkerDispatcher(db, fakeHc.hc, { stateDir: config.stateDir });
    const runStore = new SqliteRunStore(db);
    const runtimes = new BotRuntimeManager({ db, store, hub, env, baseConfig: config });
    const supervisor = new RunSupervisor({
      db, store: runStore, dispatcher,
      wakeSummaryTurn: (botId, turnId) => { void runtimes.adoptQueuedTurn(botId, turnId); },
    });
    const server = new ChatServer({
      store, hub, localAdapter, runtimes, runStore, db,
      botDir: config.botDir, configDir: config.configDir, memoryDir: config.memoryDir,
      deliverPendingAnswers: () => supervisor.deliverPendingAnswers(),
      stopWorker: (workId) => dispatcher.control(workId, { kind: "kill" }),
      endpointPath: join(config.stateDir, "endpoint.json"),
    });
    cleanups.push(async () => {
      await server.stop();
      await runtimes.closeAll();
      await hub.stopAll();
    });
    const started = await server.start();

    store.ensureChat({ chat_id: "default", bot_id: "main" });
    const qaOrigin = store.submitTurn({ chat_id: "default", client_msg_id: "cm-qa-origin", user_text: "start qa run" }).turn;
    const created = runStore.createRun({
      origin: { botId: "main", chatId: "default", turnId: qaOrigin.turn_id, turnKind: "user", principal: "bot" },
      objective: "Interactive Q&A and keep check",
      delegationDepth: 0,
      dispatches: [
        { target_kind: "worker", target_agent: "codex", repo_path: root, title: "Strict Choice Task", task_spec: "Pick DB" },
        { target_kind: "worker", target_agent: "codex", repo_path: root, title: "Free Text Task", task_spec: "Choose strategy" },
        { target_kind: "worker", target_agent: "codex", repo_path: root, title: "Already Done Task", task_spec: "Completed work" },
      ],
    });
    const [d1, d2, d3] = created.dispatches;
    const now = Date.now();
    const att1 = seedAttemptDir(root, "att-1");
    const att2 = seedAttemptDir(root, "att-2");
    const att3 = seedAttemptDir(root, "att-3");

    for (const [d, workId, termId, att] of [
      [d1!, "work-q1", "t1", att1],
      [d2!, "work-q2", "t2", att2],
      [d3!, "work-done", "t3", att3],
    ] as const) {
      const fingerprintJson = fakeHc.registerTerminal(termId, d.current_attempt_id!);
      runStore.claimDispatch(d.dispatch_id, d.current_attempt_id!);
      db.run(
        "INSERT INTO bot_work (work_id, source, external_id, generation, run_id, attempt_id, host_id, terminal_id, current, created_at)"
        + " VALUES (?, 'run', ?, 1, 'r', ?, 'host-tui', ?, 1, ?)",
        workId, d.dispatch_id, d.current_attempt_id!, termId, now,
      );
      db.run(
        "INSERT INTO bot_worker_attempts (work_id, chat_id, repo_path, worktree_path, attempt_path, attempt_identity, fingerprint_json, last_activity_at)"
        + " VALUES (?, 'default', ?, ?, ?, ?, ?, ?)",
        workId, root, root, att.attemptDir, att.attemptIdentity, fingerprintJson, now,
      );
      runStore.bindWorker(d.dispatch_id, d.current_attempt_id!, workId);
    }

    // Worker 1 asks strict choice question (allow_text: false); Worker 2 allows free text; Worker 3 finishes and closes.
    runStore.applyWorkerEvent(d1!.dispatch_id, d1!.current_attempt_id!, {
      protocol_version: 1, event_id: "ev_q_strict_01", seq: 1, kind: "question",
      text: "Which database engine?", choices: ["PostgreSQL", "SQLite"], allow_text: false,
    });
    runStore.applyWorkerEvent(d2!.dispatch_id, d2!.current_attempt_id!, {
      protocol_version: 1, event_id: "ev_q_freetxt_01", seq: 1, kind: "question",
      text: "Any rollout notes?", choices: ["fast", "safe"], allow_text: true,
    });
    runStore.applyWorkerEvent(d3!.dispatch_id, d3!.current_attempt_id!, {
      protocol_version: 1, event_id: "ev_done_03", seq: 1, kind: "done", text: "All done",
    });
    // Mark work-done as closed (terminal reaped after done).
    db.run("UPDATE bot_work SET closed_at = ?, current = 0 WHERE work_id = 'work-done'", now + 10);
    db.run("UPDATE bot_worker_attempts SET close_status = 'done' WHERE work_id = 'work-done'");

    // Run TUI commands against live daemon: /runs, /run, invalid 422 /answer, valid choice#, free text, and /keep after done.
    const session = runNonTty(env, root, [
      "/runs",
      `/run ${created.run.run_id}`,
      "/answer Q1 9",
      "/answer Q1 free-text-rejected",
      "/answer Q1 2",
      "/answer Q1 1",
      "/answer Q2 Canary 5% then ramp",
      "/keep work-done",
      "/exit",
    ]);
    const res = await session.done;
    const out = session.text();

    expect(res.usedDaemon).toBe(true);
    expect(out).toContain(created.run.run_id);
    expect(out).toContain("needs_you(Q1,Q2)");
    expect(out).toContain("Strict Choice Task");
    expect(out).toContain("Invalid choice number 9");
    expect(out).toContain("Error: HTTP 422");
    expect(out).toContain("Answered Q1 (delivered to worker).");
    expect(out).toContain("Question Q1 is already answered");
    expect(out).toContain("Answered Q2 (delivered to worker).");
    expect(out).toContain("Error: Active worker not found or already closed: work-done");

    // Verify delivered answer files on disk.
    const ans1 = readWorkerAnswer(att1.attemptDir, att1.attemptIdentity, "ev_q_strict_01");
    expect(ans1?.status).toBe("answered");
    expect(ans1?.choice).toBe("SQLite");
    const ans2 = readWorkerAnswer(att2.attemptDir, att2.attemptIdentity, "ev_q_freetxt_01");
    expect(ans2?.status).toBe("answered");
    expect(ans2?.text).toBe("Canary 5% then ramp");

    // Verify HTTP 409 version_conflict directly on stale version and HTTP 404/409 on strict /v1/worker/keep after done.
    const authHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${started.token}` };
    const stale409 = await fetch(`http://127.0.0.1:${started.port}/v1/orca/runs/answer`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ question_id: "Q1", version: 1, choice: "PostgreSQL" }),
    });
    expect(stale409.status).toBe(409);

    const keepClosed = await fetch(`http://127.0.0.1:${started.port}/v1/worker/keep`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ work_id: "work-done", terminal_id: "t3" }),
    });
    expect([404, 409]).toContain(keepClosed.status);
    const keepBody = await keepClosed.json() as { ok: boolean; updated: number };
    expect(keepBody.ok).toBe(false);
    expect(keepBody.updated).toBe(0);
  });

  it("saves /answer offline with delivered_at=NULL and delivers file + PTY wake once RunSupervisor restarts", async () => {
    const { root, env, config } = createTuiEnv();
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const db = openDatabase(config.dbPath);
    cleanups.push(() => db.close());
    const store = new SqliteChatStore(db);
    const runStore = new SqliteRunStore(db);
    store.ensureChat({ chat_id: "default", bot_id: "main" });
    const offOrigin = store.submitTurn({ chat_id: "default", client_msg_id: "cm-off-origin", user_text: "start off run" }).turn;
    const created = runStore.createRun({
      origin: { botId: "main", chatId: "default", turnId: offOrigin.turn_id, turnKind: "user", principal: "bot" },
      objective: "Offline answer recovery",
      delegationDepth: 0,
      dispatches: [{ target_kind: "worker", target_agent: "codex", repo_path: root, title: "Offline Worker", task_spec: "Wait for reply" }],
    });
    const dispatch = created.dispatches[0]!;
    const att = seedAttemptDir(root, "att-offline");
    const now = Date.now();
    const fakeHc = createFakeHc();
    const fingerprintJson = fakeHc.registerTerminal("t9", dispatch.current_attempt_id!);
    runStore.claimDispatch(dispatch.dispatch_id, dispatch.current_attempt_id!);
    db.run(
      "INSERT INTO bot_work (work_id, source, external_id, generation, run_id, attempt_id, host_id, terminal_id, current, created_at)"
      + " VALUES ('work-off-1', 'run', ?, 1, 'r', ?, 'host-tui', 't9', 1, ?)",
      dispatch.dispatch_id, dispatch.current_attempt_id!, now,
    );
    db.run(
      "INSERT INTO bot_worker_attempts (work_id, chat_id, repo_path, worktree_path, attempt_path, attempt_identity, fingerprint_json, last_activity_at)"
      + " VALUES ('work-off-1', 'default', ?, ?, ?, ?, ?, ?)",
      root, root, att.attemptDir, att.attemptIdentity, fingerprintJson, now,
    );
    runStore.bindWorker(dispatch.dispatch_id, dispatch.current_attempt_id!, "work-off-1");
    runStore.applyWorkerEvent(dispatch.dispatch_id, dispatch.current_attempt_id!, {
      protocol_version: 1, event_id: "ev_offline_q_01", seq: 1, kind: "question",
      text: "Proceed with WAL migration?", allow_text: true,
    });

    // Daemon is offline (no endpoint.json): TUI saves answer in SQLite with delivered_at=NULL and does NOT start RunSupervisor.
    const offline = runNonTty(env, root, ["/runs", "/answer Q1 use wal mode", "/exit"]);
    const res = await offline.done;
    const out = offline.text();
    expect(res.usedDaemon).toBe(false);
    expect(out).toContain("Saved answer for Q1 offline (delivered_at=NULL)");
    expect(existsSync(join(att.attemptDir, "answer.ev_offline_q_01.json"))).toBe(false);

    const beforeRestart = runStore.getQuestion("Q1")!;
    expect(beforeRestart.status).toBe("answered");
    expect(beforeRestart.answer_text).toBe("use wal mode");
    expect(beforeRestart.delivered_at).toBeNull();

    // Simulate daemon restart: fresh RunSupervisor recovers and delivers pending answers automatically.
    const dispatcher = new WorkerDispatcher(db, fakeHc.hc, { stateDir: config.stateDir });
    const restartedStore = new SqliteRunStore(db);
    const supervisor = new RunSupervisor({
      db, store: restartedStore, dispatcher,
      wakeSummaryTurn: () => undefined,
    });
    await supervisor.start();
    await supervisor.stop();

    const afterRestart = restartedStore.getQuestion("Q1")!;
    expect(afterRestart.delivered_at).not.toBeNull();
    const wire = readWorkerAnswer(att.attemptDir, att.attemptIdentity, "ev_offline_q_01");
    expect(wire?.status).toBe("answered");
    expect(wire?.text).toBe("use wal mode");
    expect(fakeHc.sent.some((msg) => msg.text.includes("use wal mode") && msg.text.includes("ev_offline_q_01"))).toBe(true);
  });
});
