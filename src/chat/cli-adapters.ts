import { accessSync, constants, existsSync, statSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import type { PermissionMode } from "../core/config.ts";
import { findExecutableInPath, type ResolvedCliLaunch } from "../core/herdr-agents.ts";
import { resolveEffectiveEffort, type ModelEffort } from "../core/model-effort.ts";
import { redactText } from "../core/redact.ts";
import {
  asObject as jsonObject, asText, codexToolEvent, createCodexReasoning, errorMessage, killProcessTree, readJsonLines, spawnCliProcess, STDERR_TAIL_BYTES,
  type CliProcessOptions, type FrameParserFactory,
} from "./cli-session-pool.ts";
import type { ModelProvider, ModelStreamChunk, ModelStreamRequest } from "./contracts.ts";

type JsonObject = Record<string, unknown>;
type ModelFrameParser = ReturnType<FrameParserFactory>;

export interface CliModelOptions extends CliProcessOptions {
  readonly binary?: string;
  readonly launch?: ResolvedCliLaunch;
}

export interface ClaudeStreamJsonOptions extends CliModelOptions {
  readonly strictMcp?: boolean; readonly extraArgs?: readonly string[];
  readonly providerId?: string; readonly mcpConfigPath?: string;
  readonly extraAllowedTools?: readonly string[];
  readonly permissionMode?: PermissionMode;
}

export function buildFollowUpPromptBody(request: ModelStreamRequest): string {
  const dynamic = request.dynamicContext.trim();
  return dynamic.length > 0 ? `${dynamic}\n\n### Current Message\n${request.userText}` : request.userText;
}

export function buildClaudePromptBody(request: ModelStreamRequest): string {
  const sections: string[] = [];
  if (request.dynamicContext.trim().length > 0) sections.push(request.dynamicContext.trim());
  if (request.history.length > 0) {
    const historyLines = request.history.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`);
    sections.push(["### Conversation History", ...historyLines].join("\n"));
  }
  sections.push(sections.length > 0 ? `### Current Message\n${request.userText}` : request.userText);
  return sections.join("\n\n");
}

async function* streamCli(
  provider: string, launch: string | ResolvedCliLaunch, args: readonly string[], input: string,
  parseFrame: ModelFrameParser, options: CliModelOptions, signal?: AbortSignal,
): AsyncIterable<ModelStreamChunk> {
  signal?.throwIfAborted();
  const target = typeof launch === "string" ? { command: launch, argvPrefix: [], envOverrides: undefined } : launch;
  const env = target.envOverrides ? { ...options.env, ...target.envOverrides } : options.env;
  const child = spawnCliProcess(target.command, [...target.argvPrefix, ...args], { ...options, env });
  let stderrTail = Buffer.alloc(0);
  let ioError: Error | undefined;
  let closed = false;
  let stopping = false;
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
    child.once("close", (code, signal) => { closed = true; done({ code, signal }); });
  });
  const stop = () => {
    if (stopping || closed) return;
    stopping = true;
    killProcessTree(child, (error) => { ioError ??= new Error("could not stop CLI: " + errorMessage(error)); });
  };
  const onAbort = () => { stop(); child.stdout.destroy(); };
  const ioFailed = (where: string, err: Error) => {
    ioError ??= new Error(where + ": " + err.message);
    stop();
  };
  child.on("error", (err) => ioFailed(stopping ? "could not stop CLI" : "spawn failed", err));
  child.stdin.on("error", (err) => ioFailed("stdin failed", err));
  child.stderr.on("error", (err) => ioFailed("stderr failed", err));
  child.stderr.on("data", (chunk: Buffer) => {
    const tail = chunk.subarray(-STDERR_TAIL_BYTES);
    stderrTail = Buffer.concat([stderrTail.subarray(Math.min(stderrTail.length, Math.max(0, stderrTail.length + tail.length - STDERR_TAIL_BYTES))), tail]);
  });
  signal?.addEventListener("abort", onAbort, { once: true });

  let hasReply = false;
  let completed = false;
  try {
    child.stdin.end(input, "utf8");
    for await (const frame of readJsonLines(child.stdout)) {
      signal?.throwIfAborted();
      const parsed = parseFrame(frame);
      if (!parsed) continue;
      for (const chunk of parsed.chunks) {
        if (chunk.kind === "delta" && chunk.text) hasReply = true;
        yield chunk;
      }
      if (parsed.completed) {
        completed = true;
        // The turn is complete even when the CLI keeps its pipes open for cleanup.
        stop();
        break;
      }
    }
    signal?.throwIfAborted();
    if (ioError) throw ioError;
    const result = await exit;
    signal?.throwIfAborted();
    if (ioError) throw ioError;
    if (!completed && result.code !== 0) {
      throw new Error(result.signal ? "terminated by " + result.signal : "exited with code " + result.code);
    }
    if (!hasReply) throw new Error("returned no reply text");
  } catch (err) {
    signal?.throwIfAborted();
    const detail = stripVTControlCharacters(stderrTail.toString("utf8")).trim();
    const message = errorMessage(ioError ?? err) + (detail ? "\n" + detail : "");
    throw new Error(provider + ": " + redactText(message, options.secrets));
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (!closed) stop();
  }
}

