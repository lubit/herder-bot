import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { ensurePrivateDirectory } from "../core/config.ts";
import { ChatLedger } from "../core/db.ts";
import { redactText } from "../core/redact.ts";
import { getAutonomyLevel, recordSkillRun } from "./autonomy.ts";
import { ensureEvolutionTables, type OracleExecutionResult } from "./evaluator.ts";
import type { SkillRegistryRow } from "./proposer.ts";

export interface DomainTaskContext {
  readonly db: Database;
  readonly memoryDir: string;
  readonly stateDir: string;
  readonly worktreesDir?: string;
  readonly secrets?: readonly string[];
  readonly timeoutMs?: number;
}

export interface ImplementerEnv {
  readonly worktreePath: string;
  readonly branch: string;
  readonly runId: string;
  readonly skillSlug: string;
  readonly taskPrompt: string;
}

export interface ImplementerOutcome {
  readonly commitMessage?: string;
  readonly summary?: string;
}

const DomainTaskInputSchema = z.object({
  skillSlug: z.string().min(1).max(64),
  repoScope: z.string().min(1).max(128),
  repoPath: z.string().min(1).max(4096).refine(isAbsolute, "repoPath must be absolute"),
  taskPrompt: z.string().min(1).max(32_000),
  chatId: z.string().min(1).max(128).optional(),
  category: z.string().min(1).max(64).default("delivery"),
  implementerCmd: z.string().min(1).max(4096).optional(),
});

export interface DomainTaskInput extends z.input<typeof DomainTaskInputSchema> {
  readonly implementer?: (env: ImplementerEnv) => Promise<ImplementerOutcome | void> | ImplementerOutcome | void;
}

export interface DomainTaskResult {
  readonly status: "rejected_low_autonomy" | "plan_needs_approval" | "needs_you_merge_gate" | "delivered" | "rolled_back";
  readonly level: 1 | 2 | 3 | 4;
  readonly previousLevel?: 1 | 2 | 3 | 4;
  readonly activeVersion: number;
  readonly demoted: boolean;
  readonly runId: string;
  readonly itemId?: string;
  readonly branch?: string;
  readonly commitSha?: string;
  readonly worktreePath?: string;
  readonly changedFiles?: readonly string[];
  readonly oracleOutput?: OracleExecutionResult;
  readonly undoScriptPath?: string;
  readonly reportMd?: string;
  readonly reason?: string;
}

const STRIPPED_ENV_PATTERNS = [
  /API_KEY$/i, /SECRET/i, /TOKEN$/i, /PASSWORD/i,
  /^HC_SOCKET$/i, /^AWS_/i, /^ANTHROPIC_/i, /^OPENAI_/i,
];

function sanitizedEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (STRIPPED_ENV_PATTERNS.some((re) => re.test(k))) continue;
    out[k] = v;
  }
  return out;
}

const SAFE_GIT_ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

function runGit(repoDir: string, args: readonly string[], allowFailure = false): string {
  const res = spawnSync(
    "git",
    [
      "--no-optional-locks", "-C", repoDir,
      "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgSign=false",
      "-c", "user.name=Herdr Bot", "-c", "user.email=herdr-bot@localhost",
      ...args,
    ],
    { encoding: "utf8", env: SAFE_GIT_ENV, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 },
  );
  if (res.error) throw res.error;
  if (res.status === 0) return res.stdout.trim();
  if (allowFailure) return "";
  throw new Error(`git ${args[0]} failed: ${res.stderr.trim()}`);
}

function runShellInWorktree(
  cwd: string,
  cmd: string,
  timeoutMs: number,
  secrets: readonly string[],
): OracleExecutionResult {
  const res = spawnSync("/bin/sh", ["-lc", cmd], {
    cwd,
    env: sanitizedEnv(),
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
  });
  const exitCode = res.status ?? -1;
  return {
    passed: !res.error && exitCode === 0,
    exitCode,
    stdout: redactText(res.stdout ?? "", secrets),
    stderr: redactText(res.stderr ?? (res.error ? String(res.error) : ""), secrets),
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\"'\"'")}'`;
}

