import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../src/core/db.ts";
import { writeCandidatePackage } from "../../src/evolution/proposer.ts";
import { addHoldoutSample, evaluateCandidate } from "../../src/evolution/evaluator.ts";
import {
  adoptCandidate,
  approvePromotion,
  getAutonomyLevel,
  recordSkillRun,
} from "../../src/evolution/autonomy.ts";
import { executeDomainTask } from "../../src/evolution/l4-runner.ts";
import { routeAutonomousIntent } from "../../src/chat/brain-router.ts";

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

describe("Stage 4 & 5: L2/L3/L4 End-to-End Autonomous Delivery, Undo & Circuit Breaker", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function setupRepoAndDb() {
    const root = mkdtempSync(join(tmpdir(), "herdr-l4-e2e-"));
    const memoryDir = join(root, "memory");
    const stateDir = join(root, "state");
    const worktreesDir = join(root, "worktrees");
    const repoDir = join(root, "demo-service");
    const db = openDatabase(join(root, "botd.sqlite"));

    runGit(root, ["init", "-q", repoDir]);
    runGit(repoDir, ["config", "user.name", "Herdr Test"]);
    runGit(repoDir, ["config", "user.email", "test@localhost"]);
    writeFileSync(join(repoDir, "app.ts"), "export const version = 1;\n", "utf8");
    runGit(repoDir, ["add", "app.ts"]);
    runGit(repoDir, ["commit", "-q", "-m", "chore: initial commit"]);

    cleanups.push(() => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    });

    return { root, memoryDir, stateDir, worktreesDir, repoDir, db };
  }

  function seedShadowVersion(
    db: ReturnType<typeof openDatabase>,
    memoryDir: string,
    slug: string,
    version: number,
    repoScope: string,
    oracleCmd: string,
  ) {
    writeCandidatePackage(
      { db, memoryDir },
      {
        skillSlug: slug,
        version,
        artifactKind: "skill",
        repoScope,
        title: `Add healthcheck endpoint v${version}`,
        summary: "Adds /health handler and verifies with oracle",
        oracleCmd,
        triggerKeywords: ["healthcheck", "endpoint"],
        sourceEpisodes: [`ep-hc-${version}`],
      },
    );
    addHoldoutSample(db, {
      sampleId: `pos-${slug}-${version}`,
      skillSlug: slug,
      repoScope,
      kind: "positive",
      promptText: "add healthcheck endpoint to demo-service",
      expectedTrigger: true,
      fixtureFiles: { "health.ts": "export const ok = true;\n" },
    });
    const evalRes = evaluateCandidate({ db, memoryDir }, { skillSlug: slug, version });
    expect(evalRes.passed).toBe(true);
  }

  it("walks full L1->L2(plan)->L3(merge gate)->L4(autonomous delivery + real undo script) and trips circuit breaker on oracle failure", async () => {
    const { db, memoryDir, stateDir, worktreesDir, repoDir } = setupRepoAndDb();
    const slug = "add-healthcheck";
    const repoScope = "demo-service";

    // Seed v1 (reliable fallback) and v2 (to test atomic rollback v2->v1 later)
    seedShadowVersion(db, memoryDir, slug, 1, repoScope, "grep -q 'ok = true' health.ts");
    adoptCandidate({ db, memoryDir }, { skillSlug: slug, version: 1, repoScope });
    expect(getAutonomyLevel(db, slug, repoScope).level).toBe(2);

    // 1) Brain router matches active skill at L2 -> plan card mode
    const routeL2 = await routeAutonomousIntent(
      { db, memoryDir, stateDir, worktreesDir },
      { userText: "please add healthcheck endpoint", repoScope },
    );
    expect(routeL2.matched).toBe(true);
    expect(routeL2.autonomyLevel).toBe(2);
    expect(routeL2.action).toBe("propose_plan_card");

    // L2 executeDomainTask emits plan approval card without mutating repo
    const l2Res = await executeDomainTask(
      { db, memoryDir, stateDir, worktreesDir },
      { skillSlug: slug, repoScope, repoPath: repoDir, taskPrompt: "add healthcheck endpoint" },
    );
    expect(l2Res.status).toBe("plan_needs_approval");
    expect(l2Res.level).toBe(2);
    expect(l2Res.itemId).toBeTruthy();

    // 2) Promote L2 -> L3 (3 consecutive clean passes + explicit user approval)
    for (let i = 0; i < 3; i += 1) {
      recordSkillRun(db, { skillSlug: slug, repoScope, oraclePassed: true, firstPass: true, rewriteRatio: 0.02 });
    }
    expect(approvePromotion(db, { skillSlug: slug, repoScope, targetLevel: 3, userApproved: true }).promoted).toBe(true);
    expect(getAutonomyLevel(db, slug, repoScope).level).toBe(3);

    // L3 executes in isolated worktree, passes oracle, and stops at Needs You merge gate
    const l3Res = await executeDomainTask(
      { db, memoryDir, stateDir, worktreesDir },
      {
        skillSlug: slug,
        repoScope,
        repoPath: repoDir,
        taskPrompt: "add healthcheck endpoint",
        implementer: ({ worktreePath }) => {
          writeFileSync(join(worktreePath, "health.ts"), "export const ok = true;\n", "utf8");
          return { commitMessage: "feat: add healthcheck (L3)" };
        },
      },
    );
    expect(l3Res.status).toBe("needs_you_merge_gate");
    expect(l3Res.level).toBe(3);
    expect(l3Res.branch?.startsWith("bot/")).toBe(true);
    expect(l3Res.changedFiles).toContain("health.ts");
    const l3Item = db.query<{ kind: string; status: string }>("SELECT kind, status FROM bot_items WHERE item_id = ?").get(l3Res.itemId!);
    expect(l3Item).toEqual({ kind: "approval", status: "needs_you" });
    // Main repo working tree stays untouched
    expect(existsSync(join(repoDir, "health.ts"))).toBe(false);

    // 3) Promote L3 -> L4 (5 clean passes with rewriteRatio < 10% + explicit user approval)
    for (let i = 0; i < 5; i += 1) {
      recordSkillRun(db, {
        skillSlug: slug, repoScope, oraclePassed: true, firstPass: true,
        rewriteRatio: 0.04, autonomous: true, humanInterventions: 0,
      });
    }
    expect(approvePromotion(db, { skillSlug: slug, repoScope, targetLevel: 4, userApproved: true }).promoted).toBe(true);
    expect(getAutonomyLevel(db, slug, repoScope).level).toBe(4);

    // Adopt v2 while keeping L4 so we have v1 archived as rollback target
    seedShadowVersion(db, memoryDir, slug, 2, repoScope, "grep -q 'ok = true' health.ts");
    adoptCandidate({ db, memoryDir }, { skillSlug: slug, version: 2, repoScope });
    expect(getAutonomyLevel(db, slug, repoScope).level).toBe(4);
    expect(getAutonomyLevel(db, slug, repoScope).active_version).toBe(2);

    // L4 autonomous zero-intervention closed loop!
    const l4Res = await executeDomainTask(
      { db, memoryDir, stateDir, worktreesDir },
      {
        skillSlug: slug,
        repoScope,
        repoPath: repoDir,
        taskPrompt: "add healthcheck endpoint autonomously",
        implementer: ({ worktreePath }) => {
          writeFileSync(join(worktreePath, "health.ts"), "export const ok = true;\n", "utf8");
          return { commitMessage: "feat: autonomous healthcheck delivery" };
        },
      },
    );
    expect(l4Res.status).toBe("delivered");
    expect(l4Res.level).toBe(4);
    expect(l4Res.branch?.startsWith("bot/")).toBe(true);
    expect(l4Res.commitSha?.length).toBeGreaterThanOrEqual(7);
    expect(l4Res.changedFiles).toEqual(["health.ts"]);
    expect(l4Res.undoScriptPath).toBeTruthy();
    expect(statSync(l4Res.undoScriptPath!).mode & 0o777).toBe(0o700);
    expect(l4Res.reportMd).toContain(l4Res.branch!);

    // Verify branch exists before running undo script, then REALLY EXECUTE undo-<run_id>.sh!
    expect(runGit(repoDir, ["branch", "--list", l4Res.branch!])).toContain(l4Res.branch!);
    const undoExec = spawnSync("/bin/sh", [l4Res.undoScriptPath!], { encoding: "utf8", timeout: 10_000 });
    expect(undoExec.status).toBe(0);
    expect(existsSync(l4Res.worktreePath!)).toBe(false);
    expect(runGit(repoDir, ["branch", "--list", l4Res.branch!])).toBe("");

    // 4) Simulate oracle_cmd failure at L4 -> immediate one-vote circuit breaker L4->L3 & rollback v2->v1
    const failRes = await executeDomainTask(
      { db, memoryDir, stateDir, worktreesDir },
      {
        skillSlug: slug,
        repoScope,
        repoPath: repoDir,
        taskPrompt: "broken implementation failing oracle",
        implementer: ({ worktreePath }) => {
          writeFileSync(join(worktreePath, "health.ts"), "export const ok = false;\n", "utf8");
          return { commitMessage: "feat: broken healthcheck" };
        },
      },
    );
    expect(failRes.status).toBe("rolled_back");
    expect(failRes.demoted).toBe(true);
    expect(failRes.level).toBe(3);
    expect(failRes.activeVersion).toBe(1);
    expect(getAutonomyLevel(db, slug, repoScope).level).toBe(3);
    expect(getAutonomyLevel(db, slug, repoScope).active_version).toBe(1);
    // Dirty failed branch & worktree must be cleaned up
    expect(runGit(repoDir, ["branch", "--list", failRes.branch!])).toBe("");
    expect(existsSync(failRes.worktreePath!)).toBe(false);
    expect(readFileSync(join(repoDir, "app.ts"), "utf8")).toContain("version = 1");
  });
});
