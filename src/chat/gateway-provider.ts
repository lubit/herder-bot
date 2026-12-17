import type { Database } from "bun:sqlite";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  bindToolContext,
  createToolAuthorizer,
  realPathWithin,
  type BotContext,
  type ToolAuthorizer,
} from "../core/bot-context.ts";
import type { BotDescriptor } from "../core/bot-registry.ts";
import { extractProxySecrets, type ResolvedGatewayConfig } from "../core/config.ts";
import { resolveEffectiveEffort, type ModelEffort } from "../core/model-effort.ts";
import { redactText } from "../core/redact.ts";
import type { MemoryMcpService } from "../memory/mcp-server.ts";
import { BoardUpsertSchema, type ControlPlane } from "../worker/control-plane.ts";
import { workerAgent } from "../worker/instance-guard.ts";
import { RunStatusSchema } from "../worker/run-contracts.ts";
import type { ModelProvider, ModelStreamChunk, ModelStreamRequest } from "./contracts.ts";
import { fetchViaExplicitProxy } from "./proxy-fetch.ts";

export interface GatewayToolContext {
  readonly botId?: string;
  readonly botDir?: string;
  readonly cwd?: string;
  readonly secrets?: readonly string[];
  readonly memoryService?: MemoryMcpService;
  readonly controlPlane?: ControlPlane;
  readonly botDescriptor?: BotDescriptor;
  readonly toolAuthorizer?: ToolAuthorizer;
  readonly db?: Database;
}

export interface GatewayStreamModelOptions {
  readonly config: ResolvedGatewayConfig;
  readonly toolContext?: GatewayToolContext;
  readonly fetchImpl?: typeof fetch;
  readonly secrets?: readonly string[];
}

type JsonObject = Record<string, unknown>;
type Format = ResolvedGatewayConfig["format"];
type GatewayStreamRequest = ModelStreamRequest & { readonly botContext?: BotContext };

const DISPATCH_TOOLS = new Set(["run_dispatch", "worker_dispatch", "bot_delegate"]);
const THINKING_BUDGET_TOKENS: Readonly<Partial<Record<ModelEffort, number>>> = { low: 1024, medium: 4096, high: 8192 };

interface GatewayTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
  readonly run: (args: JsonObject, botContext: BotContext, signal?: AbortSignal) => unknown;
}

interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

interface GatewayRound {
  readonly assistant: JsonObject;
  readonly calls: readonly ToolCall[];
  readonly hasReply: boolean;
}

const MAX_TOOL_CHARS = 32_000;
const MAX_READ_BYTES = 32 * 1024;
const MAX_GREP_FILE_BYTES = 256 * 1024;
const MAX_GREP_FILES = 200;
const BLOCK_BYTES = 8 * 1024;
const MAX_ERROR_BYTES = 4 * 1024;
const skippedDirectories = new Set([".git", "node_modules"]);

function asObject(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function toolArgs(raw: string): JsonObject | undefined {
  try { return asObject(JSON.parse(raw || "{}")); } catch { return undefined; }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function utf8Prefix(text: string, bytes: number): string {
  const encoded = Buffer.from(text);
  if (encoded.length <= bytes) return text;
  return new TextDecoder().decode(encoded.subarray(0, bytes), { stream: true });
}

async function* textFile(path: string, signal?: AbortSignal, maxFileBytes = Infinity): AsyncIterable<string> {
  if (!(await lstat(path)).isFile()) throw new Error("Expected a regular file");
  const home = homedir();
  const privateSettings = join(home, ".claude", "settings.json");
  if (path === privateSettings || await realpath(path) === privateSettings) throw new Error("File contains private credentials");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("Expected a regular file");
    if (info.size > maxFileBytes) throw new Error("File exceeds the search size limit");
    const buffer = Buffer.alloc(BLOCK_BYTES);
    const decoder = new TextDecoder();
    for (let position = 0; position < info.size;) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, info.size - position), position);
      if (!bytesRead) break;
      const block = buffer.subarray(0, bytesRead);
      if (position === 0 && block.includes(0)) throw new Error("Cannot read a binary file");
      position += bytesRead;
      yield decoder.decode(block, { stream: true });
    }
    const tail = decoder.decode();
    if (tail) yield tail;
  } finally { await file.close(); }
}

