import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import { BotIdSchema } from "../core/bot-registry.ts";
import { assertContainedPath } from "../core/config.ts";
import { episodeScopesCte, readEpisodeScope, type EpisodeRow } from "../core/db.ts";
import { redactText } from "../core/redact.ts";
import { publishWithLock } from "../memory/distiller.ts";
import { writeAtomic } from "../memory/git-publication.ts";

export const ArtifactKindSchema = z.enum(["script", "sop", "skill", "routing_rule"]);
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;

const SkillSlugSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const RepoScopeSchema = z.string().min(1).max(128);

export const CandidateManifestSchema = z.object({
  skill_slug: SkillSlugSchema,
  version: z.number().int().positive(),
  artifact_kind: ArtifactKindSchema,
  repo_scope: RepoScopeSchema,
  title: z.string().min(1).max(256),
  summary: z.string().min(1).max(8_000),
  oracle_cmd: z.string().trim().min(1).max(2_000),
  trigger_keywords: z.array(z.string().trim().min(1).max(64)).min(1).max(32),
  source_episodes: z.array(z.string().min(1).max(128)).min(1).max(100),
  created_at: z.number().int().nonnegative(),
});
export type CandidateManifest = z.infer<typeof CandidateManifestSchema>;

export interface SkillRegistryRow {
  readonly skill_slug: string;
  readonly version: number;
  readonly artifact_kind: ArtifactKind;
  readonly repo_scope: string;
  readonly status: "candidate" | "shadow" | "active" | "rolled_back" | "archived";
  readonly oracle_cmd: string;
  readonly manifest_path: string;
  readonly source_episodes_json: string;
  readonly created_at: number;
}

export interface ProposerContext {
  readonly db: Database;
  readonly memoryDir: string;
  readonly secrets?: readonly string[];
}

interface EpisodeProposerContext extends ProposerContext {
  readonly botId: string;
  readonly allowedCanonicalRepoIds: ReadonlySet<string>;
}

export class CandidateBoundaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CandidateBoundaryError";
  }
}

export function candidatesRootDir(memoryDir: string): string {
  return resolve(memoryDir, "skills", "_candidates");
}

/**
 * Enforces physical write isolation: Proposer may ONLY write under `<memoryDir>/skills/_candidates/`.
 * Any attempt to target official `<memoryDir>/skills/<slug>` or escape `_candidates` throws CandidateBoundaryError.
 */
export function assertCandidateWritePath(memoryDir: string, targetPath: string): string {
  const root = candidatesRootDir(memoryDir);
  const normalizedTarget = resolve(targetPath);
  if (normalizedTarget === root || !normalizedTarget.startsWith(root + sep)) {
    throw new CandidateBoundaryError(
      `Proposer write boundary violation: ${normalizedTarget} is outside ${root}`,
    );
  }
  try { assertContainedPath(root, normalizedTarget); }
  catch { throw new CandidateBoundaryError("Unsafe candidate path: " + normalizedTarget); }
  return normalizedTarget;
}

function atomicWriteCandidateFile(
  memoryDir: string,
  targetPath: string,
  content: string,
  mode = 0o600,
): void {
  const safePath = assertCandidateWritePath(memoryDir, targetPath);
  mkdirSync(dirname(safePath), { recursive: true, mode: 0o700 });
  writeAtomic(safePath, content, safePath + ".tmp", mode);
}

const WriteCandidateInputSchema = z.object({
  skillSlug: SkillSlugSchema,
  version: z.number().int().positive().optional(),
  artifactKind: ArtifactKindSchema,
  repoScope: RepoScopeSchema.default("*"),
  title: z.string().min(1).max(256),
  summary: z.string().min(1).max(8_000),
  oracleCmd: z.string().trim().min(1).max(2_000),
  triggerKeywords: z.array(z.string().trim().min(1).max(64)).min(1).max(32),
  sourceEpisodes: z.array(z.string().min(1).max(128)).min(1).max(100),
  bodyMd: z.string().max(32_000).optional(),
});
export type WriteCandidateInput = z.input<typeof WriteCandidateInputSchema>;

function nextCandidateVersion(db: Database, skillSlug: string): number {
  const row = db
    .query<{ max_ver: number | null }>("SELECT MAX(version) AS max_ver FROM skills_registry WHERE skill_slug = ?")
    .get(skillSlug);
  return (row?.max_ver ?? 0) + 1;
}

export function writeCandidatePackage(
  context: ProposerContext,
  rawInput: WriteCandidateInput,
): SkillRegistryRow {
  const input = WriteCandidateInputSchema.parse(rawInput);
  return publishWithLock(context, "memory: stage skill candidate", ({ root }) => ({
    value: insertCandidatePackage({ ...context, memoryDir: root }, input),
  })).value;
}

