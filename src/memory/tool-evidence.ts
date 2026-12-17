import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { EpisodeRow } from "../core/db.ts";
import { canonicalRepoId } from "../core/repo-id.ts";

const RECORD_PREFIX = "herdr-bot-tool-events ";
const EXECUTION_PREFIX = "herdr-bot-execution ";
const STRUCTURED_RESULTS = 2;
const SCOPED_EXECUTION = 3;
const TOOL_CANDIDATE_LIMIT = 32;
const short = z.string().max(600);
const directory = z.object({ cwd: z.string().min(1).max(4096).refine((path) => isAbsolute(path) && !path.includes("\0")),
  repoId: z.string().regex(/^[a-f0-9]{16}$/u) });
type ToolDirectory = Readonly<z.infer<typeof directory>>;
const MAX_FILES = 24;
const TOOL_NAME_LIMIT = 100;
const eventSchema = z.object({
  kind: z.enum(["tool_use", "tool_result"]), id: z.string().min(1).max(220), tool: z.string().max(TOOL_NAME_LIMIT).optional(),
  command: short.optional(), files: z.array(short).max(MAX_FILES).default([]), exit: z.number().int().optional(),
  success: z.boolean().optional(), output: short.optional(), structured: z.literal(true).optional(), anonymous: z.boolean().optional(),
}).extend(directory.partial().shape);
export type ToolEvidence = Readonly<z.infer<typeof eventSchema>>;
const observation = z.object({ command: short, output: short }).extend(directory.partial().shape);
const executionSchema = z.object({
  observations: z.array(observation).max(12),
  fixes: z.array(z.object({ command: short, failed: z.number().int().refine((value) => value !== 0),
    files: z.array(short).min(1).max(MAX_FILES), error: short.optional() }).extend(directory.shape)).max(24),
  trustedRepoId: directory.shape.repoId.optional(),
});
export type ExecutionEvidence = Readonly<z.infer<typeof executionSchema>>;

export function resolveToolDirectory(cwd: string): ToolDirectory | undefined {
  if (!directory.shape.cwd.safeParse(cwd).success) return undefined;
  try {
    const physical = realpathSync(cwd);
    return { cwd: physical, repoId: canonicalRepoId(physical) };
  } catch { return undefined; }
}

const object = (value: unknown): Record<string, unknown> | undefined => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;
const str = (value: unknown) => typeof value === "string" ? value : undefined;
const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : [];
const first = (...values: readonly unknown[]) => values.find((value): value is string => typeof value === "string" && value.length > 0);
function args(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try { return object(JSON.parse(value)) ?? { text: value }; } catch { return { text: value }; }
  }
  return object(value) ?? {};
}
function exitCode(...values: readonly unknown[]): number | undefined {
  return values.find((value): value is number => typeof value === "number" && Number.isSafeInteger(value));
}
function outputText(value: unknown): string | undefined {
  return str(value) ?? list(value).slice(0, 24).map((part) => str(part) ?? str(object(part)?.text) ?? "").join("\n");
}
function errorExcerpt(value: string): string {
  const rows = value.trim().split(/\r?\n/u).filter(Boolean);
  const samples = rows.length <= 4 ? rows : [...rows.slice(0, 2), "…", ...rows.slice(-2)];
  return samples.map((line) => line.trim().slice(0, 100)).join("\n").slice(0, 600);
}
const editTool = /^(?:edit|write|multiedit|apply_patch|replace|write_file|edit_file|file_change)$/iu;

function collectFiles(tool: string, toolArgs: Record<string, unknown>): readonly string[] {
  if (!editTool.test(tool)) return [];
  const patch = first(toolArgs.patch, toolArgs.text, toolArgs.input) ?? "";
  return [...new Set([first(toolArgs.file_path, toolArgs.path, toolArgs.filePath), ...list(toolArgs.files).map(str),
    ...[...patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+)$/gmu)].map((match) => match[1])]
    .filter((path): path is string => !!path))].slice(0, MAX_FILES);
}

function workingDirectory(value: Record<string, unknown> | undefined): string | undefined {
  return first(value?.workdir, value?.cwd, value?.working_directory, value?.workingDirectory);
}

