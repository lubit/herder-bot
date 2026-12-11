import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { redactText } from "../core/redact.ts";
import { addHoldoutSample, ensureEvolutionTables } from "./evaluator.ts";
import {
  CandidateManifestSchema,
  nextCandidateVersion,
  writeCandidatePackage,
  type SkillRegistryRow,
} from "./proposer.ts";

export interface AutonomyGrantRow {
  readonly skill_slug: string;
  readonly repo_scope: string;
  readonly level: 1 | 2 | 3 | 4;
  readonly active_version: number;
  readonly total_runs: number;
  readonly consecutive_clean_passes: number;
  readonly oracle_pass_count: number;
  readonly user_override_count: number;
  readonly rollback_count: number;
  readonly updated_at: number;
}

export interface AutonomyContext {
  readonly db: Database;
  readonly memoryDir: string;
  readonly secrets?: readonly string[];
}

const CommitShaSchema = z.string().regex(/^[0-9a-fA-F]{4,64}$/, "Invalid hexadecimal commit SHA");

const SAFE_GIT_ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

function runMemoryGit(directory: string, args: readonly string[], allowFailure = false): string | undefined {
  const res = spawnSync(
    "git",
    [
      "--literal-pathspecs", "-C", directory,
      "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgSign=false",
      "-c", "user.name=Herdr Bot", "-c", "user.email=herdr-bot@localhost",
      ...args,
    ],
    { encoding: "utf8", env: SAFE_GIT_ENV, timeout: 5_000, maxBuffer: 4 * 1024 * 1024 },
  );
  if (res.error) throw res.error;
  if (res.status === 0) return res.stdout;
  if (allowFailure) return undefined;
  throw new Error(`Memory git ${args[0]} failed: ${redactText(res.stderr.trim())}`);
}

function commitAdoptedSkillInMemoryRepo(memoryDir: string, relSkillDir: string, subject: string): void {
  mkdirSync(memoryDir, { recursive: true, mode: 0o700 });
  const root = realpathSync(resolve(memoryDir));
  const checkout = runMemoryGit(process.cwd(), ["rev-parse", "--show-toplevel"], true)?.trimEnd();
  if (root === checkout) {
    throw new Error("Memory must use a separate Git repository");
  }
  const gitDirPath = join(root, ".git");
  if (!existsSync(gitDirPath)) {
    runMemoryGit(root, ["init", "-q"]);
  } else if (!lstatSync(gitDirPath).isDirectory()) {
    throw new Error("Memory requires a standalone Git repository");
  }
  if (runMemoryGit(root, ["rev-parse", "--show-toplevel"])?.trimEnd() !== root) {
    throw new Error("Invalid memory Git root");
  }
  runMemoryGit(root, ["add", "-f", "--", relSkillDir]);
  runMemoryGit(root, ["commit", "-q", "--only", "--allow-empty", "-m", subject, "--", relSkillDir]);
}

export function getAutonomyLevel(db: Database, skillSlug: string, repoScope: string): AutonomyGrantRow {
  const row = db
    .query<AutonomyGrantRow>("SELECT * FROM autonomy_grants WHERE skill_slug = ? AND repo_scope = ?")
    .get(skillSlug, repoScope);
  if (row) return row;
  return {
    skill_slug: skillSlug, repo_scope: repoScope, level: 1, active_version: 0,
    total_runs: 0, consecutive_clean_passes: 0, oracle_pass_count: 0,
    user_override_count: 0, rollback_count: 0, updated_at: 0,
  };
}

/**
 * Adopts a holdout-verified (`shadow`) candidate into official `<memoryDir>/skills/<slug>/v<version>/`,
 * records an atomic commit in the private memory Git repository, and grants at least L2 for `(skill_slug, repo_scope)`.
 */
