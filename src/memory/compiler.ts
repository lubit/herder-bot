import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { BotIdSchema } from "../core/bot-registry.ts";
import { redactText } from "../core/redact.ts";
import { memoryItemSchema, refreshItemEvidence, repoIdSchema, repoSlugSchema, verifiedWeight, type MemoryItem } from "./memory-items.ts";

export interface MemoryFileEdit {
  readonly path: string;
  readonly before?: string;
  readonly after?: string;
}

const BEGIN = "<!-- herdr-bot-compiled -->";
const END = "<!-- /herdr-bot-compiled -->";
const HASH = "<!-- content_hash: ";
const legacySections = /^<!-- herdr-bot-start ([A-Za-z0-9_-]+) -->\r?\n[\s\S]*?^<!-- herdr-bot-end \1 -->\r?\n?/gmu;
const compiledSections = /^<!-- herdr-bot-compiled -->\r?\n[\s\S]*?^<!-- \/herdr-bot-compiled -->\r?\n?/gmu;
const hashes = /^<!-- content_hash: [a-f0-9]{64} -->\r?\n?/gmu;

export function manualUserProfile(markdown: string): string {
  return markdown.replace(legacySections, "").replace(compiledSections, "").replace(hashes, "").trim();
}

export function userProfile(markdown: string): string {
  return markdown.replace(legacySections, "").trim();
}

export function memoryIndexPath(botId: string): string {
  const id = BotIdSchema.parse(botId);
  return id === "main" ? "MEMORY.md" : "bots/" + id + "/MEMORY.md";
}

export function repoKnowledgePath(canonical: string): string {
  return "knowledge/" + repoIdSchema.parse(canonical) + ".md";
}

export const truncateMemoryText = (text: string, limit: number): string =>
  Array.from(text.toWellFormed()).slice(0, limit).join("");
const hashDocument = (body: string) => HASH + createHash("sha256").update(body).digest("hex") + " -->\n" + body;

export function verifiedMemoryMarkdown(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, HASH.length).toString("latin1") === HASH) {
    const newline = bytes.indexOf(10);
    if (newline < 0) return undefined;
    const hash = /^<!-- content_hash: ([a-f0-9]{64}) -->\r?$/u.exec(bytes.subarray(0, newline).toString("latin1"))?.[1];
    if (!hash || hash !== createHash("sha256").update(bytes.subarray(newline + 1)).digest("hex")) return undefined;
  }
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return undefined; }
}

export function redactMemoryMarkdown(document: string, secrets?: readonly string[]): string {
  const clean = redactText(document, secrets);
  if (clean === document || !document.startsWith(HASH)) return clean;
  return hashDocument(redactText(document.slice(document.indexOf("\n") + 1), secrets));
}
const compact = (text: string, limit = 240) =>
  truncateMemoryText(text.replace(/[\s\p{Cc}]+/gu, " ").replaceAll("<", "&lt;").trim(), limit);
const sentence = (item: MemoryItem) => "- [" + item.verified_level + "] " + compact(item.title, 100)
  + " — " + compact(item.content_md) + " (" + item.item_id + ")";
const lines = (text: string) => text ? text.split(/\r?\n/u) : [];
const isBullet = (line: string) => line.startsWith("- ");
const compare = (a: string, b: string) => a < b ? -1 : Number(a > b);

function render(title: string, manual: string, generated: readonly string[], budget: number, hashed = false): string {
  const first = lines(manual || title).slice(0, budget - 5);
  const body = [...first, "", BEGIN, ...generated.slice(0, budget - first.length - (hashed ? 4 : 3)), END].join("\n") + "\n";
  return hashed ? hashDocument(body) : body;
}

export function composeMemorySnapshot(botIndex: string, repoIndex: string): string {
  if (!repoIndex) return botIndex;
  const entries = lines(repoIndex).filter(isBullet).slice(0, 60);
  const local = lines(botIndex.replace(hashes, "").replace(compiledSections, "").trim());
  const botEntries = lines(botIndex).filter(isBullet).filter((line) => !local.includes(line));
  return render("# MEMORY", local.join("\n"), [...new Set([...entries, ...botEntries])], 120, true);
}