async function readLines(path: string, offset: number, limit: number, signal?: AbortSignal): Promise<string> {
  let skip = offset - 1;
  let remaining = limit;
  let result = "";
  let bytes = 0;
  for await (const text of textFile(path, signal)) {
    let start = 0;
    while (skip > 0 && start < text.length) {
      const newline = text.indexOf("\n", start);
      if (newline === -1) { start = text.length; break; }
      skip--;
      start = newline + 1;
    }
    let end = start;
    while (remaining > 0 && end < text.length) {
      const newline = text.indexOf("\n", end);
      if (newline === -1) { end = text.length; break; }
      remaining--;
      end = newline + 1;
    }
    const part = text.slice(start, end);
    result += part;
    bytes += Buffer.byteLength(part);
    if (remaining === 0 || bytes >= MAX_READ_BYTES) break;
  }
  return result;
}

function allowedFileRoots(context: GatewayToolContext): readonly string[] | undefined {
  const descriptor = context.botDescriptor;
  if (!descriptor) return undefined;
  if (descriptor.botId === "main" && descriptor.allowedRepos === undefined) return undefined;
  const roots = new Set<string>([descriptor.home]);
  for (const repo of descriptor.allowedRepos ?? []) roots.add(repo);
  return [...roots];
}

function readPath(args: JsonObject, cwd: string, allowedRoots?: readonly string[]): string {
  const path = asText(args.path);
  if (!path || path.includes("\0")) throw new Error("Expected a nonempty path without NUL bytes");
  const resolved = resolve(cwd, path);
  if (allowedRoots !== undefined) {
    const verified = realPathWithin(resolved, allowedRoots);
    if (!verified) throw new Error("Path is outside allowed bot directories");
    return verified;
  }
  return resolved;
}

function stripContextFields(args: JsonObject): JsonObject {
  const { chat_id: _chatId, bot_id: _botId, turn_id: _turnId, ...rest } = args;
  return rest;
}

function positiveInt(value: unknown, fallback: number, maximum = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error("Expected a positive integer");
  return Math.min(value, maximum);
}

async function listDir(path: string, limit: number, signal?: AbortSignal): Promise<string> {
  const entries: string[] = [];
  for await (const entry of await opendir(path)) {
    signal?.throwIfAborted();
    const type = entry.isDirectory() ? "dir" : entry.isFile() ? "file" : undefined;
    if (type) entries.push(type + "\t" + entry.name);
    if (entries.length >= limit) break;
  }
  return entries.join("\n");
}

async function* grepCandidates(directory: string, signal?: AbortSignal): AsyncIterable<string> {
  for await (const entry of await opendir(directory)) {
    signal?.throwIfAborted();
    if (skippedDirectories.has(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* grepCandidates(path, signal);
    else if (entry.isFile()) yield path;
  }
}

async function grepFiles(path: string, pattern: string, limit: number, signal?: AbortSignal): Promise<string> {
  if (!pattern) throw new Error("Expected a nonempty search pattern");
  if (path.split(sep).some((part) => skippedDirectories.has(part))) return "";
  const root = await lstat(path);
  if (!root.isDirectory() && !root.isFile()) throw new Error("Expected a regular file or directory");
  const files = root.isDirectory() ? grepCandidates(path, signal) : [path];
  const matches: string[] = [];
  let scanned = 0;
  let chars = 0;
  for await (const file of files) {
    signal?.throwIfAborted();
    let text = "";
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.size > MAX_GREP_FILE_BYTES) continue;
      scanned++;
      for await (const chunk of textFile(file, signal, MAX_GREP_FILE_BYTES)) text += chunk;
    } catch {
      signal?.throwIfAborted();
      // Files can disappear during a search. Unreadable and binary files are skipped too.
    }
    const lines = text.split(/\r?\n/u);
    for (const [index, line] of lines.entries()) {
      if (!line.includes(pattern)) continue;
      const match = file + ":" + (index + 1) + ": " + line;
      matches.push(match);
      chars += match.length + 1;
      if (matches.length >= limit || chars >= MAX_TOOL_CHARS) return matches.join("\n");
    }
    if (scanned >= MAX_GREP_FILES) break;
  }
  return matches.join("\n");
}