function insertCandidatePackage(context: ProposerContext, input: z.output<typeof WriteCandidateInputSchema>): SkillRegistryRow {
  const secrets = context.secrets ?? [];
  const clean = (text: string) => redactText(text, secrets);
  const version = input.version ?? nextCandidateVersion(context.db, input.skillSlug);
  if (context.db.query("SELECT 1 FROM skills_registry WHERE skill_slug = ? AND version = ?").get(input.skillSlug, version)) {
    throw new Error("Skill candidate version already exists");
  }
  const now = Date.now();

  const relDir = join("skills", "_candidates", input.skillSlug, `v${version}`);
  const absDir = resolve(context.memoryDir, relDir);
  assertCandidateWritePath(context.memoryDir, join(absDir, "manifest.json"));

  const manifest: CandidateManifest = CandidateManifestSchema.parse({
    skill_slug: input.skillSlug,
    version,
    artifact_kind: input.artifactKind,
    repo_scope: clean(input.repoScope),
    title: clean(input.title),
    summary: clean(input.summary),
    oracle_cmd: clean(input.oracleCmd),
    trigger_keywords: input.triggerKeywords.map((kw) => clean(kw).toLowerCase()),
    source_episodes: [...new Set(input.sourceEpisodes)],
    created_at: now,
  });

  const skillMd = [
    `# ${manifest.title}`,
    "",
    `- **Slug**: \`${manifest.skill_slug}\` (v${manifest.version})`,
    `- **Kind**: \`${manifest.artifact_kind}\``,
    `- **Repo Scope**: \`${manifest.repo_scope}\``,
    `- **Oracle**: \`${manifest.oracle_cmd}\``,
    `- **Triggers**: ${manifest.trigger_keywords.join(", ")}`,
    "",
    "## Summary",
    "",
    manifest.summary,
    ...(input.bodyMd ? ["", "## Details", "", clean(input.bodyMd)] : []),
  ].join("\n") + "\n";

  const oracleSh = `#!/usr/bin/env sh\nset -eu\n${manifest.oracle_cmd}\n`;

  atomicWriteCandidateFile(context.memoryDir, join(absDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  atomicWriteCandidateFile(context.memoryDir, join(absDir, "SKILL.md"), skillMd);
  atomicWriteCandidateFile(context.memoryDir, join(absDir, "oracle.sh"), oracleSh, 0o700);

  const manifestRelPath = `${relDir.replace(/\\/g, "/")}/manifest.json`;
  const sourceEpisodesJson = JSON.stringify(manifest.source_episodes);

  context.db.run(
    `INSERT INTO skills_registry (
       skill_slug, version, artifact_kind, repo_scope, status, oracle_cmd, manifest_path, source_episodes_json, created_at
     ) VALUES (?, ?, ?, ?, 'candidate', ?, ?, ?, ?)`,
    manifest.skill_slug,
    manifest.version,
    manifest.artifact_kind,
    manifest.repo_scope,
    manifest.oracle_cmd,
    manifestRelPath,
    sourceEpisodesJson,
    now,
  );

  return context.db
    .query<SkillRegistryRow>("SELECT * FROM skills_registry WHERE skill_slug = ? AND version = ?")
    .get(manifest.skill_slug, manifest.version)!;
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "into", "when", "then",
  "after", "before", "under", "over", "run", "use", "using", "fix", "add", "update",
]);

function extractKeywords(text: string): readonly string[] {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
  return [...new Set(words)];
}

function classifyArtifactKind(combinedText: string): ArtifactKind {
  const lower = combinedText.toLowerCase();
  if (/(routing|dispatch|assign|claude|codex|antigravity).*(agent|worker|review)/.test(lower)) {
    return "routing_rule";
  }
  if (/(checklist|release|deploy|preflight|sop|steps)/.test(lower)) {
    return "sop";
  }
  if (/(script|command|bun test|npm test|pytest|cargo test|env|lint|check)/.test(lower)) {
    return "script";
  }
  return "skill";
}

const scopeHash = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 16);

function deriveSlug(label: string | null, keywords: readonly string[], clusterKey: string): string {
  const parts = [label ?? "workflow", ...keywords.slice(0, 2)]
    .join("-")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 47);
  return (/^[a-z0-9]/.test(parts) ? parts : "skill") + "-" + scopeHash(clusterKey);
}

function parseCorrectionsList(json: string | null): readonly string[] {
  if (!json) return [];
  try {
    const parsed = z.array(z.string()).safeParse(JSON.parse(json));
    return parsed.success ? parsed.data.filter((s) => s.trim().length > 0) : [];
  } catch {
    return [];
  }
}

export interface ProposeOptions {
  readonly minVerifiedCount?: number;
  readonly defaultOracleCmd?: string;
}

