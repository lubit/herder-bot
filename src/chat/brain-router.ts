import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getAutonomyLevel } from "../evolution/autonomy.ts";
import {
  executeDomainTask,
  type DomainTaskContext,
  type DomainTaskInput,
  type DomainTaskResult,
} from "../evolution/l4-runner.ts";
import {
  CandidateManifestSchema,
  type ArtifactKind,
  type SkillRegistryRow,
} from "../evolution/proposer.ts";
import { searchMemory, type MemoryHit } from "../memory/search.ts";

export type RoutingAction =
  | "observe_only"
  | "propose_plan_card"
  | "supervised_execute_merge_gate"
  | "autonomous_deliver";

export interface AutonomousRoutingDecision {
  readonly matched: boolean;
  readonly repoScope: string;
  readonly skillSlug?: string;
  readonly version?: number;
  readonly artifactKind?: ArtifactKind;
  readonly oracleCmd?: string;
  readonly autonomyLevel: 1 | 2 | 3 | 4;
  readonly action: RoutingAction;
  readonly matchedKeywords: readonly string[];
  readonly recalledMemories: readonly MemoryHit[];
  readonly execution?: DomainTaskResult;
}

export interface RouteIntentInput {
  readonly userText: string;
  readonly repoScope: string;
  readonly repoPath?: string;
  readonly chatId?: string;
  readonly autoExecute?: boolean;
  readonly implementer?: DomainTaskInput["implementer"];
  readonly implementerCmd?: string;
}

function readTriggerKeywords(memoryDir: string, manifestPath: string): readonly string[] {
  const abs = resolve(memoryDir, manifestPath);
  if (!existsSync(abs)) return [];
  try {
    return CandidateManifestSchema.parse(JSON.parse(readFileSync(abs, "utf8"))).trigger_keywords;
  } catch {
    return [];
  }
}

function mapLevelToAction(level: 1 | 2 | 3 | 4): RoutingAction {
  if (level === 4) return "autonomous_deliver";
  if (level === 3) return "supervised_execute_merge_gate";
  if (level === 2) return "propose_plan_card";
  return "observe_only";
}

function findBestActiveSkill(
  db: Database,
  memoryDir: string,
  userText: string,
  repoScope: string,
): { readonly skill: SkillRegistryRow; readonly matchedKeywords: readonly string[] } | null {
  const activeSkills = db
    .query<SkillRegistryRow>(
      `SELECT * FROM skills_registry
       WHERE status = 'active' AND (repo_scope = ? OR repo_scope = '*')
       ORDER BY CASE WHEN repo_scope = ? THEN 0 ELSE 1 END, version DESC`,
    )
    .all(repoScope, repoScope);

  const lower = userText.toLowerCase();
  let best: { readonly skill: SkillRegistryRow; readonly matchedKeywords: readonly string[]; readonly score: number } | null = null;

  for (const skill of activeSkills) {
    const keywords = readTriggerKeywords(memoryDir, skill.manifest_path);
    const hits = keywords.filter((kw) => lower.includes(kw.toLowerCase()));
    if (hits.length === 0) continue;
    const repoBonus = skill.repo_scope === repoScope ? 2 : 0;
    const score = hits.length + repoBonus;
    if (!best || score > best.score) {
      best = { skill, matchedKeywords: hits, score };
    }
  }

  return best ? { skill: best.skill, matchedKeywords: best.matchedKeywords } : null;
}

/**
 * Matches an incoming user request against recalled FTS5 memories and active skills,
 * determines the L1-L4 governance action, and optionally dispatches `executeDomainTask`.
 */
export async function routeAutonomousIntent(
  context: DomainTaskContext,
  input: RouteIntentInput,
): Promise<AutonomousRoutingDecision> {
  const recalledMemories = searchMemory(context.db, {
    query: input.userText,
    repoSlug: input.repoScope,
    limit: 5,
  });

  const match = findBestActiveSkill(context.db, context.memoryDir, input.userText, input.repoScope);
  if (!match) {
    return {
      matched: false,
      repoScope: input.repoScope,
      autonomyLevel: 1,
      action: "observe_only",
      matchedKeywords: [],
      recalledMemories,
    };
  }

  const grant = getAutonomyLevel(context.db, match.skill.skill_slug, input.repoScope);
  const action = mapLevelToAction(grant.level);

  let execution: DomainTaskResult | undefined;
  if (input.autoExecute && input.repoPath && grant.level >= 2) {
    execution = await executeDomainTask(context, {
      skillSlug: match.skill.skill_slug,
      repoScope: input.repoScope,
      repoPath: input.repoPath,
      taskPrompt: input.userText,
      chatId: input.chatId,
      implementer: input.implementer,
      implementerCmd: input.implementerCmd,
    });
  }

  return {
    matched: true,
    repoScope: input.repoScope,
    skillSlug: match.skill.skill_slug,
    version: match.skill.version,
    artifactKind: match.skill.artifact_kind,
    oracleCmd: match.skill.oracle_cmd,
    autonomyLevel: grant.level,
    action,
    matchedKeywords: match.matchedKeywords,
    recalledMemories,
    execution,
  };
}

export function buildRoutingDecisionCard(decision: AutonomousRoutingDecision): Readonly<Record<string, unknown>> {
  const needsYou = decision.action === "propose_plan_card" || decision.action === "supervised_execute_merge_gate";
  return {
    work_id: decision.execution?.runId ?? `route_${decision.skillSlug ?? "none"}`,
    title: decision.skillSlug
      ? `Skill ${decision.skillSlug} (L${decision.autonomyLevel})`
      : "No Active Skill Matched",
    repo: decision.repoScope,
    branch: decision.execution?.branch,
    status: needsYou ? "needs_you" : decision.execution?.status === "delivered" ? "done" : "idle",
    needs_you: needsYou,
    summary: decision.execution?.reportMd
      ?? `Action=${decision.action}; matched=[${decision.matchedKeywords.join(", ")}]; memories=${decision.recalledMemories.length}`,
    choices: decision.action === "propose_plan_card"
      ? ["确认派发", "暂缓"]
      : decision.action === "supervised_execute_merge_gate"
        ? ["合并交付", "暂缓"]
        : undefined,
  };
}