const string = { type: "string" } as const;
const strings = { type: "array", items: string } as const;
const integer = (defaultValue: number, maximum?: number) => ({
  type: "integer", minimum: 1, default: defaultValue, ...(maximum === undefined ? {} : { maximum }),
});

function toolsFor(context: GatewayToolContext): GatewayTool[] {
  const cwd = context.cwd ?? context.botDescriptor?.home ?? context.botDir ?? process.cwd();
  const fileRoots = allowedFileRoots(context);
  const tools: GatewayTool[] = [];
  const add = (name: string, description: string, properties: JsonObject, required: readonly string[], run: GatewayTool["run"]) => {
    tools.push({ name, description, inputSchema: { type: "object", properties, required }, run });
  };
  add("list_projects", "Read the index of open Herdr projects.", {}, [], async (_args, _ctx, signal) => {
    const path = context.botDir ? join(context.botDir, "projects.md") : undefined;
    const info = path ? await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    }) : undefined;
    return path && info?.isFile() ? readLines(path, 1, Infinity, signal) : "No project index is available.";
  });
  add("read_file", "Read lines from a local text file. Line numbers start at 1.",
    { path: string, offset_line: integer(1), limit_lines: integer(200, 500) }, ["path"], (args, _ctx, signal) =>
      readLines(readPath(args, cwd, fileRoots), positiveInt(args.offset_line, 1), positiveInt(args.limit_lines, 200, 500), signal));
  add("list_dir", "List local directory entries with their file types.",
    { path: string, limit: integer(100, 300) }, ["path"], (args, _ctx, signal) =>
      listDir(readPath(args, cwd, fileRoots), positiveInt(args.limit, 100, 300), signal));
  add("grep_files", "Search local text files recursively for a literal substring.",
    { path: string, pattern: string, limit: integer(50) }, ["path", "pattern"], (args, _ctx, signal) =>
      grepFiles(readPath(args, cwd, fileRoots), asText(args.pattern), positiveInt(args.limit, 50), signal));

  const { memoryService, controlPlane } = context;
  if (memoryService) {
    add("memory_search", "Search remembered engineering lessons and user preferences.",
      { query: string, repo_slug: string, canonical_repo_id: string, limit: integer(10, 50) }, ["query"], (args, ctx) => memoryService.memorySearch(args, ctx));
    add("repo_pitfalls", "Read known pitfalls and corrections for a repository.",
      { repo_slug: string, canonical_repo_id: string, cwd: string, limit: integer(20, 50) }, [], (args, ctx) => memoryService.repoPitfalls(args, ctx));
    add("record_lesson", "Record an engineering lesson or pitfall.", {
      episode_id: string, title: string, goal: string, summary_md: string, pitfalls_md: string, repo_slug: string, canonical_repo_id: string,
      verified_level: { type: "string", enum: ["verified", "pitfall", "unverified"] }, user_corrections: strings,
    }, ["title", "goal", "summary_md"], (args, ctx) => memoryService.recordLesson(args, ctx));
  }
  if (controlPlane) {
    add("board_upsert_item", "Create or update an item on the Herdr Board.", {
      item_id: string, chat_id: string, title: string, summary: string, choices: strings,
      kind: { type: "string", enum: BoardUpsertSchema.shape.kind.options },
      status: { type: "string", enum: BoardUpsertSchema.shape.status.options },
    }, ["kind", "status", "title"], (args) => controlPlane.upsertItem(args));
    add("worker_dispatch", "Dispatch a sandboxed coding worker in a linked worktree.", {
      chat_id: string, repo_path: { ...string, description: "Absolute path to the target Git repository." },
      task_spec: string, agent: { type: "string", enum: workerAgent.options }, title: string, external_id: string,
    }, ["repo_path", "task_spec"], (args, ctx) => controlPlane.dispatchWorker(args, ctx));
    add("worker_status", "List active and recent coding workers and their replies.",
      { work_id: string, chat_id: string, limit: integer(20, 100) }, [], (args) => controlPlane.workerStatus(args));
    add("worker_stop", "Stop a worker that the user has not kept.",
      { work_id: string }, ["work_id"], (args) => controlPlane.stopWorker(args));
    add("run_dispatch", "Dispatch one or more parallel sandboxed workers under a tracked orchestration run.", {
      objective: string,
      dispatches: {
        type: "array", minItems: 1,
        items: {
          type: "object",
          properties: {
            target_kind: { type: "string", enum: ["worker"], default: "worker" },
            target_agent: { type: "string", enum: workerAgent.options, default: "codex" },
            repo_path: { ...string, description: "Absolute path to the target Git repository." },
            title: string, task_spec: string,
          },
          required: ["repo_path", "title", "task_spec"],
        },
      },
    }, ["objective", "dispatches"], (args, ctx) => controlPlane.dispatchRun(args, ctx));
    add("run_status", "Inspect orchestration runs, dispatches, and open worker questions.", {
      run_id: string, status: { type: "string", enum: RunStatusSchema.options }, limit: integer(20, 100),
    }, [], (args, ctx) => controlPlane.runStatus(stripContextFields(args), ctx));
    add("run_cancel", "Cancel an orchestration run while preserving human-kept workers.", {
      run_id: string,
    }, ["run_id"], (args, ctx) => controlPlane.cancelRun(stripContextFields(args), ctx));
  }
  return tools;
}