function parseTool(value: unknown, parentResult: Record<string, unknown> | undefined, clean: (text: string) => string,
  contextCwd: string | undefined, eventCwd: string | undefined, locate: typeof resolveToolDirectory): ToolEvidence | null {
  const raw = object(value);
  if (!raw) return null;
  const geminiCall = object(raw.functionCall);
  const geminiResult = object(raw.functionResponse);
  const type = geminiCall ? "tool_use" : geminiResult ? "tool_result" : raw.type ?? raw.kind;
  const call = geminiCall ?? geminiResult ?? raw;
  const using = type === "tool_use" || type === "function_call" || type === "custom_tool_call";
  const result = type === "tool_result" || type === "function_call_output" || type === "custom_tool_call_output";
  if (!using && !result) return null;
  const explicitId = first(call.call_id, call.tool_use_id, call.tool_id, call.id);
  const name = first(call.name, call.tool_name);
  const id = explicitId ?? name;
  if (!id) return null;
  const text = (value: string, max = 600) => clean(value).slice(0, max);
  const identity = { id: text(id, 220), anonymous: explicitId === undefined };
  const location = (cwd: string | undefined) => {
    const resolved = cwd && locate(cwd);
    return resolved && clean(resolved.cwd) === resolved.cwd ? resolved : undefined;
  };
  if (using) {
    const tool = name ?? "";
    const params = args(call.arguments ?? call.args ?? call.input ?? call.parameters);
    const command = first(params.command, params.cmd, call.command);
    return { kind: "tool_use", ...identity, tool: text(tool, TOOL_NAME_LIMIT), command: command ? text(command) : undefined,
      ...location(workingDirectory(params) ?? workingDirectory(call) ?? contextCwd),
      files: collectFiles(tool, params).map((path) => text(path)) };
  }
  const payload = object(call.output) ?? object(call.response);
  const output = first(outputText(call.output), outputText(call.content), payload?.output, payload?.stdout, parentResult?.stdout) ?? "";
  const stderr = first(payload?.stderr, parentResult?.stderr);
  const codes = [call.exit_code, call.exitCode, payload?.exit_code, payload?.exitCode, parentResult?.exit_code, parentResult?.exitCode]
    .map((value) => exitCode(value)).filter((value) => value !== undefined);
  const exit = codes.find((value) => value !== 0) ?? codes[0];
  const combined = stderr ? output + "\n" + stderr : output;
  const body = /^(?:Final output|Output):\s*\n([\s\S]*)$/mu.exec(combined)?.[1] ?? combined;
  const failed = call.is_error === true || payload?.is_error === true || parentResult?.is_error === true
    || parentResult?.interrupted === true;
  const success = failed ? false : exit !== undefined ? exit === 0
    : call.is_error === false || payload?.is_error === false || parentResult?.is_error === false ? true : undefined;
  return { kind: "tool_result", ...identity, files: [], exit: failed && exit === 0 ? undefined : exit,
    ...location(workingDirectory(call) ?? workingDirectory(payload) ?? workingDirectory(parentResult) ?? eventCwd),
    success, structured: true, output: text(errorExcerpt(clean(body))) || undefined };
}

export function transcriptTools(line: Record<string, unknown>, clean: (text: string) => string,
  contextCwd?: string, locate = resolveToolDirectory): { readonly events: readonly ToolEvidence[]; readonly inlineTruncated: boolean } {
  const payload = object(line.payload) ?? line;
  const message = object(payload.message) ?? payload;
  const parentResult = object(payload.toolUseResult) ?? object(line.toolUseResult);
  const eventCwd = workingDirectory(message) ?? workingDirectory(payload) ?? workingDirectory(line);
  const candidates = [payload, ...list(message.content), ...list(message.parts)];
  const events = candidates.slice(0, TOOL_CANDIDATE_LIMIT)
    .flatMap((part) => parseTool(part, parentResult, clean, eventCwd ?? contextCwd, eventCwd, locate) ?? []);
  return { events, inlineTruncated: candidates.length > TOOL_CANDIDATE_LIMIT };
}

export function toolRecord(events: readonly ToolEvidence[], message?: string): string {
  if (!events.length) return message?.startsWith(RECORD_PREFIX) ? " " + message : message ?? "";
  return RECORD_PREFIX + JSON.stringify({ version: STRUCTURED_RESULTS, events, message: message?.slice(0, 1500) });
}

export function readToolRecord(text: string): { readonly events: readonly ToolEvidence[]; readonly message?: string } {
  if (!text.startsWith(RECORD_PREFIX)) return { events: [], message: text };
  const { version, events, message } = z.object({ version: z.number().optional(), events: z.array(eventSchema), message: z.string().optional() })
    .parse(JSON.parse(text.slice(RECORD_PREFIX.length)));
  return { message, events: version === STRUCTURED_RESULTS ? events : events.map(({ structured: _structured, ...event }) => event) };
}