/**
 * Incrementally clusters verified episodes (>= 2 occurrences) or episodes with explicit user corrections
 * into candidate packages under `skills/_candidates/` (never reading holdout sets or writing official skills/).
 */
export function proposeCandidatesFromEpisodes(
  context: EpisodeProposerContext,
  options?: ProposeOptions,
): readonly SkillRegistryRow[] {
  const botId = BotIdSchema.parse(context.botId);
  return publishWithLock(context, "memory: stage episode candidates", ({ root }) => ({
    value: proposeInRepository({ ...context, botId, memoryDir: root }, options),
  })).value;
}

function proposeInRepository(context: EpisodeProposerContext, options?: ProposeOptions): readonly SkillRegistryRow[] {
  const minVerified = options?.minVerifiedCount ?? 2;
  const defaultOracle = options?.defaultOracleCmd ?? "test -f SKILL.md";

  const episodes = context.db.query<EpisodeRow>(`WITH ${episodeScopesCte}
    SELECT * FROM episode_scopes WHERE deleted_at IS NULL AND owner = ?
      AND memory_scope IN ('bot_private', 'repo_shared')
      AND ((memory_scope = 'bot_private' AND canonical IS NULL) OR canonical IN (SELECT value FROM json_each(?)))
    ORDER BY created_at DESC, episode_id LIMIT 500`).all(context.botId, JSON.stringify([...context.allowedCanonicalRepoIds]));
  const privateDomain = "bot:" + scopeHash(context.botId);
  const clusters = new Map<string, { readonly repoScope: string; readonly keywords: readonly string[]; readonly items: EpisodeRow[] }>();

  for (const ep of episodes) {
    const scope = readEpisodeScope(ep);
    if (!scope) continue;
    const repo = scope.canonical_repo_id;
    const repoScope = scope.scope === "repo_shared" && repo ? repo : privateDomain + (repo ? ":" + repo : "");
    const keywords = extractKeywords(`${ep.title} ${ep.goal}`).filter((word) => word.length <= 64).slice(0, 2).sort();
    const clusterSig = JSON.stringify([context.botId, scope.scope, repo, keywords]);
    const existing = clusters.get(clusterSig);
    if (existing) {
      existing.items.push(ep);
    } else {
      clusters.set(clusterSig, { repoScope, keywords: keywords.length > 0 ? keywords : ["general"], items: [ep] });
    }
  }

  const created: SkillRegistryRow[] = [];
  for (const [clusterKey, cluster] of clusters) {
    const verifiedItems = cluster.items.filter((ep) => ep.verified_level === "verified");
    const correctionItems = cluster.items.filter((ep) => parseCorrectionsList(ep.user_corrections_json).length > 0);
    if (verifiedItems.length < minVerified && correctionItems.length === 0) {
      continue;
    }

    const selected = (verifiedItems.length >= minVerified ? verifiedItems : correctionItems).slice(0, 100);
    const combinedText = selected.map((ep) => `${ep.title}\n${ep.goal}\n${ep.summary_md}`).join("\n");
    const triggerKeywords = [...new Set([...cluster.keywords, ...extractKeywords(selected.map((ep) => ep.title).join(" "))])]
      .filter((word) => word.length <= 64).slice(0, 6);
    const skillSlug = deriveSlug(cluster.repoScope, cluster.keywords, clusterKey);
    const artifactKind = classifyArtifactKind(combinedText);

    const existingForSources = context.db
      .query<SkillRegistryRow>("SELECT * FROM skills_registry WHERE skill_slug = ? ORDER BY version DESC LIMIT 1")
      .get(skillSlug);
    const nextIds = [...new Set(selected.map((ep) => ep.episode_id))].sort();
    if (existingForSources) {
      const prevIds = [...parseCorrectionsList(existingForSources.source_episodes_json)].sort();
      if (JSON.stringify(prevIds) === JSON.stringify(nextIds)) {
        continue;
      }
    }

    const correctionsText = selected
      .flatMap((ep) => parseCorrectionsList(ep.user_corrections_json))
      .map((c) => `- ${c}`)
      .join("\n");

    const row = insertCandidatePackage(context, WriteCandidateInputSchema.parse({
      skillSlug,
      artifactKind,
      repoScope: cluster.repoScope,
      title: selected[0]!.title.slice(0, 256).toWellFormed(),
      summary: selected.map((ep) => `- ${ep.title}: ${ep.summary_md.slice(0, 240)}`).join("\n").slice(0, 8000).toWellFormed(),
      oracleCmd: defaultOracle,
      triggerKeywords,
      sourceEpisodes: nextIds,
      bodyMd: correctionsText ? `### User Corrections\n${correctionsText}`.slice(0, 32_000).toWellFormed() : undefined,
    }));
    created.push(row);
  }

  return created;
}
