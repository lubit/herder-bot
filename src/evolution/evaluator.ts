import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import { redactText } from "../core/redact.ts";
import {
  CandidateManifestSchema,
  type CandidateManifest,
  type SkillRegistryRow,
} from "./proposer.ts";

export function ensureEvolutionTables(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS evolution_holdout_samples (
      sample_id TEXT PRIMARY KEY,
      skill_slug TEXT NOT NULL,
      repo_scope TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('positive','negative')),
      prompt_text TEXT NOT NULL,
      expected_trigger INTEGER NOT NULL CHECK(expected_trigger IN (0, 1)),
      fixture_files_json TEXT NOT NULL CHECK(json_valid(fixture_files_json)),
      source TEXT NOT NULL DEFAULT 'holdout' CHECK(source IN ('holdout','correction_delta')),
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_holdout_skill ON evolution_holdout_samples(skill_slug, kind);

    CREATE TABLE IF NOT EXISTS evolution_shadow_runs (
      shadow_id TEXT PRIMARY KEY,
      skill_slug TEXT NOT NULL,
      version INTEGER NOT NULL,
      repo_scope TEXT NOT NULL,
      hit_rate REAL NOT NULL,
      candidate_files_json TEXT NOT NULL CHECK(json_valid(candidate_files_json)),
      actual_files_json TEXT NOT NULL CHECK(json_valid(actual_files_json)),
      commit_sha TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS evolution_runs (
      run_id TEXT PRIMARY KEY,
      skill_slug TEXT NOT NULL,
      repo_scope TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'general',
      level INTEGER NOT NULL,
      autonomous INTEGER NOT NULL DEFAULT 0,
      oracle_passed INTEGER NOT NULL,
      first_pass INTEGER NOT NULL DEFAULT 1,
      human_interventions INTEGER NOT NULL DEFAULT 0,
      rewrite_ratio REAL NOT NULL DEFAULT 0,
      blocker_tag TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_evolution_runs_scope ON evolution_runs(repo_scope, created_at);
  `);
}

const HoldoutSampleInputSchema = z.object({
  sampleId: z.string().min(1).max(128).optional(),
  skillSlug: z.string().min(1).max(64),
  repoScope: z.string().min(1).max(128),
  kind: z.enum(["positive", "negative"]),
  promptText: z.string().min(1).max(8_000),
  expectedTrigger: z.boolean(),
  fixtureFiles: z.record(z.string()).default({}),
  source: z.enum(["holdout", "correction_delta"]).default("holdout"),
});
export type HoldoutSampleInput = z.input<typeof HoldoutSampleInputSchema>;

export interface HoldoutSampleRow {
  readonly sample_id: string;
  readonly skill_slug: string;
  readonly repo_scope: string;
  readonly kind: "positive" | "negative";
  readonly prompt_text: string;
  readonly expected_trigger: number;
  readonly fixture_files_json: string;
  readonly source: "holdout" | "correction_delta";
  readonly created_at: number;
}

export function addHoldoutSample(db: Database, rawInput: HoldoutSampleInput): HoldoutSampleRow {
  ensureEvolutionTables(db);
  const input = HoldoutSampleInputSchema.parse(rawInput);
  const sampleId = input.sampleId ?? `hs_${randomUUID().slice(0, 12)}`;
  const now = Date.now();
  db.run(
    `INSERT INTO evolution_holdout_samples (
       sample_id, skill_slug, repo_scope, kind, prompt_text, expected_trigger, fixture_files_json, source, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(sample_id) DO UPDATE SET
       repo_scope = excluded.repo_scope,
       kind = excluded.kind,
       prompt_text = excluded.prompt_text,
       expected_trigger = excluded.expected_trigger,
       fixture_files_json = excluded.fixture_files_json,
       source = excluded.source`,
    sampleId,
    input.skillSlug,
    input.repoScope,
    input.kind,
    input.promptText,
    input.expectedTrigger ? 1 : 0,
    JSON.stringify(input.fixtureFiles),
    input.source,
    now,
  );
  return db
    .query<HoldoutSampleRow>("SELECT * FROM evolution_holdout_samples WHERE sample_id = ?")
    .get(sampleId)!;
}

export function listHoldoutSamples(db: Database, skillSlug: string): readonly HoldoutSampleRow[] {
  ensureEvolutionTables(db);
  return db
    .query<HoldoutSampleRow>(
      "SELECT * FROM evolution_holdout_samples WHERE skill_slug = ? ORDER BY created_at ASC",
    )
    .all(skillSlug);
}

const STRIPPED_ENV_PATTERNS = [
  /API_KEY$/i,
  /SECRET/i,
  /TOKEN$/i,
  /PASSWORD/i,
  /^HC_SOCKET$/i,
  /^AWS_/i,
  /^ANTHROPIC_/i,
  /^OPENAI_/i,
];

function buildSanitizedEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (STRIPPED_ENV_PATTERNS.some((re) => re.test(k))) continue;
    out[k] = v;
  }
  return out;
}

export interface OracleExecutionResult {
  readonly passed: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function runOracleInIsolation(
  oracleCmd: string,
  fixtureFiles: Readonly<Record<string, string>>,
  options?: { readonly timeoutMs?: number; readonly secrets?: readonly string[] },
): OracleExecutionResult {
  const sandboxDir = mkdtempSync(join(tmpdir(), "herdr-oracle-"));
  const sandboxRoot = resolve(sandboxDir);
  const secrets = options?.secrets ?? [];
  try {
    for (const [relPath, content] of Object.entries(fixtureFiles)) {
      const target = resolve(sandboxRoot, relPath);
      if (target === sandboxRoot || !target.startsWith(sandboxRoot + sep)) {
        throw new Error(`Invalid fixture path: ${relPath}`);
      }
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, content, "utf8");
    }

    const res = spawnSync("/bin/sh", ["-lc", oracleCmd], {
      cwd: sandboxDir,
      env: buildSanitizedEnv(),
      encoding: "utf8",
      timeout: options?.timeoutMs ?? 15_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const exitCode = res.status ?? -1;
    return {
      passed: !res.error && exitCode === 0,
      exitCode,
      stdout: redactText(res.stdout ?? "", secrets),
      stderr: redactText(res.stderr ?? (res.error ? String(res.error) : ""), secrets),
    };
  } finally {
    rmSync(sandboxDir, { recursive: true, force: true });
  }
}

function matchesCandidateTrigger(
  candidate: { readonly repo_scope: string; readonly trigger_keywords: readonly string[] },
  sample: HoldoutSampleRow,
): boolean {
  if (candidate.repo_scope !== "*" && sample.repo_scope !== candidate.repo_scope) {
    return false;
  }
  const promptLower = sample.prompt_text.toLowerCase();
  if (candidate.trigger_keywords.length === 0) {
    return true;
  }
  return candidate.trigger_keywords.some((kw) => promptLower.includes(kw.toLowerCase()));
}

export interface EvaluatorContext {
  readonly db: Database;
  readonly memoryDir: string;
  readonly secrets?: readonly string[];
  readonly timeoutMs?: number;
}

export interface EvaluationReport {
  readonly passed: boolean;
  readonly reason:
    | "passed"
    | "candidate_not_found"
    | "missing_oracle_cmd"
    | "invalid_manifest"
    | "no_positive_samples"
    | "negative_sample_false_positive"
    | "positive_sample_missed"
    | "oracle_failed";
  readonly skillSlug: string;
  readonly version: number;
  readonly positiveTotal: number;
  readonly positivePassed: number;
  readonly negativeTotal: number;
  readonly falsePositives: number;
  readonly passRate: number;
  readonly proposalItemId?: string;
  readonly oracleOutputs: readonly OracleExecutionResult[];
}

export function evaluateCandidate(
  context: EvaluatorContext,
  target: { readonly skillSlug: string; readonly version: number; readonly chatId?: string },
): EvaluationReport {
  ensureEvolutionTables(context.db);
  const reg = context.db
    .query<SkillRegistryRow>("SELECT * FROM skills_registry WHERE skill_slug = ? AND version = ?")
    .get(target.skillSlug, target.version);

  const empty = (reason: EvaluationReport["reason"]): EvaluationReport => ({
    passed: false,
    reason,
    skillSlug: target.skillSlug,
    version: target.version,
    positiveTotal: 0,
    positivePassed: 0,
    negativeTotal: 0,
    falsePositives: 0,
    passRate: 0,
    oracleOutputs: [],
  });

  if (!reg) return empty("candidate_not_found");
  if (!reg.oracle_cmd || reg.oracle_cmd.trim().length === 0) {
    return empty("missing_oracle_cmd");
  }

  const manifestAbs = resolve(context.memoryDir, reg.manifest_path);
  let manifest: CandidateManifest;
  if (!existsSync(manifestAbs)) {
    return empty("invalid_manifest");
  }
  try {
    manifest = CandidateManifestSchema.parse(JSON.parse(readFileSync(manifestAbs, "utf8")));
  } catch {
    return empty("invalid_manifest");
  }
  if (manifest.oracle_cmd.trim().length === 0) {
    return empty("missing_oracle_cmd");
  }

  const samples = listHoldoutSamples(context.db, reg.skill_slug);
  const positives = samples.filter((s) => s.kind === "positive");
  const negatives = samples.filter((s) => s.kind === "negative");
  if (positives.length === 0) {
    return empty("no_positive_samples");
  }

  // 1) Cross-repo / negative false-positive guard
  let falsePositives = 0;
  for (const neg of negatives) {
    if (matchesCandidateTrigger(manifest, neg)) {
      falsePositives += 1;
    }
  }
  if (falsePositives > 0) {
    return {
      passed: false,
      reason: "negative_sample_false_positive",
      skillSlug: reg.skill_slug,
      version: reg.version,
      positiveTotal: positives.length,
      positivePassed: 0,
      negativeTotal: negatives.length,
      falsePositives,
      passRate: 0,
      oracleOutputs: [],
    };
  }

  // 2) Positive trigger & isolated oracle execution
  let positivePassed = 0;
  const oracleOutputs: OracleExecutionResult[] = [];
  for (const pos of positives) {
    if (!matchesCandidateTrigger(manifest, pos)) {
      return {
        passed: false,
        reason: "positive_sample_missed",
        skillSlug: reg.skill_slug,
        version: reg.version,
        positiveTotal: positives.length,
        positivePassed,
        negativeTotal: negatives.length,
        falsePositives: 0,
        passRate: positivePassed / positives.length,
        oracleOutputs,
      };
    }
    const fixtures = z.record(z.string()).catch({}).parse(JSON.parse(pos.fixture_files_json));
    const execRes = runOracleInIsolation(manifest.oracle_cmd, fixtures, {
      timeoutMs: context.timeoutMs,
      secrets: context.secrets,
    });
    oracleOutputs.push(execRes);
    if (!execRes.passed) {
      return {
        passed: false,
        reason: "oracle_failed",
        skillSlug: reg.skill_slug,
        version: reg.version,
        positiveTotal: positives.length,
        positivePassed,
        negativeTotal: negatives.length,
        falsePositives: 0,
        passRate: positivePassed / positives.length,
        oracleOutputs,
      };
    }
    positivePassed += 1;
  }

  const passRate = positivePassed / positives.length;
  const proposalItemId = `prop_${reg.skill_slug}_v${reg.version}_${randomUUID().slice(0, 8)}`;
  const now = Date.now();

  context.db.transaction(() => {
    context.db.run(
      "UPDATE skills_registry SET status = 'shadow' WHERE skill_slug = ? AND version = ?",
      reg.skill_slug,
      reg.version,
    );
    const payload = {
      proposal_id: proposalItemId,
      skill_slug: reg.skill_slug,
      version: reg.version,
      artifact_kind: reg.artifact_kind,
      repo_scope: reg.repo_scope,
      holdout_pass_rate: `${Math.round(passRate * 100)}% (${positivePassed}/${positives.length})`,
      source_episodes: JSON.parse(reg.source_episodes_json),
      summary: manifest.summary,
    };
    context.db.run(
      `INSERT INTO bot_items (item_id, chat_id, kind, status, title, payload_json, mail_state, version, created_at, updated_at)
       VALUES (?, ?, 'skill_proposal', 'needs_you', ?, ?, 'owed', 1, ?, ?)`,
      proposalItemId,
      target.chatId ?? null,
      `成长提案: ${reg.skill_slug} v${reg.version}`,
      JSON.stringify(payload),
      now,
      now,
    );
  }).immediate();

  return {
    passed: true,
    reason: "passed",
    skillSlug: reg.skill_slug,
    version: reg.version,
    positiveTotal: positives.length,
    positivePassed,
    negativeTotal: negatives.length,
    falsePositives: 0,
    passRate,
    proposalItemId,
    oracleOutputs,
  };
}

const ShadowComparisonInputSchema = z.object({
  skillSlug: z.string().min(1).max(64),
  version: z.number().int().positive(),
  repoScope: z.string().min(1).max(128),
  candidatePlanFiles: z.array(z.string().min(1)).readonly(),
  actualCommitFiles: z.array(z.string().min(1)).readonly(),
  commitSha: z.string().max(64).optional(),
});
export type ShadowComparisonInput = z.input<typeof ShadowComparisonInputSchema>;

export interface ShadowComparisonResult {
  readonly shadowId: string;
  readonly hitRate: number;
  readonly averageHitRate: number;
  readonly totalComparisons: number;
}

export function recordShadowComparison(
  db: Database,
  rawInput: ShadowComparisonInput,
): ShadowComparisonResult {
  ensureEvolutionTables(db);
  const input = ShadowComparisonInputSchema.parse(rawInput);
  const candidateSet = new Set(input.candidatePlanFiles);
  const actualSet = new Set(input.actualCommitFiles);
  const unionSize = new Set([...candidateSet, ...actualSet]).size;
  let overlap = 0;
  for (const file of candidateSet) {
    if (actualSet.has(file)) overlap += 1;
  }
  const hitRate = unionSize === 0 ? 1 : overlap / unionSize;
  const shadowId = `shd_${randomUUID().slice(0, 12)}`;

  db.run(
    `INSERT INTO evolution_shadow_runs (
       shadow_id, skill_slug, version, repo_scope, hit_rate, candidate_files_json, actual_files_json, commit_sha, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    shadowId,
    input.skillSlug,
    input.version,
    input.repoScope,
    hitRate,
    JSON.stringify([...input.candidatePlanFiles]),
    JSON.stringify([...input.actualCommitFiles]),
    input.commitSha ?? null,
    Date.now(),
  );

  const agg = db
    .query<{ avg_rate: number; total: number }>(
      "SELECT AVG(hit_rate) AS avg_rate, COUNT(*) AS total FROM evolution_shadow_runs WHERE skill_slug = ? AND version = ? AND repo_scope = ?",
    )
    .get(input.skillSlug, input.version, input.repoScope);

  return {
    shadowId,
    hitRate,
    averageHitRate: agg?.avg_rate ?? hitRate,
    totalComparisons: agg?.total ?? 1,
  };
}