async function* bodyChunks(body: ReadableStream<Uint8Array> | null, signal?: AbortSignal): AsyncIterable<Uint8Array> {
  if (!body) return;
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return;
      yield value;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

async function readError(response: Response, signal?: AbortSignal): Promise<string> {
  const decoder = new TextDecoder();
  let remaining = MAX_ERROR_BYTES;
  let text = "";
  for await (const bytes of bodyChunks(response.body, signal)) {
    text += decoder.decode(bytes.subarray(0, remaining), { stream: true });
    remaining -= bytes.length;
    if (remaining <= 0) break;
  }
  return (text + decoder.decode()).trim();
}

async function* sseLines(body: Response["body"], signal?: AbortSignal): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const bytes of bodyChunks(body, signal)) {
    const lines = (pending + decoder.decode(bytes, { stream: true })).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) yield line.replace(/\r$/u, "");
  }
  pending += decoder.decode();
  if (pending) yield pending.replace(/\r$/u, "");
}

async function* responseFrames(response: Response, signal?: AbortSignal): AsyncIterable<JsonObject> {
  const jsonResponse = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
  if (jsonResponse) {
    const frame = asObject(await response.json());
    if (!frame) throw new Error("Invalid JSON response");
    signal?.throwIfAborted();
    yield frame;
    return;
  }
  let pending: string[] = [];
  let event = "";
  for await (const line of sseLines(response.body, signal)) {
    if (line === "") {
      if (pending.length) throw new Error("Invalid SSE JSON frame");
      event = "";
    } else if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      const data = line.slice(5).trimStart();
      if (data.trimEnd() === "[DONE]") return;
      pending.push(data);
      let parsed: unknown;
      try { parsed = JSON.parse(pending.join("\n")); } catch { continue; }
      pending = [];
      const frame = asObject(parsed);
      if (frame) yield event && frame.type === undefined ? { ...frame, type: event } : frame;
    }
  }
  if (pending.length) throw new Error("Invalid SSE JSON frame");
}

function responseError(frame: JsonObject): void {
  if (frame.type === "error" || frame.error) {
    throw new Error(asText(asObject(frame.error)?.message) || asText(frame.error) || asText(frame.message) || "Gateway reported an error");
  }
}

function blockOutput(block: JsonObject): ModelStreamChunk[] {
  const text = block.type === "thinking" ? asText(block.thinking) : block.type === "text" ? asText(block.text) : "";
  return text ? [{ kind: block.type === "thinking" ? "thinking_delta" : "delta", text }] : [];
}

