import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../src/core/db.ts";
import { writeCandidatePackage } from "../../src/evolution/proposer.ts";
import { addHoldoutSample, evaluateCandidate, listHoldoutSamples } from "../../src/evolution/evaluator.ts";
import {
  adoptCandidate,
  approvePromotion,
  extractCorrectionDelta,
  getAutonomyLevel,
} from "../../src/evolution/autonomy.ts";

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

describe("Stage 4: Correction Delta Self-Healing Closed Loop", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it("extracts git diff between bot_commit and final_commit, archives regression sample, demotes L3->L2, and creates v+1 candidate patch", () => {
    const root = mkdtempSync(join(tmpdir(), "herdr-delta-test-"));
    const memoryDir = join(root, "memory");
    const repoDir = join(root, "sample-repo");
    const db = openDatabase(join(root, "botd.sqlite"));
    cleanups.push(() => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    });

    // 1) Prepare a real temporary Git repository with bot_commit -> user-corrected final_commit
    runGit(root, ["init", "-q", repoDir]);
    runGit(repoDir, ["config", "user.name", "Tester"]);
    runGit(repoDir, ["config", "user.email", "tester@localhost"]);
    writeFileSync(
      join(repoDir, "handler.ts"),
      [
        "export function parsePort(raw: string): number {",
        "  return Number(raw);",
        "}",
        "export function isLocal(host: string): boolean {",
        "  return host === 'localhost';",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );
    runGit(repoDir, ["add", "handler.ts"]);
    runGit(repoDir, ["commit", "-q", "-m", "bot: initial implementation"]);
    const botCommit = runGit(repoDir, ["rev-parse", "HEAD"]);

    // User modifies Bot's output to add strict range validation and loopback check
    writeFileSync(
      join(repoDir, "handler.ts"),
      [
        "export function parsePort(raw: string): number {",
        "  const port = Number.parseInt(raw, 10);",
        "  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid port');",
        "  return port;",
        "}",
        "export function isLocal(host: string): boolean {",
        "  return host === '127.0.0.1' || host === 'localhost';",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );
    runGit(repoDir, ["add", "handler.ts"]);
    runGit(repoDir, ["commit", "-q", "-m", "user: enforce port bounds and 127.0.0.1"]);
    const finalCommit = runGit(repoDir, ["rev-parse", "HEAD"]);

    // 2) Bring skill to L3 at v1
    const slug = "port-handler-skill";
    const repoScope = "sample-repo";
    writeCandidatePackage(
      { db, memoryDir },
      {
        skillSlug: slug,
        version: 1,
        artifactKind: "skill",
        repoScope,
        title: "Port handler v1",
        summary: "Generate port parsing helper",
        oracleCmd: "true",
        triggerKeywords: ["port", "handler"],
        sourceEpisodes: ["ep-1", "ep-2"],
      },
    );
    addHoldoutSample(db, {
      sampleId: "pos-port-1",
      skillSlug: slug,
      repoScope,
      kind: "positive",
      promptText: "implement port handler validation",
      expectedTrigger: true,
    });
    expect(evaluateCandidate({ db, memoryDir }, { skillSlug: slug, version: 1 }).passed).toBe(true);
    adoptCandidate({ db, memoryDir }, { skillSlug: slug, version: 1, repoScope });
    db.run("UPDATE autonomy_grants SET consecutive_clean_passes = 3 WHERE skill_slug = ? AND repo_scope = ?", slug, repoScope);
    expect(approvePromotion(db, { skillSlug: slug, repoScope, targetLevel: 3, userApproved: true }).promoted).toBe(true);
    expect(getAutonomyLevel(db, slug, repoScope).level).toBe(3);

    // Reject non-hex commit SHA / git flag injection
    expect(() =>
      extractCorrectionDelta(
        { db, memoryDir },
        { repoDir, botCommit: "--output=/tmp/pwn", finalCommit, skillSlug: slug, repoScope },
      ),
    ).toThrow(/Invalid hexadecimal commit SHA/);

    // 3) Run extractCorrectionDelta
    const delta = extractCorrectionDelta(
      { db, memoryDir },
      {
        repoDir,
        botCommit,
        finalCommit,
        skillSlug: slug,
        repoScope,
        promptText: "implement port handler validation with strict bounds",
      },
    );

    expect(delta.changedFiles).toEqual(["handler.ts"]);
    expect(delta.changedLines).toBeGreaterThanOrEqual(4);
    expect(delta.rewriteRatio).toBeGreaterThan(0.25);
    expect(delta.diffSummary).toContain("Number.parseInt");
    expect(delta.regressionSampleId).toBeTruthy();
    expect(delta.demoted).toBe(true);
    // Sole version v1 rolled back -> demotes to L1 & active_version = 0 (no stale pointer to rolled_back v1)
    expect(getAutonomyLevel(db, slug, repoScope).level).toBe(1);
    expect(getAutonomyLevel(db, slug, repoScope).active_version).toBe(0);

    // Regression sample persisted into holdout set
    const holdouts = listHoldoutSamples(db, slug);
    expect(holdouts.some((s) => s.sample_id === delta.regressionSampleId && s.source === "correction_delta")).toBe(true);

    // Patch candidate v2 generated inside _candidates/
    expect(delta.patchCandidateVersion).toBe(2);
    expect(existsSync(join(memoryDir, "skills", "_candidates", slug, "v2", "manifest.json"))).toBe(true);
    const v2 = db.query<{ status: string }>("SELECT status FROM skills_registry WHERE skill_slug = ? AND version = 2").get(slug);
    expect(v2?.status).toBe("candidate");
  });
});
