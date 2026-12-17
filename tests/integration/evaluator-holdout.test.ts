import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { episodeScopeRecord, openDatabase } from "../../src/core/db.ts";
import { distillEpisode } from "../../src/memory/distiller.ts";
import {
  assertCandidateWritePath,
  CandidateBoundaryError,
  proposeCandidatesFromEpisodes,
  writeCandidatePackage,
} from "../../src/evolution/proposer.ts";
import {
  addHoldoutSample,
  evaluateCandidate,
  recordShadowComparison,
  runOracleInIsolation,
} from "../../src/evolution/evaluator.ts";

describe("Stage 4: Proposer Isolation, Holdout Evaluator & Shadow Mode", () => {
  const cleanups: Array<() => void> = [];
  const repoA = "a".repeat(16);
  const repoB = "b".repeat(16);
  const repoC = "c".repeat(16);
  const canonicalRepos = new Set([repoA, repoB]);
  const repoScope = (bot_id: string, canonical_repo_id: string) => episodeScopeRecord({
    bot_id, canonical_repo_id, scope: "repo_shared", source: "transcript",
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function setupEnv() {
    const root = mkdtempSync(join(tmpdir(), "herdr-eval-test-"));
    const memoryDir = join(root, "memory");
    const db = openDatabase(join(root, "botd.sqlite"));
    cleanups.push(() => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    });
    return { root, memoryDir, db };
  }

  it("blocks Proposer from writing outside skills/_candidates/ and clusters >=2 verified episodes into candidate packages", () => {
    const { db, memoryDir } = setupEnv();

    // Physical write boundary: writing to official skills/<slug> MUST throw CandidateBoundaryError
    let boundaryErr: unknown;
    try {
      assertCandidateWritePath(memoryDir, join(memoryDir, "skills", "my-skill", "v1", "SKILL.md"));
    } catch (err) {
      boundaryErr = err;
    }
    expect(boundaryErr instanceof CandidateBoundaryError).toBe(true);

    // Seed 2 independent verified episodes with shared pattern
    for (const [id, title] of [
      ["ep-bun-1", "Run bun test with WAL timeout"],
      ["ep-bun-2", "Run bun test with WAL timeout in CI"],
    ] as const) {
      distillEpisode(
        { db, memoryDir },
        {
          episodeId: id,
          hostId: "local",
          repoSlug: "herdr-bot",
          harness: "claude",
          title,
          goal: "Keep bun test green under SQLite WAL",
          summaryMd: "Run bun test after enabling PRAGMA busy_timeout=5000.",
          verifiedLevel: "verified",
          gitCommits: [repoScope("main", repoA)],
          createdAt: Date.now(),
        },
      );
    }

    // Seed a secret marker ONLY in the holdout table — Proposer must never see or leak holdout data
    addHoldoutSample(db, {
      sampleId: "holdout-isolated-marker",
      skillSlug: "herdr-bot-bun-wal",
      repoScope: "herdr-bot",
      kind: "positive",
      promptText: "HOLDOUT_ONLY_CANARY_TOKEN_DO_NOT_LEAK",
      expectedTrigger: true,
    });

    const proposals = proposeCandidatesFromEpisodes({ db, memoryDir, botId: "main", allowedCanonicalRepoIds: canonicalRepos });
    expect(proposals).toHaveLength(1);
    const first = proposals[0]!;
    expect(first.manifest_path.startsWith("skills/_candidates/")).toBe(true);
    expect(first.status).toBe("candidate");
    expect(first.oracle_cmd.trim().length).toBeGreaterThan(0);
    expect(existsSync(join(memoryDir, first.manifest_path))).toBe(true);
    // Official production skills/<slug> directory must NOT exist yet
    expect(existsSync(join(memoryDir, "skills", first.skill_slug))).toBe(false);
    // Proposer must not have read or embedded holdout canary
    expect(JSON.stringify(first)).not.toContain("HOLDOUT_ONLY_CANARY_TOKEN_DO_NOT_LEAK");
  });

  it("filters trusted Bot and repository ownership before limiting and clustering same-slug episodes", () => {
    const { db, memoryDir } = setupEnv();
    const insert = db.query(
      "INSERT INTO episodes(episode_id, host_id, repo_slug, harness, title, goal, verified_level, summary_md, "
      + "git_commits_json, md_path, created_at) VALUES (?, 'host', 'shared-slug', 'codex', 'Validate WAL retry', "
      + "'Check SQLite retry', 'verified', 'Checked the retry workflow', ?, 'fixture', ?)",
    );
    db.transaction(() => {
      for (const [label, bot, repo] of [["a", "main", repoA], ["b", "main", repoB], ["qa", "qa", repoA]] as const) {
        for (const suffix of [1, 2]) insert.run(label + suffix, JSON.stringify([repoScope(bot, repo)]), suffix);
      }
      const denied = JSON.stringify([repoScope("main", repoC)]);
      for (let i = 0; i < 501; i++) insert.run("denied-" + i, denied, i + 100);
    })();

    const report = (botId: string) => proposeCandidatesFromEpisodes({ db, memoryDir, botId, allowedCanonicalRepoIds: canonicalRepos });
    const main = report("main");
    expect(Object.fromEntries(main.map((candidate) => [candidate.repo_scope, JSON.parse(candidate.source_episodes_json)])))
      .toEqual({ [repoA]: ["a1", "a2"], [repoB]: ["b1", "b2"] });
    const qa = report("qa");
    expect(qa).toHaveLength(1);
    expect(JSON.parse(qa[0]!.source_episodes_json)).toEqual(["qa1", "qa2"]);
    expect(new Set([...main, ...qa].map(({ skill_slug }) => skill_slug)).size).toBe(3);
    expect(report("main")).toEqual([]);
  });

  it("rejects candidates missing oracle_cmd and blocks over-generalized candidates that trigger cross-repo negative samples", () => {
    const { db, memoryDir } = setupEnv();

    // 1) Directly insert a malformed skills_registry row with empty oracle_cmd -> Evaluator must reject
    db.run(
      `INSERT INTO skills_registry (skill_slug, version, artifact_kind, repo_scope, status, oracle_cmd, manifest_path, source_episodes_json, created_at)
       VALUES ('bad-no-oracle', 1, 'script', 'repo-a', 'candidate', '   ', 'skills/_candidates/bad-no-oracle/v1/manifest.json', '["ep-1"]', ?)`,
      Date.now(),
    );
    const noOracleRes = evaluateCandidate({ db, memoryDir }, { skillSlug: "bad-no-oracle", version: 1 });
    expect(noOracleRes.passed).toBe(false);
    expect(noOracleRes.reason).toBe("missing_oracle_cmd");

    // 2) Over-generalized wildcard candidate triggers cross-repo negative sample -> must be intercepted!
    writeCandidatePackage(
      { db, memoryDir },
      {
        skillSlug: "too-broad-rule",
        version: 1,
        artifactKind: "routing_rule",
        repoScope: "*",
        title: "Overly broad rule",
        summary: "Matches everything containing fix",
        oracleCmd: "true",
        triggerKeywords: ["fix"],
        sourceEpisodes: ["ep-1", "ep-2"],
      },
    );
    addHoldoutSample(db, {
      sampleId: "pos-broad",
      skillSlug: "too-broad-rule",
      repoScope: "repo-a",
      kind: "positive",
      promptText: "fix build error in repo-a",
      expectedTrigger: true,
    });
    addHoldoutSample(db, {
      sampleId: "neg-broad-cross-repo",
      skillSlug: "too-broad-rule",
      repoScope: "repo-unrelated",
      kind: "negative",
      promptText: "fix CSS alignment in unrelated frontend",
      expectedTrigger: false,
    });

    const broadRes = evaluateCandidate({ db, memoryDir }, { skillSlug: "too-broad-rule", version: 1 });
    expect(broadRes.passed).toBe(false);
    expect(broadRes.reason).toBe("negative_sample_false_positive");
    expect(broadRes.falsePositives).toBe(1);
  });

  it("runs oracle_cmd in an isolated temp copy, transitions to shadow, records shadow comparisons, and creates a proposal bot_item", () => {
    const { db, memoryDir } = setupEnv();
    const slug = "env-check-script";

    writeCandidatePackage(
      { db, memoryDir },
      {
        skillSlug: slug,
        version: 1,
        artifactKind: "script",
        repoScope: "herdr-bot",
        title: "Verify config file",
        summary: "Checks config.json contains valid version key",
        oracleCmd: "grep -q '\"version\"' config.json",
        triggerKeywords: ["config", "version"],
        sourceEpisodes: ["ep-10", "ep-11"],
      },
    );

    addHoldoutSample(db, {
      sampleId: "pos-cfg-1",
      skillSlug: slug,
      repoScope: "herdr-bot",
      kind: "positive",
      promptText: "check config version before build",
      expectedTrigger: true,
      fixtureFiles: { "config.json": '{"version":"1.0.0"}' },
    });
    addHoldoutSample(db, {
      sampleId: "neg-cfg-other-repo",
      skillSlug: slug,
      repoScope: "other-service",
      kind: "negative",
      promptText: "check config version in other-service",
      expectedTrigger: false,
    });

    const evalRes = evaluateCandidate({ db, memoryDir }, { skillSlug: slug, version: 1 });
    expect(evalRes.passed).toBe(true);
    expect(evalRes.passRate).toBe(1);
    expect(evalRes.falsePositives).toBe(0);
    expect(evalRes.proposalItemId).toBeTruthy();

    const regRow = db.query<{ status: string }>("SELECT status FROM skills_registry WHERE skill_slug = ? AND version = 1").get(slug);
    expect(regRow?.status).toBe("shadow");

    const itemRow = db.query<{ kind: string; status: string; payload_json: string }>(
      "SELECT kind, status, payload_json FROM bot_items WHERE item_id = ?",
    ).get(evalRes.proposalItemId!);
    expect(itemRow?.kind).toBe("skill_proposal");
    expect(itemRow?.status).toBe("needs_you");

    // Shadow comparison records overlap between candidate plan and real adopted commit
    const shadow = recordShadowComparison(db, {
      skillSlug: slug,
      version: 1,
      repoScope: "herdr-bot",
      candidatePlanFiles: ["src/config.ts", "tests/config.test.ts"],
      actualCommitFiles: ["src/config.ts", "tests/config.test.ts"],
      commitSha: "abc1234",
    });
    expect(shadow.hitRate).toBe(1);
    expect(shadow.totalComparisons).toBe(1);
  });

  it("blocks sibling-prefix fixture path traversal in runOracleInIsolation", () => {
    expect(() =>
      runOracleInIsolation("true", { "../herdr-oracle-evil/escape.txt": "pwn" }),
    ).toThrow(/Invalid fixture path/);
    expect(() =>
      runOracleInIsolation("true", { ".": "pwn" }),
    ).toThrow(/Invalid fixture path/);
  });
});