async function* anthropicRound(frames: AsyncIterable<JsonObject>, model: string): AsyncGenerator<ModelStreamChunk, GatewayRound> {
  const blocks = new Map<number, JsonObject>();
  const toolInputs = new Map<number, string>();
  for await (const frame of frames) {
    responseError(frame);
    if (frame.type === "message_start" || Array.isArray(frame.content)) {
      yield { kind: "meta", provider: "gateway", model: asText(asObject(frame.message)?.model) || asText(frame.model) || model };
      if (Array.isArray(frame.content)) {
        for (const [index, content] of frame.content.entries()) {
          const block = asObject(content);
          if (!block) continue;
          blocks.set(index, { ...block });
          yield* blockOutput(block);
        }
      }
      continue;
    }
    if (frame.type === "message_stop") break;
    const index = typeof frame.index === "number" ? frame.index : 0;
    if (frame.type === "content_block_start") {
      const block = asObject(frame.content_block);
      if (block) {
        blocks.set(index, { ...block });
        yield* blockOutput(block);
      }
    } else if (frame.type === "content_block_delta") {
      const delta = asObject(frame.delta);
      switch (delta?.type) {
        case "input_json_delta":
          toolInputs.set(index, (toolInputs.get(index) ?? "") + asText(delta.partial_json));
          break;
        case "signature_delta":
        case "thinking_delta":
        case "text_delta": {
          const type = delta.type === "text_delta" ? "text" : "thinking";
          const key = delta.type === "signature_delta" ? "signature" : type;
          const part = asText(delta[key]);
          const block = blocks.get(index) ?? { type };
          block[key] = asText(block[key]) + part;
          blocks.set(index, block);
          if (part && key !== "signature") yield { kind: key === "text" ? "delta" : "thinking_delta", text: part };
          break;
        }
      }
    }
  }
  const calls: ToolCall[] = [];
  const content: JsonObject[] = [];
  let hasReply = false;
  for (const [index, block] of [...blocks].sort(([a], [b]) => a - b)) {
    if (block.type === "tool_use") {
      const id = asText(block.id);
      const name = asText(block.name);
      if (!id || !name) throw new Error("Incomplete Anthropic tool call");
      const args = toolInputs.get(index) || JSON.stringify(block.input ?? {});
      calls.push({ id, name, arguments: args });
      content.push({ ...block, input: toolArgs(args) ?? {} });
    } else {
      if (block.type === "text" && asText(block.text)) hasReply = true;
      // Anthropic requires a signature when replaying a thinking block.
      if (block.type !== "thinking" || asText(block.signature)) content.push(block);
    }
  }
  return { assistant: { role: "assistant", content }, calls, hasReply };
}

type OpenAiTextChunk = Extract<ModelStreamChunk, { kind: "delta" | "thinking_delta" }>;
type MarkdownMarker = { readonly char: "`" | "~"; length: number };

class OpenAiContentSplitter {
  private pending = "";
  private thinking = false;
  // Markdown permits up to three spaces before a fence. -1 means the line prefix has ended.
  private indent = 0;
  private marker?: MarkdownMarker;
  private fence?: MarkdownMarker;
  private fenceCandidate?: MarkdownMarker;
  private inlineTicks = 0;
  private escaped = false;
  private afterCr = false;

  *push(part: string, done = false): Iterable<OpenAiTextChunk> {
    const input = this.pending + part;
    this.pending = "";
    let start = 0;
    let index = 0;
    while (index < input.length) {
      const char = input[index]!;
      const tag = this.thinking ? "</think>" : "<think>";
      const canOpen = this.indent >= 0 && !this.marker && !this.fence && this.inlineTicks === 0;
      if (char === "<" && (this.thinking || canOpen)) {
        if (input.startsWith(tag, index)) {
          if (index > start) yield this.chunk(input.slice(start, index));
          this.thinking = !this.thinking;
          this.indent = -1;
          this.afterCr = false;
          index += tag.length;
          start = index;
          continue;
        }
        if (!done && input.length - index < tag.length && tag.startsWith(input.slice(index))) {
          this.pending = input.slice(index);
          break;
        }
      }
      if (!this.thinking) this.trackMarkdown(char);
      index++;
    }
    if (index > start) yield this.chunk(input.slice(start, index));
  }

  private chunk(text: string): OpenAiTextChunk {
    return { kind: this.thinking ? "thinking_delta" : "delta", text };
  }

