import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDatabase } from "../../src/core/db.ts";
import { writeCandidatePackage } from "../../src/evolution/proposer.ts";
import { addHoldoutSample, evaluateCandidate } from "../../src/evolution/evaluator.ts";
import {
  adoptCandidate,
  approvePromotion,
  emergencyFreeze,
  getAutonomyLevel,
  recordSkillRun,
} from "../../src/evolution/autonomy.ts";
import { computeEvolutionStats } from "../../src/evolution/stats.ts";

describe("Stage 4 & 5: Autonomy State Machine (L1->L4) & Coverage Stats", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function setupEnv() {
    const root = mkdtempSync(join(tmpdir(), "herdr-autonomy-test-"));
    const memoryDir = join(root, "memory");
    const db = openDatabase(join(root, "botd.sqlite"));
    cleanups.push(() => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    });
    return { root, memoryDir, db };
  }

  function createShadowCandidate(
    db: ReturnType<typeof openDatabase>,
    memoryDir: string,
    slug: string,
    version: number,
    repoScope: string,
  ) {
    writeCandidatePackage(
      { db, memoryDir },
      {
        skillSlug: slug,
        version,
        artifactKind: "skill",
        repoScope,
        title: `${slug} v${version}`,
        summary: `Verified pattern for ${slug}`,
        oracleCmd: "test -f ok.txt",
        triggerKeywords: ["sqlite", "wal"],
        sourceEpisodes: [`ep-${version}`],
      },
    );
    addHoldoutSample(db, {
      sampleId: `pos-${slug}-${version}`,
      skillSlug: slug,
      repoScope,
      kind: "positive",
      promptText: "fix sqlite wal mode lock",
      expectedTrigger: true,
      fixtureFiles: { "ok.txt": "pass" },
    });
    const evalRes = evaluateCandidate({ db, memoryDir }, { skillSlug: slug, version });
    expect(evalRes.passed).toBe(true);
  }

  it("enforces L1->L2->L3->L4 thresholds and requires explicit user approval for every promotion", () => {
    const { db, memoryDir } = setupEnv();
    const slug = "sqlite-wal-fix";
    const repo = "repo-a";

    // Default unauthorized level is L1
    expect(getAutonomyLevel(db, slug, repo).level).toBe(1);

    // Promote candidate -> shadow -> adopt to L2
    createShadowCandidate(db, memoryDir, slug, 1, repo);
    const adopted = adoptCandidate({ db, memoryDir }, { skillSlug: slug, version: 1, repoScope: repo });
    expect(adopted.level).toBe(2);
    expect(adopted.active_version).toBe(1);
    expect(existsSync(join(memoryDir, "skills", slug, "v1", "manifest.json"))).toBe(true);

    // 2 clean passes is NOT enough for L2 -> L3 (requires >= 3)
    recordSkillRun(db, { skillSlug: slug, repoScope: repo, category: "db", oraclePassed: true, firstPass: true, humanInterventions: 1 });
    recordSkillRun(db, { skillSlug: slug, repoScope: repo, category: "db", oraclePassed: true, firstPass: true, humanInterventions: 1 });
    const tooEarlyL3 = approvePromotion(db, { skillSlug: slug, repoScope: repo, targetLevel: 3, userApproved: true });
    expect(tooEarlyL3.promoted).toBe(false);

    // 3rd clean pass meets threshold, but userApproved=false MUST NOT auto-promote
    recordSkillRun(db, { skillSlug: slug, repoScope: repo, category: "db", oraclePassed: true, firstPass: true, humanInterventions: 1 });
    const noApprovalL3 = approvePromotion(db, { skillSlug: slug, repoScope: repo, targetLevel: 3, userApproved: false });
    expect(noApprovalL3.promoted).toBe(false);
    expect(getAutonomyLevel(db, slug, repo).level).toBe(2);

    // With explicit userApproved=true -> L3!
    const l3 = approvePromotion(db, { skillSlug: slug, repoScope: repo, targetLevel: 3, userApproved: true });
    expect(l3.promoted).toBe(true);
    expect(l3.grant.level).toBe(3);

    // L3 -> L4 requires >= 5 clean passes at L3 with rewriteRatio < 0.10 & user approval
    for (let i = 0; i < 4; i += 1) {
      recordSkillRun(db, {
        skillSlug: slug, repoScope: repo, category: "db", oraclePassed: true,
        firstPass: true, rewriteRatio: 0.03, humanInterventions: 0, autonomous: true,
      });
    }
    expect(approvePromotion(db, { skillSlug: slug, repoScope: repo, targetLevel: 4, userApproved: true }).promoted).toBe(false);

    recordSkillRun(db, {
      skillSlug: slug, repoScope: repo, category: "db", oraclePassed: true,
      firstPass: true, rewriteRatio: 0.05, humanInterventions: 0, autonomous: true,
    });
    expect(approvePromotion(db, { skillSlug: slug, repoScope: repo, targetLevel: 4, userApproved: false }).promoted).toBe(false);

    const l4 = approvePromotion(db, { skillSlug: slug, repoScope: repo, targetLevel: 4, userApproved: true });
    expect(l4.promoted).toBe(true);
    expect(l4.grant.level).toBe(4);
  });

  it("isolates autonomy strictly per (skill_slug, repo_scope) — repo-a L3 never escalates repo-b or wildcard", () => {
    const { db, memoryDir } = setupEnv();
    const slug = "deploy-guard";

    createShadowCandidate(db, memoryDir, slug, 1, "repo-a");
    adoptCandidate({ db, memoryDir }, { skillSlug: slug, version: 1, repoScope: "repo-a" });
    for (let i = 0; i < 3; i += 1) {
      recordSkillRun(db, { skillSlug: slug, repoScope: "repo-a", oraclePassed: true });
    }
    expect(approvePromotion(db, { skillSlug: slug, repoScope: "repo-a", targetLevel: 3, userApproved: true }).promoted).toBe(true);

    expect(getAutonomyLevel(db, slug, "repo-a").level).toBe(3);
    expect(getAutonomyLevel(db, slug, "repo-b").level).toBe(1);
    expect(getAutonomyLevel(db, slug, "*").level).toBe(1);
  });

  it("demotes on any oracle failure and atomically rolls back active_version to the previous valid version", () => {
    const { db, memoryDir } = setupEnv();
    const slug = "api-migration";
    const repo = "repo-core";

    // Adopt v1 -> reach L3 -> adopt v2 -> fail oracle -> demote L3->L2 & rollback v2->v1
    createShadowCandidate(db, memoryDir, slug, 1, repo);
    adoptCandidate({ db, memoryDir }, { skillSlug: slug, version: 1, repoScope: repo });
    for (let i = 0; i < 3; i += 1) {
      recordSkillRun(db, { skillSlug: slug, repoScope: repo, oraclePassed: true });
    }
    approvePromotion(db, { skillSlug: slug, repoScope: repo, targetLevel: 3, userApproved: true });

    createShadowCandidate(db, memoryDir, slug, 2, repo);
    adoptCandidate({ db, memoryDir }, { skillSlug: slug, version: 2, repoScope: repo });
    // Keep at L3 (adopt on existing L3 preserves level >= 2)
    expect(getAutonomyLevel(db, slug, repo).active_version).toBe(2);
    expect(getAutonomyLevel(db, slug, repo).level).toBe(3);

    // One-vote circuit breaker on oracle failure
    const failOutcome = recordSkillRun(db, {
      skillSlug: slug, repoScope: repo, category: "api", oraclePassed: false, blockerTag: "schema_mismatch",
    });
    expect(failOutcome.demoted).toBe(true);
    expect(failOutcome.grant.level).toBe(2);
    expect(failOutcome.grant.active_version).toBe(1);
    expect(failOutcome.grant.rollback_count).toBe(1);

    const v2Row = db.query<{ status: string }>("SELECT status FROM skills_registry WHERE skill_slug = ? AND version = 2").get(slug);
    const v1Row = db.query<{ status: string }>("SELECT status FROM skills_registry WHERE skill_slug = ? AND version = 1").get(slug);
    expect(v2Row?.status).toBe("rolled_back");
    expect(v1Row?.status).toBe("active");

    // Emergency freeze drops straight to L1
    const frozen = emergencyFreeze(db, { skillSlug: slug, repoScope: repo, reason: "policy_violation" });
    expect(frozen.level).toBe(1);

    // Adopt wrote an atomic Git commit inside the isolated memory repo
    const gitLog = spawnSync("git", ["-C", memoryDir, "log", "-1", "--format=%s"], { encoding: "utf8" });
    expect(gitLog.status).toBe(0);
    expect(gitLog.stdout.trim()).toBe(`memory: adopt ${slug} v2`);
  });

  it("rolls back sole version v1 to active_version=0 and L1 when no previous valid version exists", () => {
    const { db, memoryDir } = setupEnv();
    const slug = "sole-v1-skill";
    const repo = "repo-solo";

    createShadowCandidate(db, memoryDir, slug, 1, repo);
    const adopted = adoptCandidate({ db, memoryDir }, { skillSlug: slug, version: 1, repoScope: repo });
    expect(adopted.level).toBe(2);
    expect(adopted.active_version).toBe(1);

    const failed = recordSkillRun(db, {
      skillSlug: slug, repoScope: repo, oraclePassed: false, blockerTag: "sole_version_regression",
    });
    expect(failed.demoted).toBe(true);
    expect(failed.grant.level).toBe(1);
    expect(failed.grant.active_version).toBe(0);
    expect(failed.rolledBackToVersion).toBe(0);

    const v1Row = db.query<{ status: string }>("SELECT status FROM skills_registry WHERE skill_slug = ? AND version = 1").get(slug);
    expect(v1Row?.status).toBe("rolled_back");
  });

  it("computes Stage 5 coverage stats: independent rate, avg human interventions, first-pass rate, and top 5 blockers", () => {
    const { db, memoryDir } = setupEnv();
    const slug = "ci-fixer";
    createShadowCandidate(db, memoryDir, slug, 1, "repo-x");
    adoptCandidate({ db, memoryDir }, { skillSlug: slug, version: 1, repoScope: "repo-x" });

    recordSkillRun(db, { skillSlug: slug, repoScope: "repo-x", category: "tests", oraclePassed: true, firstPass: true, autonomous: true, humanInterventions: 0 });
    recordSkillRun(db, { skillSlug: slug, repoScope: "repo-x", category: "tests", oraclePassed: true, firstPass: true, autonomous: true, humanInterventions: 0 });
    recordSkillRun(db, { skillSlug: slug, repoScope: "repo-x", category: "tests", oraclePassed: true, firstPass: false, autonomous: false, humanInterventions: 2, blockerTag: "flaky_network" });
    recordSkillRun(db, { skillSlug: slug, repoScope: "repo-x", category: "deploy", oraclePassed: false, firstPass: false, autonomous: false, humanInterventions: 2, blockerTag: "flaky_network" });
    recordSkillRun(db, { skillSlug: slug, repoScope: "repo-x", category: "deploy", oraclePassed: false, firstPass: false, autonomous: false, humanInterventions: 1, blockerTag: "missing_env" });

    const stats = computeEvolutionStats(db, { repoScope: "repo-x" });
    expect(stats.totalRuns).toBe(5);
    expect(Math.abs(stats.independentCompletionRate - 2 / 5)).toBeLessThan(1e-4);
    expect(Math.abs(stats.avgHumanInterventions - 1)).toBeLessThan(1e-4);
    expect(Math.abs(stats.firstPassAcceptanceRate - 2 / 5)).toBeLessThan(1e-4);
    expect(stats.topBlockers[0]).toEqual({ tag: "flaky_network", count: 2 });
    expect(stats.topBlockers[1]).toEqual({ tag: "missing_env", count: 1 });
    expect(stats.topBlockers.length).toBeLessThanOrEqual(5);
    expect(stats.byCategory.some((c) => c.category === "tests")).toBe(true);
  });

  it("wires hc-bot stats and hc-bot skill list/adopt/promote CLI commands cleanly", () => {
    const root = mkdtempSync(join(tmpdir(), "herdr-cli-evo-"));
    const configDir = join(root, "config");
    const stateDir = join(root, "state");
    const env = { ...process.env, HERDR_BOT_CONFIG_DIR: configDir, HERDR_BOT_STATE_DIR: stateDir };
    const cliPath = resolve(import.meta.dir, "../../bin/hc-bot.ts");
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const runCli = (args: string[]) =>
      spawnSync(process.execPath, ["run", cliPath, ...args], { env, encoding: "utf8", timeout: 10_000 });

    // Seed a shadow candidate directly in isolated DB
    const statsEmpty = runCli(["stats"]);
    expect(statsEmpty.status).toBe(0);
    expect((JSON.parse(statsEmpty.stdout) as { totalRuns: number }).totalRuns).toBe(0);

    const db = openDatabase(join(stateDir, "botd.sqlite"));
    const memoryDir = join(configDir, "memory");
    createShadowCandidate(db, memoryDir, "cli-skill", 1, "repo-cli");
    db.close();

    const listed = runCli(["skill", "list"]);
    expect(listed.status).toBe(0);
    expect((JSON.parse(listed.stdout) as { skills: Array<{ skill_slug: string }> }).skills[0]?.skill_slug).toBe("cli-skill");

    const adopted = runCli(["skill", "adopt", "cli-skill", "1", "--repo", "repo-cli"]);
    expect(adopted.status).toBe(0);
    expect((JSON.parse(adopted.stdout) as { grant: { level: number } }).grant.level).toBe(2);
  });
});