function writeUndoScript(stateDir: string, runId: string, repoRoot: string, worktreePath: string, branch: string): string {
  ensurePrivateDirectory(resolve(stateDir));
  const undoDir = join(resolve(stateDir), "undo");
  ensurePrivateDirectory(undoDir);
  const scriptPath = join(undoDir, `undo-${runId}.sh`);
  const tmpPath = `${scriptPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  const script = [
    "#!/usr/bin/env sh",
    "set -eu",
    `REPO_DIR=${shellQuote(repoRoot)}`,
    `WORKTREE_DIR=${shellQuote(worktreePath)}`,
    `BRANCH_NAME=${shellQuote(branch)}`,
    'if [ -d "$WORKTREE_DIR" ]; then',
    '  git -C "$REPO_DIR" worktree remove --force -- "$WORKTREE_DIR"',
    "fi",
    'if git -C "$REPO_DIR" show-ref --verify --quiet "refs/heads/$BRANCH_NAME"; then',
    '  git -C "$REPO_DIR" branch -D -- "$BRANCH_NAME"',
    "fi",
  ].join("\n") + "\n";

  writeFileSync(tmpPath, script, { encoding: "utf8", mode: 0o700 });
  chmodSync(tmpPath, 0o700);
  renameSync(tmpPath, scriptPath);
  chmodSync(scriptPath, 0o700);
  return scriptPath;
}

function cleanupFailedWorktree(repoRoot: string, worktreePath: string, branch: string): void {
  if (existsSync(worktreePath)) {
    runGit(repoRoot, ["worktree", "remove", "--force", "--", worktreePath], true);
  }
  runGit(repoRoot, ["branch", "-D", "--", branch], true);
}

function emitApprovalCard(
  db: Database,
  input: {
    readonly itemId: string;
    readonly chatId?: string;
    readonly title: string;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly secrets: readonly string[];
  },
): void {
  const now = Date.now();
  db.run(
    `INSERT INTO bot_items (item_id, chat_id, kind, status, title, payload_json, mail_state, version, created_at, updated_at)
     VALUES (?, ?, 'approval', 'needs_you', ?, ?, 'owed', 1, ?, ?)`,
    input.itemId, input.chatId ?? null, input.title, JSON.stringify(input.payload), now, now,
  );
  if (input.chatId) {
    new ChatLedger(db, () => now, input.secrets).appendEvent({
      chatId: input.chatId,
      kind: "worker_card",
      payload: { ...input.payload, needs_you: true, status: "needs_you", title: input.title },
    });
  }
}

/**
 * Executes a skill-governed domain task according to its `(skill_slug, repo_scope)` autonomy level:
 * - L1: rejected (observation only)
 * - L2: produces execution plan card waiting for human confirmation
 * - L3: implements in isolated worktree + runs oracle_cmd, stops at human merge gate (`Needs You`)
 * - L4: zero-human closed loop delivery (clean branch + report + executable one-click undo script)
 * Any oracle failure immediately triggers one-vote demotion & atomic rollback to previous active_version.
 */
export async function executeDomainTask(
  context: DomainTaskContext,
  rawInput: DomainTaskInput,
): Promise<DomainTaskResult> {
  ensureEvolutionTables(context.db);
  const input = DomainTaskInputSchema.parse(rawInput);
  const secrets = context.secrets ?? [];
  const runId = randomUUID().replace(/-/g, "").slice(0, 12);
  const grant = getAutonomyLevel(context.db, input.skillSlug, input.repoScope);

  const activeSkill = context.db
    .query<SkillRegistryRow>(
      "SELECT * FROM skills_registry WHERE skill_slug = ? AND version = ? AND status = 'active'",
    )
    .get(input.skillSlug, grant.active_version);

  if (grant.level < 2 || !activeSkill || !activeSkill.oracle_cmd.trim()) {
    return {
      status: "rejected_low_autonomy",
      level: grant.level,
      activeVersion: grant.active_version,
      demoted: false,
      runId,
      reason: "Requires at least L2 autonomy and an active skill with oracle_cmd",
    };
  }

  if (grant.level === 2) {
    const itemId = `plan_${runId}`;
    const payload = {
      run_id: runId,
      skill_slug: input.skillSlug,
      version: grant.active_version,
      repo_scope: input.repoScope,
      oracle_cmd: activeSkill.oracle_cmd,
      summary: redactText(`L2 执行计划：${input.taskPrompt}`, secrets),
      choices: ["确认派发", "暂缓"],
    };
    emitApprovalCard(context.db, {
      itemId, chatId: input.chatId, title: `执行计划 · ${input.skillSlug}`, payload, secrets,
    });
    return {
      status: "plan_needs_approval",
      level: 2,
      activeVersion: grant.active_version,
      demoted: false,
      runId,
      itemId,
    };
  }

  // L3 & L4: create isolated git worktree on dedicated bot/<runId> branch
  const repoRoot = realpathSync(runGit(input.repoPath, ["rev-parse", "--show-toplevel"]));
  const repoName = basename(repoRoot);
  const branch = `bot/${runId}`;
  const worktreeBase = resolve(context.worktreesDir ?? join(homedir(), ".herdr", "worktrees"), repoName);
  mkdirSync(worktreeBase, { recursive: true, mode: 0o700 });
  const worktreePath = join(worktreeBase, `bot-${runId}`);
  const baseHead = runGit(repoRoot, ["rev-parse", "HEAD"]);

  runGit(repoRoot, ["worktree", "add", "-b", branch, "--", worktreePath, "HEAD"]);

  let implSummary = "";
  let commitMessage = `bot(${input.skillSlug}): autonomous change (${runId})`;
  try {
    if (rawInput.implementer) {
      const out = await rawInput.implementer({
        worktreePath, branch, runId, skillSlug: input.skillSlug, taskPrompt: input.taskPrompt,
      });
      if (out?.commitMessage) commitMessage = out.commitMessage;
      if (out?.summary) implSummary = out.summary;
    } else if (input.implementerCmd) {
      const execImpl = runShellInWorktree(worktreePath, input.implementerCmd, context.timeoutMs ?? 60_000, secrets);
      if (!execImpl.passed) {
        throw new Error(`Implementer command failed (code ${execImpl.exitCode}): ${execImpl.stderr}`);
      }
      implSummary = execImpl.stdout;
    }

    const dirtyStatus = runGit(worktreePath, ["status", "--porcelain"]);
    if (dirtyStatus.length > 0) {
      runGit(worktreePath, ["add", "-A"]);
      runGit(worktreePath, ["commit", "-q", "-m", redactText(commitMessage, secrets)]);
    }

    const commitSha = runGit(worktreePath, ["rev-parse", "HEAD"]);
    const diffNames = commitSha !== baseHead
      ? runGit(worktreePath, ["diff", "--name-only", `${baseHead}..${commitSha}`, "--"])
      : "";
    const changedFiles = diffNames ? diffNames.split("\n").filter(Boolean) : [];

    // Execute mandatory Verification Oracle inside isolated worktree
    const oracleOutput = runShellInWorktree(worktreePath, activeSkill.oracle_cmd, context.timeoutMs ?? 30_000, secrets);

    if (!oracleOutput.passed) {
      const failRun = recordSkillRun(context.db, {
        skillSlug: input.skillSlug,
        repoScope: input.repoScope,
        category: input.category,
        oraclePassed: false,
        firstPass: false,
        autonomous: grant.level === 4,
        humanInterventions: 0,
        blockerTag: "oracle_failed",
      });
      cleanupFailedWorktree(repoRoot, worktreePath, branch);
      return {
        status: "rolled_back",
        level: failRun.grant.level,
        previousLevel: grant.level,
        activeVersion: failRun.grant.active_version,
        demoted: failRun.demoted,
        runId,
        branch,
        worktreePath,
        changedFiles,
        oracleOutput,
        reason: "oracle_failed",
      };
    }

    if (grant.level === 3) {
      const itemId = `merge_${runId}`;
      const payload = {
        run_id: runId,
        skill_slug: input.skillSlug,
        version: grant.active_version,
        repo: input.repoScope,
        branch,
        commit_sha: commitSha,
        worktree_path: worktreePath,
        changed_files: changedFiles,
        oracle_passed: true,
        summary: redactText(implSummary || `L3 实现完成并通过 Oracle，待合并分支 ${branch}`, secrets),
        choices: ["合并交付", "暂缓"],
      };
      emitApprovalCard(context.db, {
        itemId, chatId: input.chatId, title: `合并门控 · ${branch}`, payload, secrets,
      });
      return {
        status: "needs_you_merge_gate",
        level: 3,
        activeVersion: grant.active_version,
        demoted: false,
        runId,
        itemId,
        branch,
        commitSha,
        worktreePath,
        changedFiles,
        oracleOutput,
      };
    }

    // L4 Certified Autonomous Closed-Loop Delivery
    const okRun = recordSkillRun(context.db, {
      skillSlug: input.skillSlug,
      repoScope: input.repoScope,
      category: input.category,
      oraclePassed: true,
      firstPass: true,
      autonomous: true,
      humanInterventions: 0,
      rewriteRatio: 0,
    });
    const undoScriptPath = writeUndoScript(context.stateDir, runId, repoRoot, worktreePath, branch);
    const reportMd = [
      `# L4 Autonomous Delivery Report (${runId})`,
      `- **Skill**: \`${input.skillSlug}\` v${grant.active_version} (L4)`,
      `- **Repo**: \`${input.repoScope}\``,
      `- **Branch**: \`${branch}\``,
      `- **Commit**: \`${commitSha}\``,
      `- **Changed Files**: ${changedFiles.length > 0 ? changedFiles.join(", ") : "(none)"}`,
      `- **Oracle**: PASSED (\`${activeSkill.oracle_cmd}\`)`,
      `- **Undo Script**: \`${undoScriptPath}\``,
    ].join("\n");

    return {
      status: "delivered",
      level: okRun.grant.level,
      activeVersion: okRun.grant.active_version,
      demoted: false,
      runId,
      branch,
      commitSha,
      worktreePath,
      changedFiles,
      oracleOutput,
      undoScriptPath,
      reportMd,
    };
  } catch (err) {
    cleanupFailedWorktree(repoRoot, worktreePath, branch);
    throw err;
  }
}