export function memoryItemDocument(item: MemoryItem): string {
  // Recall counters describe usage in this ledger. They do not create Git diffs for knowledge changes.
  const parsed = memoryItemSchema.parse({ ...item, recall_count: 0, last_recalled_at: null });
  return JSON.stringify(parsed, null, 2) + "\n";
}

export function readMemoryItemDocument(document: string): MemoryItem {
  return memoryItemSchema.parse(JSON.parse(document));
}

const itemPath = (id: string) => "items/" + id + ".json";

export function compileMemory(db: Database, files: { readonly trackedPaths: readonly string[];
  read(path: string): string | undefined }): readonly MemoryFileEdit[] {
  const all = db.query<MemoryItem>("SELECT * FROM memory_items").all().map((item) => refreshItemEvidence(db, item))
    .toSorted((a, b) => b.pinned - a.pinned || verifiedWeight[b.verified_level] - verifiedWeight[a.verified_level]
      || b.updated_at - a.updated_at || compare(a.item_id, b.item_id));
  const active = all.filter(({ status }) => status === "active");
  const globals = active.filter(({ scope, kind }) => scope === "user_global" && kind === "preference");
  const shared = active.filter(({ scope, canonical_repo_id }) => scope === "repo_shared" && canonical_repo_id !== null);
  const privateItems = active.filter(({ scope }) => scope === "bot_private");
  const skillRows = db.query<{ skill_slug: string; version: number; repo_scope: string }>(`SELECT skill_slug, version, repo_scope
    FROM skills_registry WHERE status = 'active' ORDER BY skill_slug, version`).all();
  const skills = (scope: string) => skillRows.filter((row) => row.repo_scope === scope).map(({ skill_slug, version }) =>
    "- Skill " + compact(skill_slug, 64) + " v" + version);
  const repos = [...new Set([...shared.map((row) => row.canonical_repo_id!), ...skillRows.map(({ repo_scope }) => repo_scope)
    .filter((scope) => repoIdSchema.safeParse(scope).success)])].sort(compare);
  const bots = [...new Set(["main", ...privateItems.map(({ bot_id }) => bot_id)])].sort(compare);
  const user = files.read("USER.md");
  const desired = new Map<string, string>([
    ["USER.md", render("# USER", manualUserProfile(user ?? ""), globals.map(sentence), 80)],
    ...repos.map((repo): [string, string] => {
      const entries = shared.filter(({ canonical_repo_id }) => canonical_repo_id === repo);
      const slug = repoSlugSchema.safeParse(entries.find(({ repo_slug }) => repo_slug)?.repo_slug);
      return [repoKnowledgePath(repo), render("# " + (slug.success ? slug.data : repo), "", [...skills(repo), ...entries.map(sentence)], 150)];
    }),
    ...bots.map((bot): [string, string] => [memoryIndexPath(bot), render("# MEMORY", "", [
      ...(bot === "main" ? skills("*") : []),
      ...privateItems.filter((row) => row.bot_id === bot && row.canonical_repo_id === null).map(sentence),
      ...globals.map(sentence),
    ], 120, true)]),
    ...all.filter(({ status }) => status !== "forgotten").map((item): [string, string] => [itemPath(item.item_id), memoryItemDocument(item)]),
  ]);
  const removable = /^(?:items\/[A-Za-z0-9_-]+\.json|knowledge\/[a-f0-9]{16}\.md|bots\/[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\/MEMORY\.md)$/u;
  const paths = [...new Set([...desired.keys(), ...files.trackedPaths.filter((path) => removable.test(path))])].sort(compare);
  return paths.flatMap((path) => {
    const before = path === "USER.md" ? user : files.read(path);
    const after = desired.get(path);
    if (before === after) return [];
    if (/^(?:knowledge|bots)\//u.test(path) && before !== undefined && !before.includes(BEGIN)) {
      return after === undefined ? [] : [{ path, before, after: render("# MEMORY", before.trim(), lines(after).filter(isBullet),
        path.startsWith("knowledge/") ? 150 : 120, path.startsWith("bots/")) }];
    }
    return [{ path, before, after }];
  });
}