export function streamJsonInput(text: string): string {
  return JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } }) + "\n";
}

export function agyStreamJsonInput(text: string): string {
  return JSON.stringify({ event: "user", message: { role: "user", content: [{ type: "text", text }] } }) + "\n";
}

function effortArgs(provider: "claude" | "claude-carbon" | "agy", effort: ModelEffort = ""): readonly string[] {
  const { applied } = resolveEffectiveEffort(provider, effort);
  return applied ? ["--effort", applied] : [];
}

const BASE_CLAUDE_MCP_ALLOWED_TOOLS = ["Read", "Glob", "Grep", "mcp__herdr-bot__*"] as const;

function claudeToolArgs(mcpConfig: string | undefined, extraAllowedTools: readonly string[] = [],
  permissionMode: PermissionMode = "none"): readonly string[] {
  const extra = [...new Set(extraAllowedTools.map((rule) => rule.replace(/^ +| +$/g, "")).filter(Boolean))];
  if (mcpConfig) {
    const merged = new Set([...BASE_CLAUDE_MCP_ALLOWED_TOOLS, ...extra]);
    return ["--mcp-config", mcpConfig, "--allowedTools", [...merged].join(",")];
  }
  if (permissionMode !== "none") return extra.length ? ["--allowedTools", extra.join(",")] : [];
  if (extra.length === 0) return ["--tools", ""];

  const builtinNames = new Set<string>();
  for (const rule of extra) {
    const name = rule.split("(", 1)[0]!.replace(/^ +| +$/g, "");
    if (name && !name.startsWith("mcp__")) builtinNames.add(name);
  }
  return ["--tools", [...builtinNames].join(","), "--allowedTools", extra.join(",")];
}

export function claudeStreamArgs(model: string, frozenPrefix: string, options: ClaudeStreamJsonOptions, effort?: ModelEffort): readonly string[] {
  const path = options.mcpConfigPath;
  const mcpConfig = path && existsSync(path) ? path : undefined;
  const mode = options.permissionMode ?? "none";
  const prompts = mode === "none" ? ["none"] : ["host", "--permission-prompt-tool", "stdio"];
  return [
    ...STREAM_JSON_ARGS, "--verbose", "--include-partial-messages",
    ...(mode === "auto" ? ["--permission-mode", "auto"] : []), "--permission-prompts", ...prompts,
    ...claudeToolArgs(mcpConfig, options.extraAllowedTools, mode),
    "--no-session-persistence", "--settings", '{"disableAllHooks":true}',
    ...(options.strictMcp === false ? [] : ["--strict-mcp-config"]),
    ...(model ? ["--model", model] : []),
    ...effortArgs(options.providerId === "claude-carbon" ? "claude-carbon" : "claude", effort),
    "--append-system-prompt", frozenPrefix, ...(options.extraArgs ?? []),
  ];
}