export function adoptCandidate(
  context: AutonomyContext,
  input: { readonly skillSlug: string; readonly version: number; readonly repoScope: string },
): AutonomyGrantRow {
  ensureEvolutionTables(context.db);
  const reg = context.db
    .query<SkillRegistryRow>("SELECT * FROM skills_registry WHERE skill_slug = ? AND version = ?")
    .get(input.skillSlug, input.version);
  if (!reg) throw new Error(`Candidate not found: ${input.skillSlug} v${input.version}`);
  if (reg.status !== "shadow") {
    throw new Error(`Candidate must pass holdout evaluation (shadow) before adoption; current status=${reg.status}`);
  }

  const candidateDir = resolve(context.memoryDir, "skills", "_candidates", input.skillSlug, `v${input.version}`);
  const relOfficialDir = `skills/${input.skillSlug}/v${input.version}`;
  const officialDir = resolve(context.memoryDir, relOfficialDir);
  if (!existsSync(candidateDir)) throw new Error(`Candidate directory missing: ${candidateDir}`);

  mkdirSync(officialDir, { recursive: true, mode: 0o700 });
  cpSync(candidateDir, officialDir, { recursive: true });
  commitAdoptedSkillInMemoryRepo(context.memoryDir, relOfficialDir, `memory: adopt ${input.skillSlug} v${input.version}`);

  const now = Date.now();
  return context.db.transaction(() => {
    context.db.run(
      "UPDATE skills_registry SET status = 'archived' WHERE skill_slug = ? AND status = 'active' AND version != ?",
      input.skillSlug, input.version,
    );
    context.db.run(
      "UPDATE skills_registry SET status = 'active', manifest_path = ? WHERE skill_slug = ? AND version = ?",
      `${relOfficialDir}/manifest.json`, input.skillSlug, input.version,
    );

    const existing = context.db
      .query<AutonomyGrantRow>("SELECT * FROM autonomy_grants WHERE skill_slug = ? AND repo_scope = ?")
      .get(input.skillSlug, input.repoScope);
    const nextLevel = existing ? Math.max(2, existing.level) : 2;

    context.db.run(
      `INSERT INTO autonomy_grants (
         skill_slug, repo_scope, level, active_version, total_runs, consecutive_clean_passes,
         oracle_pass_count, user_override_count, rollback_count, updated_at
       ) VALUES (?, ?, ?, ?, 0, 0, 0, 0, 0, ?)
       ON CONFLICT(skill_slug, repo_scope) DO UPDATE SET
         level = excluded.level,
         active_version = excluded.active_version,
         consecutive_clean_passes = 0,
         updated_at = excluded.updated_at`,
      input.skillSlug, input.repoScope, nextLevel, input.version, now,
    );
    return getAutonomyLevel(context.db, input.skillSlug, input.repoScope);
  }).immediate();
}

function rollbackAndDemote(
  db: Database,
  input: {
    readonly skillSlug: string;
    readonly repoScope: string;
    readonly userOverrode?: boolean;
    readonly freezeToL1?: boolean;
  },
): { readonly grant: AutonomyGrantRow; readonly demoted: boolean; readonly rolledBackToVersion: number } {
  const now = Date.now();
  return db.transaction(() => {
    const grant = getAutonomyLevel(db, input.skillSlug, input.repoScope);
    let nextActiveVersion = grant.active_version;
    let noFallback = false;

    if (grant.active_version > 0) {
      db.run(
        "UPDATE skills_registry SET status = 'rolled_back' WHERE skill_slug = ? AND version = ?",
        input.skillSlug, grant.active_version,
      );
      const prevValid = db
        .query<{ version: number }>(
          `SELECT version FROM skills_registry
           WHERE skill_slug = ? AND version < ? AND status IN ('archived', 'active')
           ORDER BY version DESC LIMIT 1`,
        )
        .get(input.skillSlug, grant.active_version);
      if (prevValid) {
        nextActiveVersion = prevValid.version;
        db.run(
          "UPDATE skills_registry SET status = 'active' WHERE skill_slug = ? AND version = ?",
          input.skillSlug, prevValid.version,
        );
      } else {
        nextActiveVersion = 0;
        noFallback = true;
      }
    }

    const targetLevel: 1 | 2 | 3 | 4 = input.freezeToL1 || noFallback
      ? 1
      : grant.level === 4
        ? 3
        : grant.level === 3
          ? 2
          : grant.level;
    const demoted = targetLevel < grant.level;

    db.run(
      `INSERT INTO autonomy_grants (
         skill_slug, repo_scope, level, active_version, total_runs, consecutive_clean_passes,
         oracle_pass_count, user_override_count, rollback_count, updated_at
       ) VALUES (?, ?, ?, ?, 1, 0, 0, ?, 1, ?)
       ON CONFLICT(skill_slug, repo_scope) DO UPDATE SET
         level = excluded.level,
         active_version = excluded.active_version,
         total_runs = autonomy_grants.total_runs + 1,
         consecutive_clean_passes = 0,
         user_override_count = autonomy_grants.user_override_count + excluded.user_override_count,
         rollback_count = autonomy_grants.rollback_count + 1,
         updated_at = excluded.updated_at`,
      input.skillSlug, input.repoScope, targetLevel, nextActiveVersion, input.userOverrode ? 1 : 0, now,
    );

    return {
      grant: getAutonomyLevel(db, input.skillSlug, input.repoScope),
      demoted,
      rolledBackToVersion: nextActiveVersion,
    };
  }).immediate();
}