  private trackMarkdown(char: string): void {
    if (this.marker?.char === char) {
      this.marker.length++;
      return;
    }
    this.finishMarker();
    const afterCr = this.afterCr;
    this.afterCr = char === "\r";
    if (char === "\r" || char === "\n") {
      if (char === "\n" && afterCr) return;
      if (this.fenceCandidate) {
        this.fence = this.fence ? undefined : this.fenceCandidate;
        this.inlineTicks = 0;
      } else if (this.indent >= 0) {
        this.inlineTicks = 0;
      }
      this.fenceCandidate = undefined;
      this.indent = 0;
      this.escaped = false;
      return;
    }

    if (this.fenceCandidate) {
      // Closing fences allow only trailing whitespace. An opening backtick fence's info string cannot contain backticks.
      const invalid = this.fence ? char !== " " && char !== "\t" : this.fenceCandidate.char === "`" && char === "`";
      if (invalid) this.fenceCandidate = undefined;
    }
    if (char === "`" || char === "~") {
      const fenceMarker = this.indent >= 0 && (!this.fence || this.fence.char === char);
      const inlineMarker = !this.fence && char === "`" && (!this.escaped || this.inlineTicks > 0);
      if (fenceMarker || inlineMarker) {
        this.marker = { char, length: 1 };
        return;
      }
    }
    this.escaped = char === "\\" && !this.escaped && !this.fence && this.inlineTicks === 0;
    this.indent = char === " " && this.indent >= 0 && this.indent < 3 ? this.indent + 1 : -1;
  }

  private finishMarker(): void {
    const marker = this.marker;
    if (!marker) return;
    this.marker = undefined;
    if (this.indent >= 0 && marker.length >= 3 && (this.fence ? marker.length >= this.fence.length : !this.inlineTicks)) {
      this.fenceCandidate = marker;
    }
    if (!this.fence && marker.char === "`") {
      if (!this.inlineTicks) this.inlineTicks = marker.length;
      else if (this.inlineTicks === marker.length) this.inlineTicks = 0;
    }
    this.indent = -1;
    this.escaped = false;
  }
}

async function* openAiRound(frames: AsyncIterable<JsonObject>): AsyncGenerator<ModelStreamChunk, GatewayRound> {
  const toolCalls = new Map<number, { id: string; name: string; arguments: string }>();
  const content = new OpenAiContentSplitter();
  let reportedModel = false;
  let reasoningSource: "native" | "tag" | undefined;
  let text = "";
  function* output(chunks: Iterable<OpenAiTextChunk>): Iterable<OpenAiTextChunk> {
    for (const chunk of chunks) {
      if (chunk.kind === "delta") {
        text += chunk.text;
        yield chunk;
      } else {
        // A gateway can send both encodings. Keep the first one that supplied reasoning in this round.
        reasoningSource ??= "tag";
        if (reasoningSource === "tag") yield chunk;
      }
    }
  }
  for await (const frame of frames) {
    responseError(frame);
    const model = asText(frame.model);
    if (!reportedModel && model) {
      reportedModel = true;
      yield { kind: "meta", provider: "gateway", model };
    }
    const choice = Array.isArray(frame.choices) ? asObject(frame.choices[0]) : undefined;
    const message = asObject(choice?.delta) ?? asObject(choice?.message);
    if (!message) continue;
    const thinking = asText(message.reasoning_content) || asText(message.reasoning);
    if (thinking && reasoningSource !== "tag") {
      reasoningSource = "native";
      yield { kind: "thinking_delta", text: thinking };
    }
    yield* output(content.push(asText(message.content)));
    if (!Array.isArray(message.tool_calls)) continue;
    for (const [position, raw] of message.tool_calls.entries()) {
      const item = asObject(raw);
      const fn = asObject(item?.function);
      if (!item) continue;
      const index = typeof item.index === "number" ? item.index : position;
      const call = toolCalls.get(index) ?? { id: "", name: "", arguments: "" };
      const id = asText(item.id);
      const name = asText(fn?.name);
      if (id && call.id !== id) call.id += id;
      if (name && call.name !== name) call.name += name;
      call.arguments += asText(fn?.arguments);
      toolCalls.set(index, call);
    }
  }
  yield* output(content.push("", true));
  const calls = [...toolCalls].sort(([a], [b]) => a - b).map(([, call]) => {
    if (!call.id || !call.name) throw new Error("Incomplete OpenAI tool call");
    return call;
  });
  const assistant = { role: "assistant", content: text || null, tool_calls: calls.map((call) => ({
    id: call.id, type: "function", function: { name: call.name, arguments: call.arguments || "{}" },
  })) };
  return { assistant, calls, hasReply: Boolean(text) };
}