function modelMetadata(provider: string, model: unknown): ModelStreamChunk[] {
  return typeof model === "string" && model.length > 0 ? [{ kind: "meta", provider, model }] : [];
}

function frameError(frame: JsonObject): string {
  return asText(jsonObject(frame.error)?.message) || asText(frame.error) || asText(frame.message);
}

export function streamJsonParser(provider: string, secrets?: readonly string[]): ModelFrameParser {
  let partial = "";
  let emittedText = false;
  let emittedThinking = false;
  const toolNames = new Map<string, string>();
  const startTool = (entry: JsonObject | undefined): ModelStreamChunk[] => {
    if (entry?.type !== "tool_use") return [];
    const id = asText(entry.id);
    const tool = asText(entry.name);
    if (!tool || (id && toolNames.has(id))) return [];
    if (id) toolNames.set(id, tool);
    const command = tool === "Bash" ? asText(jsonObject(entry.input)?.command) : "";
    const summary = redactText(stripVTControlCharacters(command), secrets).slice(0, 120);
    return [{ kind: "tool_event", payload: {
      ...(id ? { id } : {}), tool, ...(tool === "Bash" ? { tool_kind: "command_execution" } : {}),
      ...(summary ? { summary } : {}), state: "running",
    } }];
  };
  const delta = (text: string): ModelStreamChunk[] => {
    if (!text) return [];
    emittedText = true;
    return [{ kind: "delta", text }];
  };
  const thinkingDelta = (text: string): ModelStreamChunk[] => {
    if (!text) return [];
    emittedThinking = true;
    return [{ kind: "thinking_delta", text }];
  };
  return (frame) => {
    if (frame.type === "system" && frame.subtype === "init") return { chunks: modelMetadata(provider, frame.model) };
    if (frame.type === "stream_event") {
      const event = jsonObject(frame.event);
      if (event?.type === "message_start") {
        partial = "";
        emittedThinking = false;
      }
      if (event?.type === "content_block_start") return { chunks: startTool(jsonObject(event.content_block)) };
      const content = jsonObject(event?.delta);
      if (event?.type !== "content_block_delta") return;
      if (content?.type === "thinking_delta") return { chunks: thinkingDelta(asText(content.thinking)) };
      if (content?.type !== "text_delta") return;
      const text = asText(content.text);
      partial += text;
      return { chunks: delta(text) };
    }
    if (frame.type === "assistant") {
      const message = jsonObject(frame.message);
      const content: unknown = message?.content;
      const text = Array.isArray(content)
        ? content.map((block: unknown) => {
          const entry = jsonObject(block);
          return entry?.type === "text" ? asText(entry.text) : "";
        }).join("")
        : asText(content);
      const missing = text.startsWith(partial) ? text.slice(partial.length) : "";
      if (text) partial = "";
      const thinking = !emittedThinking && Array.isArray(content)
        ? content.map((block: unknown) => {
          const entry = jsonObject(block);
          return entry?.type === "thinking" ? asText(entry.thinking) : "";
        }).join("")
        : "";
      const reasoning = thinkingDelta(thinking);
      const tools = Array.isArray(content) ? content.flatMap((block) => startTool(jsonObject(block))) : [];
      emittedThinking = false;
      return { chunks: [...modelMetadata(provider, message?.model ?? frame.model), ...reasoning, ...delta(missing), ...tools] };
    }
    if (frame.type === "user") {
      const content = jsonObject(frame.message)?.content;
      if (!Array.isArray(content)) return;
      const chunks: ModelStreamChunk[] = [];
      for (const block of content) {
        const entry = jsonObject(block);
        if (entry?.type !== "tool_result") continue;
        const id = asText(entry.tool_use_id);
        const tool = toolNames.get(id);
        if (tool) chunks.push({ kind: "tool_event", payload: {
          id, tool, ...(tool === "Bash" ? { tool_kind: "command_execution" } : {}), state: entry.is_error === true ? "error" : "done",
        } });
      }
      return { chunks };
    }
    if (frame.type === "result") {
      const text = asText(frame.result);
      if (frame.is_error === true || asText(frame.subtype).startsWith("error")) {
        const errors = Array.isArray(frame.errors) ? frame.errors.map(asText).filter(Boolean).join("\n") : "";
        throw new Error(text || errors || frameError(frame) || "reported a failed result");
      }
      return { completed: true, chunks: emittedText ? [] : delta(text) };
    }
    if (frame.type === "error") throw new Error(frameError(frame) || "reported an error");
  };
}