const platformOutput = /^(?:v?\d+\.\d+\.\d+(?:[-.+][\w.+-]+)?|(?:Python|git version|rustc) \d+\.\d+\.\d+(?: \([\w -]+\))?)$/u;
const versionCommand = /^(?:node|bun|deno|python3?|git|rustc) --version$/u;
const commandKey = (value: string) => value.trim().replace(/\s+/gu, " ");
const directoryKey = (cwd: string | undefined, repoId: string | undefined) => cwd && repoId ? JSON.stringify([cwd, repoId]) : undefined;

function filesWithin(cwd: string, files: readonly string[]): readonly string[] {
  return files.map((file) => relative(cwd, resolve(cwd, file))).filter((path) =>
    path && !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep));
}

export function collectExecution(events: readonly ToolEvidence[], { completeHistory = true } = {}): ExecutionEvidence {
  // Older records used the function name as the ID without marking anonymous calls.
  const legacyNames = new Set(events.filter(({ kind, anonymous, tool, id }) =>
    kind === "tool_use" && anonymous === undefined && tool === id.slice(0, TOOL_NAME_LIMIT)).map(({ id }) => id));
  const calls = new Map<string, { use: ToolEvidence; editCount: number }>();
  const ambiguous = new Set<string>();
  const failures = new Map<string, { exit: number; output?: string; editIndex: number }>();
  const changed: { directory: string; files: readonly string[] }[] = [];
  const fixes: ExecutionEvidence["fixes"][number][] = [];
  const observations = new Map<string, ExecutionEvidence["observations"][number]>();
  for (const entry of events) {
    // Truncation can hide the invocation that would identify a name-only response.
    if (!completeHistory && entry.anonymous !== false) continue;
    const anonymous = entry.anonymous ?? legacyNames.has(entry.id);
    const key = (anonymous ? "name:" : "id:") + entry.id;
    if (ambiguous.has(key)) continue;
    if (entry.kind === "tool_use") {
      // Late results for an overlap cannot establish which invocation they belong to.
      if (calls.delete(key)) ambiguous.add(key);
      else calls.set(key, { use: entry, editCount: changed.length });
      continue;
    }
    const pending = calls.get(key);
    if (!pending) continue;
    calls.delete(key);
    if (!entry.structured) continue;
    const { use, editCount } = pending;
    const using = directoryKey(use.cwd, use.repoId), result = directoryKey(entry.cwd, entry.repoId);
    if (using && result && using !== result) continue;
    const cwd = use.cwd ?? entry.cwd, repoId = use.repoId ?? entry.repoId;
    const dir = using ?? result;
    if (cwd && dir && use.files.length && entry.success === true) changed.push({ directory: dir, files: filesWithin(cwd, use.files) });
    if (!use.command || entry.exit === undefined) continue;
    const command = commandKey(use.command);
    if (entry.exit === 0 && entry.success === true && versionCommand.test(command) && entry.output && platformOutput.test(entry.output)) {
      observations.set(JSON.stringify([dir, command]), { command, output: entry.output, ...(dir && { cwd, repoId }) });
    }
    if (!dir || !cwd || !repoId) continue;
    const commandInDirectory = JSON.stringify([dir, command]);
    if (entry.exit !== 0) failures.set(commandInDirectory, { exit: entry.exit, output: entry.output, editIndex: changed.length });
    else if (entry.success === true) {
      const failed = failures.get(commandInDirectory);
      if (failed) {
        const files = [...new Set(changed.slice(failed.editIndex, editCount)
          .flatMap((edit) => edit.directory === dir ? edit.files : []))].slice(0, MAX_FILES);
        if (files.length) fixes.push({ command, cwd, repoId, failed: failed.exit, files, error: failed.output });
      }
      failures.delete(commandInDirectory);
    }
  }
  return { fixes: fixes.slice(-24), observations: [...observations.values()].slice(-12) };
}

export function executionRecord(value: ExecutionEvidence, trustedRepoId?: string): string {
  return EXECUTION_PREFIX + JSON.stringify({ ...value, trustedRepoId, version: SCOPED_EXECUTION });
}

export function readExecution(row: Pick<EpisodeRow, "git_commits_json">): ExecutionEvidence | undefined {
  try {
    const values = list(JSON.parse(row.git_commits_json ?? "[]"));
    const record = values.find((value): value is string => typeof value === "string" && value.startsWith(EXECUTION_PREFIX));
    if (!record) return undefined;
    const value = object(JSON.parse(record.slice(EXECUTION_PREFIX.length)));
    // Older structured results prove an observation but cannot establish where a repair ran.
    if (value?.version === STRUCTURED_RESULTS) return { observations: observation.array().max(12).parse(value.observations), fixes: [] };
    return executionSchema.extend({ version: z.literal(SCOPED_EXECUTION) }).parse(value);
  } catch { return undefined; }
}
