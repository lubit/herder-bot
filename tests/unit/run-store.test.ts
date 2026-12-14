import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { openDatabase, ChatLedger } from "../../src/core/db.ts";
import { handleStrictWorkerKeep } from "../../src/chat/routes/orca-runs.ts";
import { SqliteRunStore, deriveSummaryRunStatus } from "../../src/worker/run-store.ts";

function setupStore(options?: { now?: () => number; secrets?: readonly string[] }) {
  const db = openDatabase(":memory:");
  const now = options?.now ?? (() => 1_700_000_000_000);
  const ledger = new ChatLedger(db, now, options?.secrets ?? []);
  const chatId = ledger.createChat({ chatId: "chat-origin", botId: "main", channel: "herdr_local" });
  const turnId = ledger.submitTurn({ chatId, clientMsgId: "msg-1", userText: "Coordinate work" });
  const events: Array<{ chatId: string; kind: string; payload: Readonly<Record<string, unknown>> }> = [];
  const store = new SqliteRunStore(db, {
    clock: now,
    secrets: options?.secrets ?? [],
    onChatEvent: (cid, ev) => { events.push({ chatId: cid, kind: ev.kind, payload: ev.payload }); },
  });
  return { db, ledger, store, chatId, turnId, events };
}

function insertFakeWork(db: ReturnType<typeof openDatabase>, input: {
  workId: string; attemptId: string; terminalId: string; externalId: string; closedAt?: number | null; current?: number;
}) {
  db.run(
    `INSERT INTO bot_work(work_id, source, external_id, generation, run_id, attempt_id, host_id, terminal_id, instance_id, human_kept, current, created_at, closed_at)
     VALUES (?, 'run', ?, 1, ?, ?, 'host-1', ?, ?, 0, ?, 1000, ?)`,
    input.workId, input.externalId, randomUUID(), input.attemptId, input.terminalId, input.attemptId,
    input.current ?? 1, input.closedAt ?? null,
  );
}