function codexJsonParser(secrets?: readonly string[]): ModelFrameParser {
  const seen = new Map<string, string>();
  const reasoning = createCodexReasoning();
  return (frame) => {
    if (frame.type === "error" || frame.type === "turn.failed") {
      throw new Error(frameError(frame) || "reported a failed turn");
    }
    if (frame.type === "turn.completed") return { completed: true, chunks: [] };
    if (frame.type === "thread.started" || frame.type === "turn.started") return { chunks: modelMetadata("codex", frame.model) };
    const item = jsonObject(frame.item);
    if (!item) return;
    if (frame.type === "item.started" || frame.type === "item.completed") {
      const tool = codexToolEvent(frame.type === "item.started", item, secrets);
      if (tool) return { chunks: [tool] };
    }
    if (item.type === "reasoning" && frame.type === "item.started") return { chunks: [{ kind: "thinking_delta", text: "" }] };
    if (frame.type !== "item.updated" && frame.type !== "item.completed") return;
    const id = asText(item.id);
    const incremental = asText(item.delta) || asText(frame.delta);
    if (item.type === "reasoning") return { chunks: incremental
      ? reasoning.append(id, "content", 0, incremental) : reasoning.snapshot(item) };
    if (item.type !== "agent_message" && item.type !== "agentMessage") return;
    const previous = seen.get(id) ?? "";
    const snapshot = asText(item.text);
    const text = incremental
      || (snapshot.startsWith(previous) ? snapshot.slice(previous.length) : frame.type === "item.updated" ? snapshot : "");
    if (!text) return;
    seen.set(id, previous + text);
    return { chunks: [{ kind: "delta", text }] };
  };
}

export function agyJsonParser(secrets?: readonly string[]): ModelFrameParser {
  let emittedText = false;
  const toolNames = new Map<string, string>();
  const delta = (text: string): ModelStreamChunk[] => {
    if (!text) return [];
    emittedText = true;
    return [{ kind: "delta", text }];
  };
  return (frame) => {
    if (frame.event === "init") return { chunks: modelMetadata("agy", jsonObject(frame.init)?.model) };
    if (frame.event === "step_update") {
      const step = jsonObject(frame.step_update);
      const stepType = step?.step_type;
      const text = asText(step?.text_delta);
      const thinking = asText(step?.thinking_delta) || (stepType === "thinking" || stepType === "thought" ? text : "");
      const chunks: ModelStreamChunk[] = thinking ? [{ kind: "thinking_delta", text: thinking }] : [];
      if (step && (stepType === "tool_call" || stepType === "tool_result")) {
        const id = asText(step.tool_call_id) || asText(step.tool_use_id) || asText(step.id) || asText(step.step_id);
        const tool = asText(step.tool_name) || asText(step.name) || asText(step.tool) || toolNames.get(id);
        if (id && tool && stepType === "tool_call") toolNames.set(id, tool);
        if (stepType === "tool_result") toolNames.delete(id);
        const input = jsonObject(step.input) ?? jsonObject(step.args) ?? jsonObject(step.parameters);
        const command = tool === "run_command" ? asText(input?.command) || asText(step.command) : "";
        const summary = redactText(stripVTControlCharacters(command), secrets).slice(0, 120);
        const failed = step.is_error === true || step.status === "ERROR" || step.status === "failed" || Boolean(asText(step.error));
        if (tool) chunks.push({ kind: "tool_event", payload: {
          ...(id ? { id } : {}), tool, ...(tool === "run_command" ? { tool_kind: "command_execution" } : {}),
          ...(summary ? { summary } : {}), state: stepType === "tool_call" ? "running" : failed ? "error" : "done",
        } });
      }
      if (stepType === "agent_response" || !stepType) chunks.push(...delta(text));
      return { chunks };
    }
    if (frame.event === "result") {
      const result = jsonObject(frame.result);
      if (!result) return;
      const error = asText(result.error);
      if (result.status === "ERROR" || error) throw new Error(error || "reported a failed result");
      return { completed: true, chunks: emittedText ? [] : delta(asText(result.response)) };
    }
  };
}