const RecordRunInputSchema = z.object({
  skillSlug: z.string().min(1).max(64),
  repoScope: z.string().min(1).max(128),
  category: z.string().min(1).max(64).default("general"),
  oraclePassed: z.boolean(),
  firstPass: z.boolean().optional(),
  autonomous: z.boolean().optional(),
  userOverrode: z.boolean().default(false),
  rewriteRatio: z.number().min(0).max(1).default(0),
  humanInterventions: z.number().int().min(0).default(0),
  blockerTag: z.string().min(1).max(128).optional(),
});
export type RecordRunInput = z.input<typeof RecordRunInputSchema>;

export interface RecordRunResult {
  readonly runId: string;
  readonly grant: AutonomyGrantRow;
  readonly demoted: boolean;
  readonly rolledBackToVersion: number;
}

export function recordSkillRun(db: Database, rawInput: RecordRunInput): RecordRunResult {
  ensureEvolutionTables(db);
  const input = RecordRunInputSchema.parse(rawInput);
  const current = getAutonomyLevel(db, input.skillSlug, input.repoScope);
  const runId = `run_${randomUUID().slice(0, 12)}`;
  const now = Date.now();
  const isAutonomous = input.autonomous ?? (current.level >= 3 && input.humanInterventions === 0);
  const isFirstPass = input.firstPass ?? (input.oraclePassed && !input.userOverrode);

  db.run(
    `INSERT INTO evolution_runs (
       run_id, skill_slug, repo_scope, category, level, autonomous, oracle_passed,
       first_pass, human_interventions, rewrite_ratio, blocker_tag, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    runId, input.skillSlug, input.repoScope, input.category, current.level,
    isAutonomous ? 1 : 0, input.oraclePassed ? 1 : 0, isFirstPass ? 1 : 0,
    input.humanInterventions, input.rewriteRatio, input.blockerTag ?? null, now,
  );

  if (!input.oraclePassed || input.userOverrode || input.rewriteRatio >= 0.25) {
    const res = rollbackAndDemote(db, {
      skillSlug: input.skillSlug, repoScope: input.repoScope, userOverrode: input.userOverrode,
    });
    return { runId, ...res };
  }

  const isCleanPass = input.oraclePassed && !input.userOverrode && input.rewriteRatio < 0.10;
  db.run(
    `INSERT INTO autonomy_grants (
       skill_slug, repo_scope, level, active_version, total_runs, consecutive_clean_passes,
       oracle_pass_count, user_override_count, rollback_count, updated_at
     ) VALUES (?, ?, ?, ?, 1, ?, 1, 0, 0, ?)
     ON CONFLICT(skill_slug, repo_scope) DO UPDATE SET
       total_runs = autonomy_grants.total_runs + 1,
       oracle_pass_count = autonomy_grants.oracle_pass_count + 1,
       consecutive_clean_passes = CASE WHEN ? = 1 THEN autonomy_grants.consecutive_clean_passes + 1 ELSE 0 END,
       updated_at = excluded.updated_at`,
    input.skillSlug, input.repoScope, current.level, current.active_version,
    isCleanPass ? 1 : 0, now, isCleanPass ? 1 : 0,
  );

  const updated = getAutonomyLevel(db, input.skillSlug, input.repoScope);
  return { runId, grant: updated, demoted: false, rolledBackToVersion: updated.active_version };
}

export interface PromotionResult {
  readonly promoted: boolean;
  readonly reason: string;
  readonly grant: AutonomyGrantRow;
}

export function approvePromotion(
  db: Database,
  input: { readonly skillSlug: string; readonly repoScope: string; readonly targetLevel: 3 | 4; readonly userApproved: boolean },
): PromotionResult {
  ensureEvolutionTables(db);
  const grant = getAutonomyLevel(db, input.skillSlug, input.repoScope);
  if (!input.userApproved) return { promoted: false, reason: "user_approval_required", grant };

  if (input.targetLevel === 3) {
    if (grant.level !== 2) return { promoted: false, reason: `must_be_L2_to_promote_to_L3 (current=L${grant.level})`, grant };
    if (grant.consecutive_clean_passes < 3) {
      return { promoted: false, reason: `requires_3_consecutive_clean_passes (have=${grant.consecutive_clean_passes})`, grant };
    }
  } else {
    if (grant.level !== 3) return { promoted: false, reason: `must_be_L3_to_promote_to_L4 (current=L${grant.level})`, grant };
    if (grant.consecutive_clean_passes < 5) {
      return { promoted: false, reason: `requires_5_consecutive_clean_passes (have=${grant.consecutive_clean_passes})`, grant };
    }
    const recent = db
      .query<{ rewrite_ratio: number; oracle_passed: number }>(
        "SELECT rewrite_ratio, oracle_passed FROM evolution_runs WHERE skill_slug = ? AND repo_scope = ? ORDER BY created_at DESC LIMIT 5",
      )
      .all(input.skillSlug, input.repoScope);
    const maxRewrite = recent.reduce((acc, r) => Math.max(acc, r.rewrite_ratio), 0);
    if (recent.some((r) => r.oracle_passed !== 1) || maxRewrite >= 0.10) {
      return { promoted: false, reason: "rewrite_ratio_or_oracle_threshold_not_met", grant };
    }
  }

  db.run(
    "UPDATE autonomy_grants SET level = ?, consecutive_clean_passes = 0, updated_at = ? WHERE skill_slug = ? AND repo_scope = ?",
    input.targetLevel, Date.now(), input.skillSlug, input.repoScope,
  );
  return { promoted: true, reason: "promoted", grant: getAutonomyLevel(db, input.skillSlug, input.repoScope) };
}

export function emergencyFreeze(
  db: Database,
  input: { readonly skillSlug: string; readonly repoScope: string; readonly reason: string },
): AutonomyGrantRow {
  ensureEvolutionTables(db);
  return rollbackAndDemote(db, {
    skillSlug: input.skillSlug, repoScope: input.repoScope, userOverrode: true, freezeToL1: true,
  }).grant;
}

function runReadOnlyGit(repoDir: string, args: readonly string[]): string {
  const res = spawnSync("git", ["--no-optional-locks", "-C", repoDir, ...args], {
    encoding: "utf8", env: SAFE_GIT_ENV, timeout: 5_000, maxBuffer: 4 * 1024 * 1024,
  });
  if (res.status !== 0) throw new Error(`git ${args[0]} failed: ${res.stderr.trim()}`);
  return res.stdout;
}

export interface CorrectionDeltaResult {
  readonly changedFiles: readonly string[];
  readonly changedLines: number;
  readonly rewriteRatio: number;
  readonly diffSummary: string;
  readonly regressionSampleId: string;
  readonly demoted: boolean;
  readonly patchCandidateVersion: number;
}

export function extractCorrectionDelta(
  context: AutonomyContext,
  input: {
    readonly repoDir: string;
    readonly botCommit: string;
    readonly finalCommit: string;
    readonly skillSlug: string;
    readonly repoScope: string;
    readonly promptText?: string;
    readonly oracleCmd?: string;
  },
): CorrectionDeltaResult {
  ensureEvolutionTables(context.db);
  const botSha = CommitShaSchema.parse(input.botCommit);
  const finalSha = CommitShaSchema.parse(input.finalCommit);
  const secrets = context.secrets ?? [];
  const range = `${botSha}..${finalSha}`;
  const numstat = runReadOnlyGit(input.repoDir, ["diff", "--numstat", range, "--"]).trim();
  const unifiedDiff = runReadOnlyGit(input.repoDir, ["diff", "--unified=3", range, "--"]);

  const changedFiles: string[] = [];
  let changedLines = 0;
  let baselineLines = 0;

  for (const line of numstat ? numstat.split("\n") : []) {
    const [addRaw, delRaw, file] = line.split("\t");
    if (!file) continue;
    changedFiles.push(file);
    const added = Number.parseInt(addRaw ?? "0", 10) || 0;
    const deleted = Number.parseInt(delRaw ?? "0", 10) || 0;
    changedLines += added + deleted;
    try {
      const content = runReadOnlyGit(input.repoDir, ["show", `${finalSha}:${file}`]);
      baselineLines += Math.max(1, content.split("\n").length);
    } catch {
      baselineLines += Math.max(1, added + deleted);
    }
  }

  const rewriteRatio = Math.min(1, changedLines / Math.max(1, baselineLines));
  const diffSummary = redactText(unifiedDiff.slice(0, 4000), secrets);

  const sample = addHoldoutSample(context.db, {
    skillSlug: input.skillSlug, repoScope: input.repoScope, kind: "positive",
    promptText: input.promptText ?? `regression for ${input.skillSlug} on ${changedFiles.join(", ")}`,
    expectedTrigger: true, source: "correction_delta",
  });

  const runRes = recordSkillRun(context.db, {
    skillSlug: input.skillSlug, repoScope: input.repoScope, category: "correction_delta",
    oraclePassed: rewriteRatio < 0.10, firstPass: false, userOverrode: rewriteRatio >= 0.10,
    rewriteRatio, humanInterventions: 1, blockerTag: "user_correction_delta",
  });

  const latest = context.db
    .query<SkillRegistryRow>("SELECT * FROM skills_registry WHERE skill_slug = ? ORDER BY version DESC LIMIT 1")
    .get(input.skillSlug);
  let keywords: string[] = [input.skillSlug];
  if (latest) {
    const absManifest = resolve(context.memoryDir, latest.manifest_path);
    if (existsSync(absManifest)) {
      try {
        keywords = [...CandidateManifestSchema.parse(JSON.parse(readFileSync(absManifest, "utf8"))).trigger_keywords];
      } catch {
        // Fallback to default slug keyword.
      }
    }
  }

  const nextVer = nextCandidateVersion(context.db, input.skillSlug);
  writeCandidatePackage(context, {
    skillSlug: input.skillSlug, version: nextVer, artifactKind: latest?.artifact_kind ?? "skill",
    repoScope: input.repoScope, title: `${input.skillSlug} v${nextVer} (correction patch)`,
    summary: `Auto-generated patch from correction delta ${range} (rewriteRatio=${rewriteRatio.toFixed(2)})`,
    oracleCmd: input.oracleCmd ?? latest?.oracle_cmd ?? "true",
    triggerKeywords: keywords, sourceEpisodes: [sample.sample_id],
    bodyMd: `### Correction Diff (${range})\n\`\`\`diff\n${diffSummary}\n\`\`\``,
  });

  return {
    changedFiles, changedLines, rewriteRatio, diffSummary,
    regressionSampleId: sample.sample_id, demoted: runRes.demoted, patchCandidateVersion: nextVer,
  };
}