export class GatewayStreamModelProvider implements ModelProvider {
  readonly id = "gateway";
  private readonly toolContext: GatewayToolContext;
  private readonly tools: ReadonlyMap<string, GatewayTool>;
  private readonly authorizer: ToolAuthorizer;
  private readonly secrets: readonly string[];
  private readonly credentialPattern?: RegExp;

  constructor(private readonly options: GatewayStreamModelOptions) {
    const context = options.toolContext ?? {};
    this.toolContext = context;
    this.tools = new Map(toolsFor(context).map((tool) => [tool.name, tool]));
    this.authorizer = context.toolAuthorizer
      ?? (context.botDescriptor
        ? createToolAuthorizer(context.db, context.botDescriptor)
        : createToolAuthorizer(context.db, {
            botId: context.botId ?? "main",
            allowedTools: undefined,
            allowedRepos: undefined,
            canDelegateTo: [],
          }));
    const credentials = [options.config.apiKey, ...extractProxySecrets(options.config.proxy)].filter(Boolean);
    this.secrets = [...new Set([...(options.secrets ?? []), ...(context.secrets ?? []), ...credentials])];
    // Errors can echo credentials inside URLs or JSON strings, which the generic token matcher protects.
    const literals = [...new Set(credentials.flatMap((secret) => [
      stripVTControlCharacters(secret), JSON.stringify(secret).slice(1, -1),
    ]))].filter(Boolean).toSorted((a, b) => b.length - a.length);
    if (literals.length) {
      const patterns = literals.map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      this.credentialPattern = new RegExp(["\\[REDACTED\\]", ...patterns].join("|"), "g");
    }
  }

  async *stream(request: GatewayStreamRequest, signal?: AbortSignal): AsyncIterable<ModelStreamChunk> {
    const { config, fetchImpl } = this.options;
    const model = request.model || config.model;
    if (!model.trim()) throw new Error("gateway: set a model in bot.toml [gateway].model or use /model gateway <model>");

    const fallbackBotId = this.toolContext.botId ?? this.toolContext.botDescriptor?.botId ?? "main";
    const botContext: BotContext = request.botContext ?? {
      botId: fallbackBotId,
      chatId: request.chatId,
      turnId: request.turnId,
      turnKind: "user",
      principal: "bot",
    };

    try {
      const anthropic = config.format === "anthropic";
      const effort = config.effortMode === "off" ? "" : resolveEffectiveEffort("gateway", request.effort ?? "").applied;
      const budgetTokens = anthropic && config.effortMode === "anthropic_thinking" ? THINKING_BUDGET_TOKENS[effort] ?? 0 : 0;
      const url = new URL(config.baseUrl);
      const base = url.pathname.replace(/\/+$/u, "");
      url.pathname = (base.endsWith("/v1") ? base : base + "/v1") + (anthropic ? "/messages" : "/chat/completions");
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (anthropic) headers["anthropic-version"] = "2023-06-01";
      if (config.apiKey) {
        if (anthropic && config.authHeader === "x-api-key") headers["x-api-key"] = config.apiKey;
        else headers.authorization = "Bearer " + config.apiKey;
      }
      const allowedSet = this.toolContext.botDescriptor?.allowedTools
        ? new Set(this.toolContext.botDescriptor.allowedTools)
        : undefined;
      const visibleTools = [...this.tools.values()].filter(({ name }) => {
        if (botContext.turnKind === "run_summary" && DISPATCH_TOOLS.has(name)) return false;
        if (allowedSet && !allowedSet.has(name)) return false;
        return true;
      });
      const tools = visibleTools.map(({ name, description, inputSchema }) => anthropic
        ? { name, description, input_schema: inputSchema }
        : { type: "function", function: { name, description, parameters: inputSchema } });
      const user = request.dynamicContext.trim() ? request.dynamicContext + "\n\n" + request.userText : request.userText;
      const messages: JsonObject[] = [
        ...(anthropic ? [] : [{ role: "system", content: request.frozenPrefix }]),
        ...request.history.map(({ role, content }) => ({ role, content })),
        { role: "user", content: user },
      ];
      let hasReply = false;
      for (let step = 0; step <= config.maxToolSteps; step++) {
        signal?.throwIfAborted();
        const withTools = step < config.maxToolSteps && tools.length > 0;
        const requestInit = {
          method: "POST", headers, signal, redirect: "error",
          ...(config.proxy ? { proxy: config.proxy } : {}),
          body: JSON.stringify({ model, stream: true, messages,
            ...(anthropic ? { max_tokens: Math.max(4096, budgetTokens + 4096), system: request.frozenPrefix } : {}),
            ...(!effort ? {} : !anthropic ? { reasoning_effort: effort }
              : budgetTokens ? { thinking: { type: "enabled", budget_tokens: budgetTokens } } : { output_config: { effort } }),
            ...(withTools ? { tools } : {}),
          }),
        } satisfies RequestInit & { proxy?: string };
        const response = !fetchImpl && config.proxy && config.proxySource === "config"
          ? await fetchViaExplicitProxy(url.toString(), { ...requestInit, proxy: config.proxy })
          : await (fetchImpl ?? fetch)(url.toString(), requestInit);
        if (!response.ok) {
          const detail = await readError(response, signal);
          throw new Error("HTTP " + response.status + (detail ? " · " + detail : ""));
        }
        const frames = responseFrames(response, signal);
        const round = yield* (anthropic ? anthropicRound(frames, model) : openAiRound(frames));
        hasReply ||= round.hasReply;
        if (!withTools || round.calls.length === 0) break;
        messages.push(round.assistant, ...(yield* this.runTools(round.calls, config.format, botContext, signal)));
      }
      signal?.throwIfAborted();
      if (!hasReply) throw new Error("returned no reply text");
    } catch (error) {
      signal?.throwIfAborted();
      throw new Error("gateway: " + this.clean(errorText(error)));
    }
  }