const STREAM_JSON_ARGS = ["-p", "--input-format", "stream-json", "--output-format", "stream-json"] as const;
export const AGY_FALLBACK = "/opt/homebrew/bin/agy";

function findAgy(path?: string): string | undefined {
  const command = findExecutableInPath("agy", path);
  if (command) return command;
  try { accessSync(AGY_FALLBACK, constants.X_OK); return statSync(AGY_FALLBACK).isFile() ? AGY_FALLBACK : undefined; }
  catch { return undefined; }
}

export function agyStreamArgs(model: string, effort?: ModelEffort): readonly string[] {
  return ["--output-format", "stream-json", "--disable-slash-commands",
    ...(model ? ["--model", model] : []), ...effortArgs("agy", effort)];
}

export class ClaudeStreamJsonModelProvider implements ModelProvider {
  readonly id: string;

  constructor(private readonly options: ClaudeStreamJsonOptions = {}) {
    this.id = options.providerId ?? "claude";
  }

  stream(request: ModelStreamRequest, signal?: AbortSignal): AsyncIterable<ModelStreamChunk> {
    const mode = this.options.permissionMode ?? "none";
    if (mode !== "none") throw new Error(this.id + ": " + mode + " mode requires an interactive CLI session");
    const args = claudeStreamArgs(request.model ?? "", request.frozenPrefix, this.options, request.effort);
    return streamCli(this.id, this.options.launch ?? this.options.binary ?? "claude", args, streamJsonInput(buildClaudePromptBody(request)),
      streamJsonParser(this.id, this.options.secrets), this.options, signal);
  }
}

export class CodexExecJsonModelProvider implements ModelProvider {
  readonly id = "codex";

  constructor(private readonly options: CliModelOptions = {}) {}

  stream(request: ModelStreamRequest, signal?: AbortSignal): AsyncIterable<ModelStreamChunk> {
    const { applied } = resolveEffectiveEffort("codex", request.effort ?? "");
    const args = ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "-s", "read-only",
      ...(request.model ? ["-m", request.model] : []),
      ...(applied ? ["-c", 'model_reasoning_effort="' + applied + '"'] : []), "-"];
    return streamCli(this.id, this.options.launch ?? this.options.binary ?? "codex", args, request.frozenPrefix + "\n\n" + buildClaudePromptBody(request),
      codexJsonParser(this.options.secrets), this.options, signal);
  }
}

export class AgyStreamJsonModelProvider implements ModelProvider {
  readonly id = "agy";

  constructor(private readonly options: CliModelOptions = {}) {}

  stream(request: ModelStreamRequest, signal?: AbortSignal): AsyncIterable<ModelStreamChunk> {
    const launch = this.options.launch ?? this.options.binary ?? findAgy(this.options.env?.PATH) ?? "agy";
    const fullPrompt = request.frozenPrefix + "\n\n" + buildClaudePromptBody(request);
    const args = [...agyStreamArgs(request.model ?? "", request.effort), "-p=" + fullPrompt];
    return streamCli(this.id, launch, args, "", agyJsonParser(this.options.secrets), this.options, signal);
  }
}