describe("SqliteRunStore", () => {
  it("creates a Run with N pre-allocated worker dispatches and rejects bot-to-bot in P0", () => {
    const { db, store, chatId, turnId } = setupStore();
    try {
      const snap = store.createRun({
        origin: { botId: "main", chatId, turnId, turnKind: "user", principal: "bot" },
        objective: "Ship feature with token=secret-value-123",
        delegationDepth: 0,
        dispatches: [
          { target_kind: "worker", target_agent: "codex", repo_path: "/tmp/repo-a", title: "Part A", task_spec: "Implement A" },
          { target_kind: "worker", target_agent: "claude", repo_path: "/tmp/repo-b", title: "Part B", task_spec: "Implement B" },
        ],
      });

      expect(snap.run.status).toBe("running");
      expect(snap.run.objective).toContain("[REDACTED]");
      expect(snap.run.objective).not.toContain("secret-value-123");
      expect(snap.dispatches).toHaveLength(2);
      expect(snap.dispatches[0]!.seq).toBe(1);
      expect(snap.dispatches[1]!.seq).toBe(2);
      expect(snap.dispatches[0]!.status).toBe("queued");
      expect(snap.dispatches[0]!.current_attempt_id).toMatch(/^[0-9a-f-]{36}$/u);
      expect(snap.dispatches[0]!.current_attempt_id).not.toBe(snap.dispatches[1]!.current_attempt_id);
      expect(snap.dispatches[0]!.deadline_at).toBeGreaterThan(snap.run.created_at);

      // P0 rejects target_kind='bot'.
      expect(() => store.createRun({
        origin: { botId: "main", chatId, turnId, turnKind: "user", principal: "bot" },
        objective: "Delegate to review bot",
        delegationDepth: 0,
        dispatches: [{ target_kind: "bot", target_bot_id: "review", title: "Review", task_spec: "Check code" }],
      })).toThrow(/P0|worker/i);

      // Rejects wrong bot ownership for origin chat.
      expect(() => store.createRun({
        origin: { botId: "ops", chatId, turnId, turnKind: "user", principal: "bot" },
        objective: "Spoofed bot",
        delegationDepth: 0,
        dispatches: [{ target_kind: "worker", target_agent: "codex", repo_path: "/tmp/repo-a", title: "X", task_spec: "Do X" }],
      })).toThrow(/belongs to bot/i);
    } finally {
      db.close();
    }
  });

  it("enforces single open question per dispatch, optimistic lock 409, and choice/allow_text 422 validation", () => {
    const { db, store, chatId, turnId, events } = setupStore();
    try {
      const snap = store.createRun({
        origin: { botId: "main", chatId, turnId, turnKind: "user", principal: "bot" },
        objective: "Interactive migration",
        delegationDepth: 0,
        dispatches: [{ target_kind: "worker", target_agent: "codex", repo_path: "/tmp/repo-a", title: "Migrate", task_spec: "Run migration" }],
      });
      const d = snap.dispatches[0]!;
      const attemptId = d.current_attempt_id!;
      const workId = randomUUID();
      insertFakeWork(db, { workId, attemptId, terminalId: "t1", externalId: d.dispatch_id });
      expect(store.claimDispatch(d.dispatch_id, attemptId)?.status).toBe("starting");
      expect(store.bindWorker(d.dispatch_id, attemptId, workId)?.status).toBe("running");

      // First question succeeds and emits worker_card(needs_you).
      expect(store.applyWorkerEvent(d.dispatch_id, attemptId, {
        protocol_version: 1, event_id: "q_evt_0001", seq: 1, kind: "question",
        text: "Drop legacy table?", choices: ["Yes", "No"], allow_text: false,
      })).toBe("applied");

      // Duplicate same event_id returns duplicate.
      expect(store.applyWorkerEvent(d.dispatch_id, attemptId, {
        protocol_version: 1, event_id: "q_evt_0001", seq: 1, kind: "question",
        text: "Drop legacy table?", choices: ["Yes", "No"], allow_text: false,
      })).toBe("duplicate");

      // Second concurrent open question on same dispatch is rejected as duplicate (single open question invariant).
      expect(store.applyWorkerEvent(d.dispatch_id, attemptId, {
        protocol_version: 1, event_id: "q_evt_0002", seq: 2, kind: "question",
        text: "Another question while open",
      })).toBe("duplicate");

      const view = store.getRunView(snap.run.run_id)!;
      expect(view.dispatches[0]!.status).toBe("waiting_for_input");
      expect(view.questions).toHaveLength(1);
      const q = view.questions[0]!;
      expect(q.short_id).toMatch(/^Q\d+$/u);
      expect(q.allow_text).toBe(0);
      expect(events.some((e) => e.kind === "worker_card" && e.payload.status === "needs_you" && e.payload.short_id === q.short_id)).toBe(true);

      // Optimistic lock mismatch -> conflict (409).
      expect(store.answerQuestion({ question_id: q.short_id, version: 99, choice: "Yes" }, "human"))
        .toEqual({ ok: false, reason: "conflict" });

      // Invalid choice -> invalid_answer (422).
      expect(store.answerQuestion({ question_id: q.short_id, version: 1, choice: "Maybe" }, "human"))
        .toEqual({ ok: false, reason: "invalid_answer" });

      // Free text when allow_text=0 -> invalid_answer (422).
      expect(store.answerQuestion({ question_id: q.short_id, version: 1, text: "Custom text" }, "human"))
        .toEqual({ ok: false, reason: "invalid_answer" });

      // Valid answer via short_id Q<rowid> succeeds, sets delivered_at=NULL, logs audit event, resumes dispatch.
      const answered = store.answerQuestion({ question_id: q.short_id, version: 1, choice: "Yes" }, "human");
      expect(answered.ok).toBe(true);
      if (answered.ok) {
        expect(answered.value.status).toBe("answered");
        expect(answered.value.version).toBe(2);
        expect(answered.value.delivered_at).toBeNull();
        expect(answered.value.answer_text).toBe("Yes");
      }
      expect(store.getDispatch(d.dispatch_id)?.status).toBe("running");
      expect(store.listUndeliveredAnswers()).toHaveLength(1);

      // Re-answering after already answered -> conflict.
      expect(store.answerQuestion({ question_id: q.question_id, version: 2, choice: "No" }, "human"))
        .toEqual({ ok: false, reason: "conflict" });

      // Delivery recording updates delivery_attempts and delivered_at.
      expect(store.recordAnswerDelivery(q.question_id, 2, null)).toBe(true);
      expect(store.listUndeliveredAnswers()[0]!.delivery_attempts).toBe(1);
      expect(store.recordAnswerDelivery(q.question_id, 2, 1_700_000_001_000)).toBe(true);
      expect(store.listUndeliveredAnswers()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("arbitrates Keep vs Done monotonically in both directions without broad OR matching", async () => {
    const { db, store, chatId, turnId } = setupStore();
    try {
      const snap = store.createRun({
        origin: { botId: "main", chatId, turnId, turnKind: "user", principal: "bot" },
        objective: "Keep race test",
        delegationDepth: 0,
        dispatches: [
          { target_kind: "worker", target_agent: "codex", repo_path: "/tmp/r1", title: "D1", task_spec: "Keep first" },
          { target_kind: "worker", target_agent: "codex", repo_path: "/tmp/r2", title: "D2", task_spec: "Done first" },
        ],
      });
      const [d1, d2] = snap.dispatches;
      const w1 = randomUUID();
      const w2 = randomUUID();
      insertFakeWork(db, { workId: w1, attemptId: d1!.current_attempt_id!, terminalId: "t10", externalId: d1!.dispatch_id });
      insertFakeWork(db, { workId: w2, attemptId: d2!.current_attempt_id!, terminalId: "t20", externalId: d2!.dispatch_id });
      store.claimDispatch(d1!.dispatch_id, d1!.current_attempt_id!);
      store.bindWorker(d1!.dispatch_id, d1!.current_attempt_id!, w1);
      store.claimDispatch(d2!.dispatch_id, d2!.current_attempt_id!);
      store.bindWorker(d2!.dispatch_id, d2!.current_attempt_id!, w2);

      // Wrong (work_id, terminal_id) cross-pair MUST fail (proves no work_id OR terminal_id broad match).
      expect(store.takeOverDispatch(w1, "t20")).toEqual({ ok: false, reason: "not_found" });
      const badKeepResp = handleStrictWorkerKeep(store, { work_id: w1, terminal_id: "t20" });
      expect(badKeepResp.status).toBe(404);
      const badKeepBody = (await badKeepResp.json()) as Record<string, unknown>;
      expect({ ok: badKeepBody.ok, error: badKeepBody.error, updated: badKeepBody.updated }).toEqual({
        ok: false, error: "keep_failed", updated: 0,
      });

      // Direction A: Keep arrives BEFORE Done -> dispatch becomes taken_over, late Done is audit_late.
      store.applyWorkerEvent(d1!.dispatch_id, d1!.current_attempt_id!, {
        protocol_version: 1, event_id: "q_keep_001", seq: 1, kind: "question", text: "Need input",
      });
      const kept1 = store.takeOverDispatch(w1, "t10");
      expect(kept1.ok).toBe(true);
      if (kept1.ok) expect(kept1.value.status).toBe("taken_over");
      expect(store.applyWorkerEvent(d1!.dispatch_id, d1!.current_attempt_id!, {
        protocol_version: 1, event_id: "ev_late_01", seq: 2, kind: "done", text: "Late done",
      })).toBe("audit_late");
      expect(store.getDispatch(d1!.dispatch_id)?.status).toBe("taken_over");
      expect(store.getRun(snap.run.run_id)?.questions[0]?.status).toBe("dismissed");

      // Direction B: Done arrives BEFORE Keep -> dispatch stays 'done' (monotonic), human_kept still set to 1.
      expect(store.applyWorkerEvent(d2!.dispatch_id, d2!.current_attempt_id!, {
        protocol_version: 1, event_id: "ev_done_02", seq: 1, kind: "done", text: "Finished clean",
      })).toBe("applied");
      const kept2 = store.takeOverDispatch(w2, "t20");
      expect(kept2.ok).toBe(true);
      if (kept2.ok) expect(kept2.value.status).toBe("done");
      expect(db.query<{ human_kept: number }>("SELECT human_kept FROM bot_work WHERE work_id = ?").get(w2)?.human_kept).toBe(1);

      // Closed work returns 409 conflict on strict keep.
      const closedWork = randomUUID();
      insertFakeWork(db, { workId: closedWork, attemptId: randomUUID(), terminalId: "t99", externalId: "closed-ext", closedAt: 2000, current: 0 });
      const closedResp = handleStrictWorkerKeep(store, { work_id: closedWork, terminal_id: "t99" });
      expect(closedResp.status).toBe(409);

      // Both dispatches settled (taken_over + done) -> partial summary status & unique summary turn created.
      const finalSnap = store.getRun(snap.run.run_id)!;
      expect(finalSnap.run.status).toBe("synthesizing");
      expect(finalSnap.run.summary_turn_id).toBeTruthy();
      expect(deriveSummaryRunStatus(finalSnap.dispatches)).toBe("partial");
    } finally {
      db.close();
    }
  });

  it("creates one idempotent run_summary turn when dual dispatches settle and retries up to 3 attempts", () => {
    const { db, store, chatId, turnId } = setupStore();
    try {
      const snap = store.createRun({
        origin: { botId: "main", chatId, turnId, turnKind: "user", principal: "bot" },
        objective: "Dual parallel build",
        delegationDepth: 0,
        dispatches: [
          { target_kind: "worker", target_agent: "codex", repo_path: "/tmp/a", title: "A", task_spec: "Build A" },
          { target_kind: "worker", target_agent: "codex", repo_path: "/tmp/b", title: "B", task_spec: "Build B" },
        ],
      });
      const [d1, d2] = snap.dispatches;
      expect(store.settleDispatch(d1!.dispatch_id, d1!.current_attempt_id, "done", '{"text":"A ok"}')?.status).toBe("done");
      // Not all settled yet -> no summary turn.
      expect(store.getRun(snap.run.run_id)?.run.summary_turn_id).toBeNull();
      expect(store.ensureSummaryTurn(snap.run.run_id)).toBeNull();

      // Second dispatch settles -> summary turn created in same tx.
      expect(store.settleDispatch(d2!.dispatch_id, d2!.current_attempt_id, "done", '{"text":"B ok"}')?.status).toBe("done");
      const after = store.getRun(snap.run.run_id)!;
      expect(after.run.status).toBe("synthesizing");
      expect(after.run.summary_attempts).toBe(1);
      expect(after.run.summary_turn_id).toBeTruthy();

      const summaryTurn = db.query<{ turn_id: string; chat_id: string; client_msg_id: string; user_text: string; turn_kind: string; status: string }>(
        "SELECT * FROM chat_turns WHERE turn_id = ?",
      ).get(after.run.summary_turn_id!)!;
      expect(summaryTurn.turn_kind).toBe("run_summary");
      expect(summaryTurn.client_msg_id).toBe(`run_summary:${snap.run.run_id}`);
      expect(summaryTurn.user_text).toBe(`[run:${snap.run.run_id} summary]`);
      expect(summaryTurn.chat_id).toBe(chatId);

      // Idempotent call while queued does not create a second row or increment attempts.
      const again = store.ensureSummaryTurn(snap.run.run_id);
      expect(again?.turn_id).toBe(summaryTurn.turn_id);
      expect(store.getRun(snap.run.run_id)?.run.summary_attempts).toBe(1);

      // Interrupt twice -> re-queues same row up to attempt 3; 3rd interrupt -> fails run.
      db.run("UPDATE chat_turns SET status = 'interrupted' WHERE turn_id = ?", summaryTurn.turn_id);
      expect(store.ensureSummaryTurn(snap.run.run_id)?.status).toBe("queued");
      expect(store.getRun(snap.run.run_id)?.run.summary_attempts).toBe(2);

      db.run("UPDATE chat_turns SET status = 'failed' WHERE turn_id = ?", summaryTurn.turn_id);
      expect(store.ensureSummaryTurn(snap.run.run_id)?.status).toBe("queued");
      expect(store.getRun(snap.run.run_id)?.run.summary_attempts).toBe(3);

      db.run("UPDATE chat_turns SET status = 'failed' WHERE turn_id = ?", summaryTurn.turn_id);
      expect(store.ensureSummaryTurn(snap.run.run_id)).toBeNull();
      expect(store.getRun(snap.run.run_id)?.run.status).toBe("failed");
    } finally {
      db.close();
    }
  });

  it("falls back to initiator bot's home chat when origin_chat is archived before settlement", () => {
    const { db, ledger, store } = setupStore();
    try {
      const opsChat = ledger.createChat({ chatId: "ops:thread-1", botId: "ops", channel: "herdr_local" });
      const opsTurn = ledger.submitTurn({ chatId: opsChat, clientMsgId: "ops-m1", userText: "Audit cluster" });
      const snap = store.createRun({
        origin: { botId: "ops", chatId: opsChat, turnId: opsTurn, turnKind: "user", principal: "bot" },
        objective: "Audit nodes",
        delegationDepth: 0,
        dispatches: [{ target_kind: "worker", target_agent: "codex", repo_path: "/tmp/ops", title: "Audit", task_spec: "Check" }],
      });

      // Archive origin_chat before worker finishes.
      db.run("UPDATE chats SET archived_at = 1700000000500 WHERE chat_id = ?", opsChat);
      const d = snap.dispatches[0]!;
      store.settleDispatch(d.dispatch_id, d.current_attempt_id, "done", '{"text":"All healthy"}');

      const after = store.getRun(snap.run.run_id)!;
      expect(after.run.status).toBe("synthesizing");
      const summaryTurn = db.query<{ chat_id: string; turn_kind: string }>(
        "SELECT chat_id, turn_kind FROM chat_turns WHERE turn_id = ?",
      ).get(after.run.summary_turn_id!)!;
      expect(summaryTurn.chat_id).toBe("ops:home");
      expect(summaryTurn.turn_kind).toBe("run_summary");

      const finished = store.finishSummary(snap.run.run_id, after.run.summary_turn_id!, "completed");
      expect(finished?.status).toBe("completed");
      expect(finished?.completed_at).not.toBeNull();
    } finally {
      db.close();
    }
  });
});
