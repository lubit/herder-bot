import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { BotIdSchema } from "../core/bot-registry.ts";
import { ensurePrivateDirectory } from "../core/config.ts";
import { ChatLedger, ensureWorkerStorage } from "../core/db.ts";
import { HcCommandError } from "../core/hc-client.ts";
import type { HcClient, HcResult } from "../core/hc-client.ts";
import { redactText } from "../core/redact.ts";
import { attemptLabel, bindTerminalInstance, inspectTerminalInstance, terminalFingerprint, workerAgent } from "./instance-guard.ts";
import type { GuardResult, TerminalFingerprint } from "./instance-guard.ts";
import { TerminalCloseMapping, type TerminalDispatchStatus } from "./run-contracts.ts";
import { ensureRunSummaryTurnInTx } from "./run-store.ts";

export const botLabel = "herdr.bot";
export const botRunLabel = "herdr.bot_run";

const id = z.string().min(1).max(512);
const time = z.number().int().safe().nonnegative();
const message = z.string().min(1).max(128_000).regex(/^[^\x00]*$/u);
const dispatchInput = z.object({
  chatId: id, source: id.default("bot"), externalId: id,
  repoPath: z.string().max(4096).refine(isAbsolute), agent: workerAgent, taskSpec: message,
  title: z.string().trim().min(1).max(256).optional(),
  attemptId: z.string().uuid().optional(),
  botId: BotIdSchema.optional(),
  runTag: id.optional(),
}).strict();
const keepInput = z.object({ terminalId: id, workId: id }).strict();
const controlInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("kill") }).strict(),
  z.object({ kind: z.literal("label"), labels: z.array(z.string().regex(/^[A-Za-z0-9_.-]+=[^\x00]*$/u))
    .nonempty().readonly().refine((labels) => labels.every((label) => !label.startsWith(attemptLabel + "="))) }).strict(),
]);
const idleInput = z.object({ now: time.optional(), idleTtlMs: time.positive() }).strict();

type Stale = Extract<GuardResult, { status: "stale_session" }>;
type Blocked = Stale | { readonly status: "unavailable" | "human_kept" | "closed" };
type ActionResult = Blocked | { readonly status: "ok" };
type WorkerRow = Readonly<{
  work_id: string; chat_id: string; terminal_id: string | null; current: number; human_kept: number; closed_at: number | null;
  run_id: string; repo_path: string; worktree_path: string; attempt_path: string; attempt_identity: string | null;
  fingerprint_json: string | null; stale_reason: Stale["reason"] | null; last_activity_at: number;
  reap_phase: "killed" | "removed" | null; reply_identity: string | null;
}>;

export { ensureWorkerStorage } from "../core/db.ts";

export function readWorkerAttempt(db: Database, workId: string): WorkerRow | null {
  return db.query<WorkerRow>(`
    SELECT w.*, a.chat_id, a.repo_path, a.worktree_path, a.attempt_path, a.attempt_identity,
      a.fingerprint_json, a.stale_reason, a.last_activity_at, a.reap_phase, a.reply_identity
    FROM bot_work w JOIN bot_worker_attempts a USING(work_id) WHERE w.work_id = ?
  `).get(workId);
}

export function markHumanKept(db: Database, input: z.input<typeof keepInput>): boolean {
  const { terminalId, workId } = keepInput.parse(input);
  return db.run(`UPDATE bot_work SET human_kept = 1
    WHERE work_id = ? AND terminal_id = ? AND current = 1 AND closed_at IS NULL`, workId, terminalId).changes === 1;
}

const wrapper = resolve(import.meta.dir, "../../bin/hc-bot-wrap.ts");

function workerCommand(agent: z.infer<typeof workerAgent>): string {
  if (agent !== "claude-carbon") return agent;
  const installed = join(homedir(), ".local", "share", "claude-carbon", "outputs", "claude-carbon");
  try {
    accessSync(installed, constants.X_OK);
    if (statSync(installed).isFile()) return installed;
  } catch {
    // The wrapper can still resolve a Carbon installation on PATH.
  }
  return agent;
}

