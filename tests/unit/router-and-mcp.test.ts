import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  buildRoutingDecisionCard,
  routeAutonomousIntent,
  type AutonomousRoutingDecision,
} from "../../src/chat/brain-router.ts";
import { openDatabase } from "../../src/core/db.ts";
import { canonicalRepoId } from "../../src/core/repo-id.ts";
import { adoptCandidate, approvePromotion, recordSkillRun } from "../../src/evolution/autonomy.ts";
import { ensureEvolutionTables } from "../../src/evolution/evaluator.ts";
import { repoKnowledgePath } from "../../src/memory/compiler.ts";
import { createMcpServer } from "../../src/memory/mcp-server.ts";

describe("In-Process Coverage: MemoryMcpService/createMcpServer & brain-router", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it("covers MCP tools/list, record_lesson, memory_search, repo_pitfalls (cwd & unscoped), and error branches", () => {
    const root = mkdtempSync(join(tmpdir(), "herdr-mcp-unit-"));
    dirs.push(root);
    const memoryDir = join(root, "memory");
    const repo = join(root, "demo-repo");
    mkdirSync(repo);
    const repoId = canonicalRepoId(repo);
    mkdirSync(join(memoryDir, "knowledge"), { recursive: true });
    writeFileSync(join(memoryDir, "USER.md"), "Always use WAL mode.\n", "utf8");
    writeFileSync(join(memoryDir, repoKnowledgePath(repoId)), "Demo repo architecture notes.\n", "utf8");

    const db = openDatabase(join(root, "bot.db"), { recoverRunning: false });
    const input = new PassThrough();
    const output = new PassThrough();
    const frames: Array<Record<string, unknown>> = [];
    let outBuf = "";
    output.on("data", (chunk: Buffer) => {
      outBuf += chunk.toString("utf8");
      for (let nl = outBuf.indexOf("\n"); nl !== -1; nl = outBuf.indexOf("\n")) {
        const line = outBuf.slice(0, nl).trim();
        outBuf = outBuf.slice(nl + 1);
        if (line) frames.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const server = createMcpServer({ db, memoryDir, secrets: ["TOP_SECRET_999"], input, output });
    server.start();
    const send = (p: unknown) => input.write(`${typeof p === "string" ? p : JSON.stringify(p)}\n`);

    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "ping" });
    send({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    send({
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: {
        name: "record_lesson",
        arguments: {
          title: "SQLite WAL", goal: "Avoid lock", summary_md: "Use WAL not TOP_SECRET_999",
          pitfalls_md: "Avoid DELETE journal", verified_level: "pitfall", repo_slug: "demo-repo",
          canonical_repo_id: repoId, user_corrections: ["Never skip busy_timeout"],
        },
      },
    });
    send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "memory_search", arguments: { query: "SQLite WAL", canonical_repo_id: repoId } } });
    send({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "repo_pitfalls", arguments: { cwd: repo } } });
    send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "repo_pitfalls", arguments: {} } });
    send({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "no_such_tool", arguments: {} } });
    send({ jsonrpc: "2.0", id: 9, method: "unknown/method" });
    send({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "record_lesson", arguments: { title: "" } } });
    send("{bad json");
    send({ jsonrpc: "1.0", id: 11, method: "ping" });
    server.stop();
    db.close();

    const byId = (id: number) => frames.find((f) => f.id === id);
    expect((byId(1)?.result as { serverInfo?: { name?: string } })?.serverInfo?.name).toBe("herdr-bot-mcp");
    expect(byId(2)?.result).toEqual({});
    expect((byId(3)?.result as { tools: { name: string }[] }).tools.map(({ name }) => name).sort()).toEqual([
      "board_upsert_item", "memory_search", "record_lesson", "repo_pitfalls",
      "run_cancel", "run_dispatch", "run_status", "worker_dispatch", "worker_status", "worker_stop",
    ]);
    const searchRes = (byId(5)?.result as { structuredContent: { episodes: Array<{ summary_md: string }>; user_preferences: string } }).structuredContent;
    expect(searchRes.episodes[0]?.summary_md).toBe("Use WAL not [REDACTED]");
    expect(searchRes.user_preferences).toContain("WAL");
    const cwdPitfalls = (byId(6)?.result as { structuredContent: { repo_slug: string; knowledge_md: string; user_corrections: string[] } }).structuredContent;
    expect(cwdPitfalls.repo_slug).toBe("demo-repo");
    expect(cwdPitfalls.knowledge_md).toContain("Demo repo");
    expect(cwdPitfalls.user_corrections).toContain("Never skip busy_timeout");
    const allPitfalls = (byId(7)?.result as { structuredContent: { repo_slug: string | null; pitfalls: unknown[] } }).structuredContent;
    expect(allPitfalls.repo_slug).toBeNull();
    expect(allPitfalls.pitfalls.length).toBeGreaterThanOrEqual(1);
    expect((byId(8)?.error as { code: number }).code).toBe(-32601);
    expect((byId(9)?.error as { code: number }).code).toBe(-32601);
    expect((byId(10)?.error as { code: number }).code).toBe(-32602);
    expect(frames.some((f) => (f.error as { code?: number } | undefined)?.code === -32700)).toBe(true);
    expect(frames.some((f) => (f.error as { code?: number } | undefined)?.code === -32600)).toBe(true);
  });

  it("covers routeAutonomousIntent (unmatched observe_only & autoExecute) and buildRoutingDecisionCard L1-L4", async () => {
    const root = mkdtempSync(join(tmpdir(), "herdr-router-unit-"));
    dirs.push(root);
    const memoryDir = join(root, "memory");
    const stateDir = join(root, "state");
    const db = openDatabase(join(root, "bot.db"), { recoverRunning: false });
    ensureEvolutionTables(db);

    const candDir = join(memoryDir, "skills", "_candidates", "fix-lint", "v1");
    mkdirSync(candDir, { recursive: true });
    writeFileSync(join(candDir, "manifest.json"), JSON.stringify({
      skill_slug: "fix-lint", version: 1, artifact_kind: "skill", repo_scope: "demo-repo",
      title: "Fix Lint", summary: "Run lint autofix",
      trigger_keywords: ["lint", "eslint"], oracle_cmd: "echo ok",
      source_episodes: ["ep1"], created_at: Date.now(),
    }), "utf8");
    db.run(
      `INSERT INTO skills_registry (skill_slug, version, artifact_kind, repo_scope, status, manifest_path, oracle_cmd, source_episodes_json, created_at)
       VALUES (?, ?, ?, ?, 'shadow', ?, ?, ?, ?)`,
      "fix-lint", 1, "skill", "demo-repo", "skills/_candidates/fix-lint/v1/manifest.json", "echo ok", '["ep1"]', Date.now(),
    );
    adoptCandidate({ db, memoryDir }, { skillSlug: "fix-lint", version: 1, repoScope: "demo-repo" });

    const ctx = { db, memoryDir, stateDir };
    const unmatched = await routeAutonomousIntent(ctx, { userText: "unrelated weather question", repoScope: "demo-repo" });
    expect(unmatched.matched).toBe(false);
    expect(unmatched.action).toBe("observe_only");
    expect(buildRoutingDecisionCard(unmatched).status).toBe("idle");

    const l2Exec = await routeAutonomousIntent(ctx, {
      userText: "please fix lint errors", repoScope: "demo-repo", repoPath: root, autoExecute: true,
    });
    expect(l2Exec.action).toBe("propose_plan_card");
    expect(l2Exec.execution?.status).toBe("plan_needs_approval");
    const l2Card = buildRoutingDecisionCard(l2Exec);
    expect(l2Card.needs_you).toBe(true);
    expect(l2Card.choices).toEqual(["确认派发", "暂缓"]);

    for (let i = 0; i < 3; i += 1) recordSkillRun(db, { skillSlug: "fix-lint", repoScope: "demo-repo", oraclePassed: true });
    approvePromotion(db, { skillSlug: "fix-lint", repoScope: "demo-repo", targetLevel: 3, userApproved: true });
    const l3Decision = await routeAutonomousIntent(ctx, { userText: "run eslint autofix", repoScope: "demo-repo" });
    expect(l3Decision.action).toBe("supervised_execute_merge_gate");
    expect(buildRoutingDecisionCard(l3Decision).choices).toEqual(["合并交付", "暂缓"]);

    const l4Decision: AutonomousRoutingDecision = {
      ...l3Decision, autonomyLevel: 4, action: "autonomous_deliver",
      execution: { runId: "run_l4", level: 4, activeVersion: 1, demoted: false, status: "delivered", branch: "bot/run_l4", reportMd: "Delivered" },
    };
    const l4Card = buildRoutingDecisionCard(l4Decision);
    expect(l4Card.status).toBe("done");
    expect(l4Card.needs_you).toBe(false);
    expect(l4Card.choices).toBeUndefined();
    db.close();
  });
});