  private clean(text: string): string {
    const plain = stripVTControlCharacters(text);
    const masked = this.credentialPattern ? plain.replace(this.credentialPattern, "[REDACTED]") : plain;
    return redactText(masked, this.secrets).slice(0, MAX_TOOL_CHARS);
  }

  private async *runTools(calls: readonly ToolCall[], format: Format, botContext: BotContext, signal?: AbortSignal):
    AsyncGenerator<ModelStreamChunk, JsonObject[]> {
    const results: JsonObject[] = [];
    for (const call of calls) {
      signal?.throwIfAborted();
      const event = { id: this.clean(call.id), tool: this.clean(call.name), summary: this.clean(call.arguments).slice(0, 120) };
      yield { kind: "tool_event", payload: { ...event, state: "running" } };

      let content: string;
      let failed = false;
      try {
        signal?.throwIfAborted();
        const tool = this.tools.get(call.name);
        if (!tool) throw new Error("Unknown tool: " + call.name);
        const args = toolArgs(call.arguments);
        if (!args) throw new Error("Tool arguments must be a JSON object");
        const boundArgs = bindToolContext(args, botContext);
        if (!this.authorizer.authorize(botContext, call.name, boundArgs)) {
          throw new Error("Permission denied for tool: " + call.name);
        }
        const output = await tool.run(boundArgs, botContext, signal);
        signal?.throwIfAborted();
        content = this.clean(typeof output === "string" ? output : JSON.stringify(output) ?? "");
        if (call.name === "read_file") content = utf8Prefix(content, MAX_READ_BYTES);
      } catch (error) {
        signal?.throwIfAborted();
        failed = true;
        content = this.clean(errorText(error));
      }
      yield { kind: "tool_event", payload: failed
        ? { ...event, state: "error", detail: content } : { ...event, state: "done" } };
      results.push(format === "anthropic"
        ? { type: "tool_result", tool_use_id: call.id, content, ...(failed ? { is_error: true } : {}) }
        : { role: "tool", tool_call_id: call.id, content });
    }
    return format === "anthropic" ? [{ role: "user", content: results }] : results;
  }
}