function git(repo: string, ...args: string[]): string {
  const result = spawnSync("/usr/bin/git", ["-C", repo, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Worker git " + args[0] + " " + (args[1] ?? "") + " failed");
  return result.stdout.trimEnd();
}

export function fileIdentity(info: { readonly dev: bigint; readonly ino: bigint; readonly birthtimeNs: bigint }): string {
  return info.dev + ":" + info.ino + ":" + info.birthtimeNs;
}

function blocked(work: WorkerRow | null): Blocked | undefined {
  if (work?.stale_reason) return { status: "stale_session", reason: work.stale_reason };
  if (!work || work.current !== 1 || work.closed_at !== null) return { status: "closed" };
  if (work.human_kept === 1) return { status: "human_kept" };
}

interface DispatcherOptions {
  readonly stateDir: string;
  readonly worktreesDir?: string;
  readonly clock?: () => number;
  readonly startupTimeoutMs?: number;
  readonly secrets?: readonly string[];
}

export interface DispatchedWorker {
  readonly workId: string; readonly chatId: string; readonly runId: string; readonly generation: number;
  readonly attemptId: string; readonly attemptIdentity: string;
  readonly terminalId: string; readonly terminalName: string; readonly worktreePath: string; readonly attemptDir: string;
  readonly fingerprint: TerminalFingerprint;
}

type Authorized = { readonly status: "ok"; readonly fingerprint: TerminalFingerprint; readonly terminal: Extract<GuardResult, {status: "ok"}>["terminal"] };

export class WorkerDispatcher {
  private readonly clock: () => number;
  private readonly ledger: ChatLedger;
  private readonly secrets: readonly string[];
  private operations: ReadonlyMap<string, Promise<unknown>> = new Map();

  constructor(private readonly db: Database, private readonly hc: HcClient, private readonly options: DispatcherOptions) {
    this.clock = options.clock ?? Date.now;
    this.secrets = options.secrets ?? [];
    this.ledger = new ChatLedger(db, this.clock, this.secrets);
    ensureWorkerStorage(db);
  }

  async dispatch(input: z.input<typeof dispatchInput>): Promise<DispatchedWorker> {
    const task = dispatchInput.parse(input);
    const repo = realpathSync(git(task.repoPath, "rev-parse", "--show-toplevel"));
    const commonDir = realpathSync(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"));
    const core = await this.hc.coreSession();
    const workId = randomUUID();
    const attemptId = task.attemptId ?? randomUUID();
    const runId = randomUUID();
    const terminalName = "bot-" + attemptId.replaceAll("-", "").slice(0, 28);
    const branch = "bot/" + runId;
    const worktreesDir = resolve(this.options.worktreesDir ?? join(homedir(), ".herdr", "worktrees"), basename(repo));
    const attempts = join(resolve(this.options.stateDir), "attempts");
    const worktreePath = join(worktreesDir, "bot-" + runId);
    const attemptDir = join(attempts, attemptId);
    const generation = this.db.transaction(() => {
      if (this.db.query("SELECT 1 FROM bot_work WHERE source = ? AND external_id = ? AND current = 1 AND closed_at IS NULL")
        .get(task.source, task.externalId)) throw new Error("An active generation already exists for this work");
      const next = this.db.query<{ generation: number }>(
        "SELECT COALESCE(MAX(generation), 0) + 1 AS generation FROM bot_work WHERE source = ? AND external_id = ?",
      ).get(task.source, task.externalId)!.generation;
      const now = this.clock();
      this.db.run(`INSERT INTO bot_work(work_id, source, external_id, generation, run_id, attempt_id, host_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, workId, task.source, task.externalId, next, runId, attemptId, core.hostId, now);
      this.db.run(`INSERT INTO bot_worker_attempts(work_id, chat_id, repo_path, worktree_path, attempt_path, last_activity_at)
        VALUES (?, ?, ?, ?, ?, ?)`, workId, task.chatId, repo, worktreePath, attemptDir, now);
      const payload = {
        work_id: workId, branch, repo: redactText(basename(repo), this.secrets), agent: task.agent,
        summary: redactText(task.taskSpec, this.secrets).slice(0, 512),
      };
      this.db.run(`INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, created_at, updated_at)
        VALUES (?, ?, 'task', 'working', ?, ?, ?, ?)`,
      workId, task.chatId, redactText(task.title ?? "Worker", this.secrets), JSON.stringify(payload), now, now);
      return next;
    }).immediate();

    let preparedTree = false;
    let preparedAttempt = false;
    let launchRequested = false;
    try {
      ensurePrivateDirectory(resolve(this.options.stateDir));
      ensurePrivateDirectory(attempts);
      mkdirSync(attemptDir, { mode: 0o700 });
      preparedAttempt = true;
      mkdirSync(worktreesDir, { recursive: true, mode: 0o700 });
      git(repo, "worktree", "add", "-b", branch, "--", worktreePath, "HEAD");
      preparedTree = true;
      const identity = fileIdentity(lstatSync(attemptDir, { bigint: true }));
      const beforeLaunch = await this.hc.coreSession();
      if (core.hostId !== beforeLaunch.hostId || core.coreSessionId !== beforeLaunch.coreSessionId) {
        throw new Error("Core changed while preparing the Worker");
      }
      const terminalLabels = [
        "--label", attemptLabel + "=" + attemptId,
        ...(task.botId ? ["--label", botLabel + "=" + task.botId] : []),
        ...(task.runTag ? ["--label", botRunLabel + "=" + task.runTag] : []),
      ];
      launchRequested = true;
      const terminal = await this.hc.runTerminal(["--bg", "--no-parent", "--no-notify", "--name", terminalName,
        "--cwd", worktreePath, ...terminalLabels, "--", process.execPath,
        "--config=/dev/null", "--no-env-file", "--no-install", wrapper, "--worktree", worktreePath, "--attempt-dir", attemptDir,
        "--git-dir", commonDir, "--", workerCommand(task.agent)]);
      const fingerprint = bindTerminalInstance(core, terminal, { terminalName, attemptId, agent: task.agent });
      this.db.transaction(() => {
        this.db.run("UPDATE bot_work SET terminal_id = ?, instance_id = ? WHERE work_id = ?",
          fingerprint.terminal_id, fingerprint.instance_id, workId);
        this.db.run("UPDATE bot_worker_attempts SET attempt_identity = ?, fingerprint_json = ? WHERE work_id = ?",
          identity, JSON.stringify(fingerprint), workId);
        this.db.run(`UPDATE bot_items SET payload_json = json_set(payload_json, '$.terminal_id', ?),
          version = version + 1, updated_at = ? WHERE item_id = ?`, fingerprint.terminal_id, this.clock(), workId);
      }).immediate();

      const deadline = performance.now() + (this.options.startupTimeoutMs ?? 15_000);
      let readiness = await this.authorize(workId, "starting");
      while (readiness.status === "unavailable" && performance.now() < deadline) {
        await delay(100);
        readiness = await this.authorize(workId, "starting");
      }
      if (readiness.status !== "ok") throw new Error("Worker readiness: " + readiness.status);
      const sent = await this.send(workId, task.taskSpec);
      if (sent.status !== "ok") throw new Error("Worker initial delivery: " + sent.status);
      this.card(readWorkerAttempt(this.db, workId)!, "working");
      return { workId, chatId: task.chatId, runId, generation, attemptId, attemptIdentity: identity,
        terminalId: fingerprint.terminal_id, terminalName, worktreePath, attemptDir, fingerprint };
    } catch (error) {
      try {
        if (!launchRequested) {
          if (preparedTree) git(repo, "worktree", "remove", "--", worktreePath);
          if (preparedAttempt) rmdirSync(attemptDir);
        }
      } finally {
        // Once a launch was requested, Core may have started it even if its reply was lost.
        this.close(workId, "dispatch_failed");
      }
      throw error;
    }
  }

  send(workId: string, text: string): Promise<ActionResult> {
    const clean = redactText(message.parse(text), this.secrets);
    return this.serial(id.parse(workId), async () => {
      const result = await this.act(workId, (name) => this.hc.send(name, clean));
      if (result.status === "ok") this.db.run("UPDATE bot_worker_attempts SET last_activity_at = ? WHERE work_id = ?", this.clock(), workId);
      return result;
    });
  }

  control(workId: string, action: z.input<typeof controlInput>): Promise<ActionResult> {
    const command = controlInput.parse(action);
    return this.serial(id.parse(workId), async () => {
      const result = await this.act(workId, (name) => command.kind === "kill"
        ? this.hc.kill(name) : this.hc.label(name, command.labels));
      if (command.kind === "kill" && result.status === "ok") this.close(workId, "stopped");
      return result;
    });
  }

  replyCandidates(): readonly { work_id: string; chat_id: string; terminal_id: string; attempt_path: string }[] {
    return this.db.query<{ work_id: string; chat_id: string; terminal_id: string; attempt_path: string }>(
      'SELECT w.work_id, a.chat_id, w.terminal_id, a.attempt_path FROM bot_work w JOIN bot_worker_attempts a USING (work_id)'
      + ' WHERE w.current = 1 AND w.closed_at IS NULL AND w.terminal_id IS NOT NULL AND a.fingerprint_json IS NOT NULL'
      + ' ORDER BY w.created_at, w.work_id',
    ).all();
  }

  inspectWorker(workId: string): Promise<Blocked | Authorized> {
    return this.serial(id.parse(workId), () => this.authorize(workId));
  }

  async rebindStartingAttempt(
    attemptId: string,
    agent: z.infer<typeof workerAgent> = "codex",
  ): Promise<Readonly<{ readonly workId: string; readonly terminalId: string }> | null> {
    const validAttempt = z.string().uuid().parse(attemptId);
    const terminals = await this.hc.ls();
    const matched = terminals.find((term) => term.labels?.[attemptLabel] === validAttempt && term.state === "live");
    const row = this.db.query<WorkerRow & { readonly attempt_id: string }>(`
      SELECT w.*, a.chat_id, a.repo_path, a.worktree_path, a.attempt_path, a.attempt_identity,
             a.fingerprint_json, a.stale_reason, a.last_activity_at, a.reap_phase, a.reply_identity
        FROM bot_work w JOIN bot_worker_attempts a USING(work_id)
       WHERE w.attempt_id = ? AND w.current = 1 AND w.closed_at IS NULL
       LIMIT 1
    `).get(validAttempt);

    if (!matched) {
      if (row) this.close(row.work_id, "dispatch_failed");
      return null;
    }
    if (!row) return null;
    if (row.terminal_id && row.fingerprint_json) {
      return Object.freeze({ workId: row.work_id, terminalId: row.terminal_id });
    }
    const core = await this.hc.coreSession();
    const terminalName = "bot-" + validAttempt.replaceAll("-", "").slice(0, 28);
    const fingerprint = bindTerminalInstance(core, matched, { terminalName, attemptId: validAttempt, agent });
    const identity = row.attempt_identity ?? fileIdentity(lstatSync(row.attempt_path, { bigint: true }));
    this.db.transaction(() => {
      this.db.run("UPDATE bot_work SET terminal_id = ?, instance_id = ? WHERE work_id = ?",
        fingerprint.terminal_id, fingerprint.instance_id, row.work_id);
      this.db.run("UPDATE bot_worker_attempts SET attempt_identity = ?, fingerprint_json = ? WHERE work_id = ?",
        identity, JSON.stringify(fingerprint), row.work_id);
      this.db.run(`UPDATE bot_items SET payload_json = json_set(payload_json, '$.terminal_id', ?),
        version = version + 1, updated_at = ? WHERE item_id = ?`, fingerprint.terminal_id, this.clock(), row.work_id);
    }).immediate();
    return Object.freeze({ workId: row.work_id, terminalId: fingerprint.terminal_id });
  }

  private hasRunTables(): boolean {
    return Boolean(this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_run_dispatches'").get());
  }

  private isWaitingForInput(workId: string): boolean {
    if (!this.hasRunTables()) return false;
    return Boolean(this.db.query(
      "SELECT 1 FROM bot_run_dispatches WHERE work_id = ? AND status = 'waiting_for_input' LIMIT 1",
    ).get(workId));
  }

  async reapIdleWorkers(options: z.input<typeof idleInput>): Promise<readonly string[]> {
    const { now = this.clock(), idleTtlMs } = idleInput.parse(options);
    const runGuard = this.hasRunTables()
      ? " AND NOT EXISTS (SELECT 1 FROM bot_run_dispatches d WHERE d.work_id = w.work_id AND d.status = 'waiting_for_input')"
      : "";
    const candidates = this.db.query<{ work_id: string }>(`
      SELECT w.work_id FROM bot_work w JOIN bot_worker_attempts a USING(work_id)
      WHERE w.current = 1 AND w.closed_at IS NULL AND w.human_kept = 0 AND a.fingerprint_json IS NOT NULL
      AND (a.last_activity_at <= ? OR a.reap_phase IS NOT NULL)${runGuard} ORDER BY w.created_at, w.work_id
    `).all(now - idleTtlMs);
    let reaped: readonly string[] = [];
    for (const { work_id } of candidates) {
      if (await this.serial(work_id, () => this.reap(work_id, now - idleTtlMs))) reaped = [...reaped, work_id];
    }
    return reaped;
  }

  private async reap(workId: string, cutoff: number): Promise<boolean> {
    const work = readWorkerAttempt(this.db, workId);
    if (!work || blocked(work) || this.hasReply(work) || this.isWaitingForInput(workId)) return false;
    if (!work.reap_phase) {
      const result = await this.authorize(workId);
      if (result.status !== "ok") return false;
      const { terminal, fingerprint } = result;
      const state = typeof terminal.status === "string" ? terminal.status : terminal.status?.state;
      if ((state !== "idle" && state !== "done") || Math.max(work.last_activity_at, terminal.status_ms ?? terminal.created_ms ?? 0) > cutoff) return false;
      const killed = await this.issue(workId, "kill", () => this.hc.kill(fingerprint.terminal_name));
      if (killed.status !== "ok") return false;
      this.db.run("UPDATE bot_worker_attempts SET reap_phase = 'killed' WHERE work_id = ?", workId);
    }
    if (work.reap_phase !== "removed") {
      const finished = await this.authorize(workId, "reap-finished");
      if (finished.status !== "ok" || this.hasReply(work) || this.isWaitingForInput(workId)) return false;
      const removed = await this.issue(workId, "rm", () => this.hc.rm(finished.fingerprint.terminal_name));
      if (removed.status !== "ok") return false;
      this.db.run("UPDATE bot_worker_attempts SET reap_phase = 'removed' WHERE work_id = ?", workId);
    }
    return this.db.transaction(() => {
      if (blocked(readWorkerAttempt(this.db, workId)) || this.hasReply(work) || this.isWaitingForInput(workId)) return false;
      try {
        git(work.repo_path, "worktree", "remove", "--", work.worktree_path);
      } catch {
        // A dirty or locked worktree belongs to the user; never force deletion.
        this.close(workId, "worktree_retained");
        return false;
      }
      this.close(workId, "reaped");
      return true;
    }).immediate();
  }

  private hasReply(work: WorkerRow): boolean {
    if (work.reply_identity === null && existsSync(join(work.attempt_path, "reply.json"))) return true;
    try {
      return readdirSync(work.attempt_path).some((name) => name.length >= 8 && name.startsWith("ev.") && name.endsWith(".json"));
    } catch {
      return false;
    }
  }

  private async act(workId: string, command: (name: string) => Promise<HcResult>): Promise<ActionResult> {
    const result = await this.authorize(workId);
    if (result.status !== "ok") return result;
    return this.issue(workId, "terminal command", () => command(result.fingerprint.terminal_name));
  }

  private async authorize(workId: string, phase?: Parameters<typeof inspectTerminalInstance>[2]): Promise<Blocked | Authorized> {
    const work = readWorkerAttempt(this.db, workId);
    const denied = blocked(work);
    if (denied) return denied;
    if (!work?.fingerprint_json || (work.reap_phase && phase !== "reap-finished")) return { status: "unavailable" };
    const fingerprint = terminalFingerprint.parse(JSON.parse(work.fingerprint_json));
    const result = await inspectTerminalInstance(this.hc, fingerprint, phase);
    const latest = blocked(readWorkerAttempt(this.db, workId));
    if (latest) return latest;
    if (result.status === "stale_session") this.close(workId, result.status, result.reason);
    return result.status === "ok" ? { ...result, fingerprint } : result;
  }

  private async issue(workId: string, command: string, run: () => Promise<HcResult>): Promise<ActionResult> {
    const pending = this.db.transaction(() => {
      const denied = blocked(readWorkerAttempt(this.db, workId));
      return denied ?? run();
    }).immediate();
    try {
      const result = await pending;
      if ("status" in result) return result;
      if (result.exitCode !== 0) throw new HcCommandError(command, result);
      return { status: "ok" };
    } catch (error) {
      if (error instanceof HcCommandError && error.kind === "not_found") {
        this.close(workId, "stale_session", "terminal_missing");
        return { status: "stale_session", reason: "terminal_missing" };
      }
      return { status: "unavailable" };
    }
  }

  private close(workId: string, status: string, reason?: Stale["reason"]): void {
    this.db.transaction(() => {
      const now = this.clock();
      const changed = this.db.run(`UPDATE bot_work SET current = 0, closed_at = ?
        WHERE work_id = ? AND current = 1 AND closed_at IS NULL AND human_kept = 0`, now, workId);
      if (!changed.changes) return;
      this.db.run("UPDATE bot_worker_attempts SET close_status = ?, stale_reason = ? WHERE work_id = ?", status, reason ?? null, workId);
      this.db.run(`UPDATE bot_items SET status = 'canceled',
        payload_json = json_set(payload_json, '$.close_status', ?), version = version + 1, updated_at = ?
        WHERE item_id = ? AND status IN ('working','waiting','needs_you')`, status, now, workId);
      if (this.hasRunTables()) {
        const mapped: TerminalDispatchStatus = (TerminalCloseMapping as Readonly<Record<string, TerminalDispatchStatus>>)[status] ?? "failed";
        const settled = this.db.query<{ dispatch_id: string; run_id: string }>(`
          UPDATE bot_run_dispatches
             SET status = ?, settled_at = ?, updated_at = ?,
                 result_json = COALESCE(result_json, ?)
           WHERE work_id = ? AND status IN ('queued', 'starting', 'running', 'waiting_for_input')
           RETURNING dispatch_id, run_id
        `).get(mapped, now, now, JSON.stringify({ close_status: status, ...(reason ? { reason } : {}) }), workId);
        if (settled) {
          this.db.run(
            "UPDATE bot_run_questions SET status = 'dismissed', version = version + 1 WHERE dispatch_id = ? AND status = 'open'",
            settled.dispatch_id,
          );
          ensureRunSummaryTurnInTx(this.db, settled.run_id, now);
        }
      }
      const work = readWorkerAttempt(this.db, workId);
      if (work) this.card(work, status, reason);
    }).immediate();
  }

  private card(work: WorkerRow, status: string, reason?: Stale["reason"]): void {
    this.ledger.appendEvent({ chatId: work.chat_id, kind: "worker_card", payload: {
      work_id: work.work_id, terminal_id: work.terminal_id, title: "Worker", status,
      repo: basename(work.repo_path), branch: "bot/" + work.run_id, human_kept: work.human_kept === 1,
      ...(reason ? { reason } : {}),
    } });
  }

  private serial<T>(workId: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.operations.get(workId) ?? Promise.resolve()).then(fn, fn);
    this.operations = new Map([...this.operations, [workId, next]]);
    return next.finally(() => {
      if (this.operations.get(workId) === next) {
        this.operations = new Map([...this.operations].filter(([key]) => key !== workId));
      }
    });
  }
}
