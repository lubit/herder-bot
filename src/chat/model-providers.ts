import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import {
  collectRuntimeSecrets, modelConfigSchema, ModelProviderIdSchema, resolveGatewayConfig, resolveModelConfig,
  type BotConfig, type ModelConfig, type ModelProviderId, type ModelSelection, type ResolvedGatewayConfig,
} from "../core/config.ts";
import { redactText } from "../core/redact.ts";
import type { MemoryMcpService } from "../memory/mcp-server.ts";
import type { ControlPlane } from "../worker/control-plane.ts";
import type { ModelProvider, ModelStreamChunk, ModelStreamRequest, SendChatRequest } from "./contracts.ts";
import { PersistentCliPool, type PersistentSessionSpec } from "./cli-session-pool.ts";
import { GatewayStreamModelProvider, type GatewayToolContext } from "./gateway-provider.ts";

export interface DeterministicModelOptions {
  readonly chunkDelayMs?: number;
  readonly responseBuilder?: (request: ModelStreamRequest) => readonly string[];
  readonly extraCardsBuilder?: (request: ModelStreamRequest) => readonly ModelStreamChunk[];
}

export class DeterministicStreamModelProvider implements ModelProvider {
  readonly id = "deterministic";
  private readonly chunkDelayMs: number;
  private readonly responseBuilder: (request: ModelStreamRequest) => readonly string[];
  private readonly extraCardsBuilder?: (request: ModelStreamRequest) => readonly ModelStreamChunk[];
  private readonly captured: ModelStreamRequest[] = [];

  constructor(options?: DeterministicModelOptions) {
    this.chunkDelayMs = options?.chunkDelayMs ?? 0;
    this.responseBuilder = options?.responseBuilder ?? ((req) => [
      `Understood: ${req.userText}`,
      req.contextRefs.length > 0 ? ` [context: ${req.contextRefs.map((r) => `${r.kind}:${r.id}`).join(", ")}]` : "",
    ].filter((part) => part.length > 0));
    this.extraCardsBuilder = options?.extraCardsBuilder;
  }

  get capturedRequests(): readonly ModelStreamRequest[] {
    return this.captured;
  }

  async *stream(request: ModelStreamRequest, signal?: AbortSignal): AsyncIterable<ModelStreamChunk> {
    this.captured.push(request);
    for (const part of this.responseBuilder(request)) {
      if (signal?.aborted) return;
      if (this.chunkDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.chunkDelayMs));
      if (signal?.aborted) return;
      yield { kind: "delta", text: part };
    }
    if (this.extraCardsBuilder) {
      for (const card of this.extraCardsBuilder(request)) {
        if (signal?.aborted) return;
        yield card;
      }
    }
  }
}

interface CliModelOptions {
  readonly binary?: string;
  readonly cwd?: string;
  readonly secrets?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

export interface ClaudeStreamJsonOptions extends CliModelOptions {
  readonly strictMcp?: boolean;
  readonly extraArgs?: readonly string[];
  readonly providerId?: string;
  readonly mcpConfigPath?: string;
}

export function buildFollowUpPromptBody(request: ModelStreamRequest): string {
  const dynamic = request.dynamicContext.trim();
  return dynamic.length > 0 ? `${dynamic}\n\n### Current Message\n${request.userText}` : request.userText;
}

export function buildClaudePromptBody(request: ModelStreamRequest): string {
  const sections: string[] = [];
  if (request.dynamicContext.trim().length > 0) {
    sections.push(request.dynamicContext.trim());
  }
  if (request.history.length > 0) {
    const historyLines = request.history.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`);
    sections.push(["### Conversation History", ...historyLines].join("\n"));
  }
  sections.push(sections.length > 0 ? `### Current Message\n${request.userText}` : request.userText);
  return sections.join("\n\n");
}

type JsonObject = Record<string, unknown>;
interface ParsedModelFrame {
  readonly chunks: readonly ModelStreamChunk[];
  readonly completed?: true;
}
type ModelFrameParser = (frame: JsonObject) => ParsedModelFrame | undefined;

function jsonObject(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseJsonLine(line: string): JsonObject | undefined {
  if (!line.trimStart().startsWith("{")) return;
  try { return jsonObject(JSON.parse(line)); } catch { return; }
}

async function* readJsonLines(stdout: Readable): AsyncIterable<JsonObject> {
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  for await (const chunk of stdout) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const frame = parseJsonLine(line);
      if (frame) yield frame;
    }
  }
  const frame = parseJsonLine(buffer + decoder.decode());
  if (frame) yield frame;
}

const STDERR_TAIL_BYTES = 4096;

async function* streamCli(
  provider: string, binary: string, args: readonly string[], input: string,
  parseFrame: ModelFrameParser, options: CliModelOptions, signal?: AbortSignal,
): AsyncIterable<ModelStreamChunk> {
  signal?.throwIfAborted();
  // Some CLI launchers spawn a native worker that shares their process group.
  const hasProcessGroup = process.platform !== "win32";
  const child = spawn(binary, args, {
    cwd: options.cwd, detached: hasProcessGroup, stdio: ["pipe", "pipe", "pipe"],
    ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
  });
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
    try {
      if (child.pid === undefined) return;
      if (hasProcessGroup) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          // macOS can report EPERM for a group whose leader is already exiting.
        }
      }
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        ioError ??= new Error("could not stop CLI: " + errorMessage(error));
      }
    } finally {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    }
  };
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
  signal?.addEventListener("abort", stop, { once: true });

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
    signal?.removeEventListener("abort", stop);
    if (!closed) stop();
  }
}

function streamJsonInput(text: string): string {
  return JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } }) + "\n";
}

function agyStreamJsonInput(text: string): string {
  return JSON.stringify({ event: "user", message: { role: "user", content: [{ type: "text", text }] } }) + "\n";
}

function claudeStreamArgs(model: string, frozenPrefix: string, options: ClaudeStreamJsonOptions): string[] {
  const mcpConfig = options.mcpConfigPath;
  return [
    ...STREAM_JSON_ARGS, "--verbose", "--include-partial-messages", "--permission-prompts", "none",
    ...(mcpConfig && existsSync(mcpConfig)
      ? ["--mcp-config", mcpConfig, "--allowedTools", "Read,Glob,Grep,mcp__herdr-bot__*"] : ["--tools", ""]),
    "--no-session-persistence", "--settings", '{"disableAllHooks":true}',
    ...(options.strictMcp === false ? [] : ["--strict-mcp-config"]),
    ...(model ? ["--model", model] : []),
    "--append-system-prompt", frozenPrefix, ...(options.extraArgs ?? []),
  ];
}

function modelMetadata(provider: string, model: unknown): ModelStreamChunk[] {
  return typeof model === "string" && model.length > 0 ? [{ kind: "meta", provider, model }] : [];
}

function frameError(frame: JsonObject): string {
  return asText(jsonObject(frame.error)?.message) || asText(frame.error) || asText(frame.message);
}

function streamJsonParser(provider: string): ModelFrameParser {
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
    return [{ kind: "tool_event", payload: { ...(id ? { id } : {}), tool, state: "running" } }];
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
        if (tool) chunks.push({ kind: "tool_event", payload: { id, tool, state: entry.is_error === true ? "error" : "done" } });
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
  return (frame) => {
    if (frame.type === "error" || frame.type === "turn.failed") {
      throw new Error(frameError(frame) || "reported a failed turn");
    }
    if (frame.type === "turn.completed") return { completed: true, chunks: [] };
    if (frame.type === "thread.started" || frame.type === "turn.started") return { chunks: modelMetadata("codex", frame.model) };
    const item = jsonObject(frame.item);
    if ((item?.type === "command_execution" || item?.type === "mcp_tool_call" || item?.type === "file_change")
      && (frame.type === "item.started" || frame.type === "item.completed")) {
      const id = asText(item.id);
      const tool = asText(item.tool) || asText(item.name) || item.type;
      const paths = Array.isArray(item.changes) ? item.changes.map((change) => asText(jsonObject(change)?.path)).filter(Boolean) : [];
      const description = asText(item.command) || asText(item.path) || paths.join(", ");
      const summary = redactText(stripVTControlCharacters(description), secrets).slice(0, 120);
      const failed = item.status === "failed" || (typeof item.exit_code === "number" && item.exit_code > 0);
      return { chunks: [{ kind: "tool_event", payload: {
        ...(id ? { id } : {}), tool, ...(summary ? { summary } : {}),
        state: frame.type === "item.started" ? "running" : failed ? "error" : "done",
      } }] };
    }
    if ((item?.type !== "agent_message" && item?.type !== "reasoning")
      || (frame.type !== "item.updated" && frame.type !== "item.completed")) return;
    const id = asText(item.id);
    const previous = seen.get(id) ?? "";
    const snapshot = asText(item.text);
    const text = asText(item.delta) || asText(frame.delta)
      || (snapshot.startsWith(previous) ? snapshot.slice(previous.length) : frame.type === "item.updated" ? snapshot : "");
    if (!text) return;
    seen.set(id, previous + text);
    return { chunks: [{ kind: item.type === "reasoning" ? "thinking_delta" : "delta", text }] };
  };
}

function agyJsonParser(): ModelFrameParser {
  let emittedText = false;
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
        const tool = asText(step.tool_name) || asText(step.name) || asText(step.tool);
        const id = asText(step.tool_call_id) || asText(step.tool_use_id) || asText(step.id) || asText(step.step_id);
        const failed = step.is_error === true || step.status === "ERROR" || step.status === "failed" || Boolean(asText(step.error));
        if (tool) chunks.push({ kind: "tool_event", payload: {
          ...(id ? { id } : {}), tool, state: stepType === "tool_call" ? "running" : failed ? "error" : "done",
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
const AGY_FALLBACK = "/opt/homebrew/bin/agy";
const CLAUDE_CARBON_FALLBACK = join(homedir(), ".local", "share", "claude-carbon", "outputs", "claude-carbon");

function findExecutable(command: string, fallback?: string, path = process.env.PATH ?? "/usr/bin:/bin"): string | undefined {
  const candidates = path.split(delimiter).map((dir) => resolve(dir, command));
  if (fallback) candidates.push(fallback);
  return candidates.find((path) => {
    try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
  });
}

export class ClaudeStreamJsonModelProvider implements ModelProvider {
  readonly id: string;

  constructor(private readonly options: ClaudeStreamJsonOptions = {}) {
    this.id = options.providerId ?? "claude";
  }

  stream(request: ModelStreamRequest, signal?: AbortSignal): AsyncIterable<ModelStreamChunk> {
    const args = claudeStreamArgs(request.model ?? "", request.frozenPrefix, this.options);
    return streamCli(this.id, this.options.binary ?? "claude", args, streamJsonInput(buildClaudePromptBody(request)),
      streamJsonParser(this.id), this.options, signal);
  }
}

export class CodexExecJsonModelProvider implements ModelProvider {
  readonly id = "codex";

  constructor(private readonly options: CliModelOptions = {}) {}

  stream(request: ModelStreamRequest, signal?: AbortSignal): AsyncIterable<ModelStreamChunk> {
    const args = ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "-s", "read-only",
      ...(request.model ? ["-m", request.model] : []), "-"];
    return streamCli(this.id, this.options.binary ?? "codex", args, request.frozenPrefix + "\n\n" + buildClaudePromptBody(request),
      codexJsonParser(this.options.secrets), this.options, signal);
  }
}

export class AgyStreamJsonModelProvider implements ModelProvider {
  readonly id = "agy";

  constructor(private readonly options: CliModelOptions = {}) {}

  stream(request: ModelStreamRequest, signal?: AbortSignal): AsyncIterable<ModelStreamChunk> {
    const binary = this.options.binary ?? findExecutable("agy", AGY_FALLBACK, this.options.env?.PATH) ?? "agy";
    const fullPrompt = request.frozenPrefix + "\n\n" + buildClaudePromptBody(request);
    const args = ["--output-format", "stream-json", "--disable-slash-commands",
      ...(request.model ? ["--model", request.model] : []), "-p=" + fullPrompt];
    return streamCli(this.id, binary, args, "", agyJsonParser(), this.options, signal);
  }
}

const PROVIDER_DESCRIPTIONS = {
  auto: { label: "Auto (网关优先)", models: [] },
  gateway: { label: "Gateway API", models: [] },
  claude: { label: "Claude Code", models: ["sonnet", "opus", "haiku"] },
  "claude-carbon": { label: "Claude Carbon", models: ["sonnet", "opus", "haiku"] },
  codex: { label: "Codex", models: ["gpt-5.4", "o3"] },
  agy: { label: "Antigravity", models: ["gemini-4-neon-high", "claude-sonnet-5-5-medium", "claude-opus-5-5-high"] },
  deterministic: { label: "Deterministic", models: [] },
} as const;

const CLI_PROVIDERS = ["claude", "claude-carbon", "codex", "agy"] as const;
type CliProviderId = typeof CLI_PROVIDERS[number];
const CLI_FALLBACKS: Readonly<Record<CliProviderId, string | undefined>> = {
  claude: undefined, "claude-carbon": CLAUDE_CARBON_FALLBACK, codex: undefined, agy: AGY_FALLBACK,
};

function carbonEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { NO_PROXY = "", no_proxy = "" } = { ...process.env, ...env };
  const exceptions = [...NO_PROXY.split(","), ...no_proxy.split(","), "localhost", "127.0.0.1", "::1"];
  const noProxy = [...new Set(exceptions.map((entry) => entry.trim()).filter(Boolean))].join(",");
  return { ...env, NO_PROXY: noProxy, no_proxy: noProxy, LITELLM_LOCAL_MODEL_COST_MAP: "True" };
}

export interface ProviderRegistryOptions extends Omit<CliModelOptions, "binary"> {
  readonly modelProvider?: ModelProvider;
  readonly modelConfigPath?: string;
  readonly gateway?: ResolvedGatewayConfig | null;
  readonly mcpConfigPath?: string;
  readonly toolContext?: GatewayToolContext;
  readonly fetchImpl?: typeof fetch;
  readonly detectExecutable?: (command: string, fallback?: string) => string | undefined;
  readonly persistent?: boolean;
  readonly sessionIdleMs?: number;
  readonly maxSessions?: number;
}

export interface WarmSessionInput {
  readonly chatId: string;
  readonly frozenPrefix: string;
  readonly prefixHash: string;
  readonly provider?: string;
  readonly model?: string;
}

export interface ModelCatalog {
  readonly active: { readonly provider: string; readonly model: string };
  readonly providers: readonly {
    readonly id: ModelProviderId; readonly label: string; readonly installed: boolean; readonly models: readonly string[];
  }[];
}

export type TurnModel = ModelCatalog["active"] & {
  readonly adapter?: ModelProvider;
  readonly timeoutMs: number;
};

const modelFileSelectionSchema = modelConfigSchema.pick({ provider: true, model: true });

export class ProviderRegistry {
  private active: ModelCatalog["active"];
  private readonly modelConfigPath?: string;
  private diskSelection: ModelSelection;
  private modelFileVersion?: string;
  private readonly deterministic = new DeterministicStreamModelProvider();
  private readonly gateway: ModelProvider;
  private readonly pool?: PersistentCliPool;
  private readonly auto: ModelProvider = { id: "auto", stream: (request, signal) => this.streamAuto(request, signal) };

  constructor(
    private readonly config: ModelConfig = modelConfigSchema.parse({}),
    private readonly options: ProviderRegistryOptions = {},
  ) {
    const provider = options.modelProvider?.id ?? config.provider;
    this.active = { provider, model: provider === config.provider ? config.model : "" };
    this.diskSelection = { provider: config.provider, model: config.model };
    if (!options.modelProvider && !(options.env ?? process.env).HERDR_BOT_MODEL?.trim()) {
      this.modelConfigPath = options.modelConfigPath;
    }
    if (options.persistent) {
      this.pool = new PersistentCliPool({
        idleTtlMs: options.sessionIdleMs ?? config.session_idle_ms,
        maxSessions: options.maxSessions,
      });
    }
    this.gateway = options.gateway ? new GatewayStreamModelProvider({
      config: options.gateway, toolContext: options.toolContext, fetchImpl: options.fetchImpl, secrets: options.secrets,
    }) : {
      id: "gateway",
      async *stream() {
        throw new Error("gateway: not configured. Set [gateway] in bot.toml or HERDR_BOT_GATEWAY_URL / ANTHROPIC_BASE_URL / OPENAI_BASE_URL.");
      },
    };
  }

  catalog(): ModelCatalog {
    this.refreshModelSelection();
    const installed = {
      gateway: Boolean(this.options.gateway), deterministic: true,
      claude: this.hasCli("claude"), "claude-carbon": this.hasCli("claude-carbon"),
      codex: this.hasCli("codex"), agy: this.hasCli("agy"),
    };
    return {
      active: this.active,
      providers: ModelProviderIdSchema.options.map((id) => ({
        id, ...PROVIDER_DESCRIPTIONS[id],
        models: id === "gateway" ? this.options.gateway?.models ?? [] : PROVIDER_DESCRIPTIONS[id].models,
        installed: id === "auto" ? installed.gateway || CLI_PROVIDERS.some((cli) => installed[cli]) : installed[id],
      })),
    };
  }

  select(selection: ModelSelection): ModelSelection {
    this.refreshModelSelection();
    const active = { ...selection };
    this.active = active;
    return active;
  }

  forTurn(input: Pick<SendChatRequest, "provider" | "model">): TurnModel {
    this.refreshModelSelection();
    const provider = input.provider ?? this.active.provider;
    const model = input.model ?? (provider === this.active.provider ? this.active.model : "");
    const adapter = this.adapter(provider);
    return { provider, model, adapter, timeoutMs: this.config.timeout_ms };
  }

  private refreshModelSelection(): void {
    if (!this.modelConfigPath) return;
    try {
      const stat = statSync(this.modelConfigPath, { throwIfNoEntry: false });
      if (!stat?.isFile()) {
        this.modelFileVersion = undefined;
        return;
      }
      const version = stat.ino + ":" + stat.mtimeMs + ":" + stat.ctimeMs;
      if (version === this.modelFileVersion) return;
      const source = readFileSync(this.modelConfigPath, "utf8");
      this.modelFileVersion = version;
      const config = Bun.TOML.parse(source) as { model?: unknown };
      const { provider, model } = modelFileSelectionSchema.parse(config.model === undefined ? {} : config.model);
      if (provider !== this.diskSelection.provider || model !== this.diskSelection.model) {
        this.diskSelection = { provider, model };
        this.active = this.diskSelection;
      }
    } catch {
      // A partial or invalid external edit must leave the last valid selection active.
    }
  }

  private adapter(provider: string): ModelProvider | undefined {
    if (this.options.modelProvider?.id === provider) return this.options.modelProvider;
    switch (provider) {
      case "auto": return this.auto;
      case "gateway": return this.gateway;
      case "deterministic": return this.deterministic;
      case "claude": case "claude-carbon": case "codex": case "agy":
        return this.cliAdapter(provider, this.detectCli(provider));
    }
  }

  private detectCli(id: CliProviderId): string | undefined {
    const fallback = CLI_FALLBACKS[id];
    return this.options.detectExecutable
      ? this.options.detectExecutable(id, fallback) : findExecutable(id, fallback, this.options.env?.PATH);
  }

  private hasCli(id: CliProviderId): boolean {
    return this.options.modelProvider?.id === id || this.detectCli(id) !== undefined;
  }

  warm(input: WarmSessionInput): void {
    if (!this.pool) return;
    this.refreshModelSelection();
    const requested = input.provider ?? this.active.provider;
    const model = input.model ?? (requested === this.active.provider ? this.active.model : "");
    let cliId: CliProviderId | undefined;
    let binary: string | undefined;
    if (requested === "auto") {
      if (this.options.gateway) return;
      for (const id of CLI_PROVIDERS) {
        if (this.options.modelProvider?.id === id) return;
        const found = this.detectCli(id);
        if (found) { cliId = id; binary = found; break; }
      }
    } else if ((CLI_PROVIDERS as readonly string[]).includes(requested) && this.options.modelProvider?.id !== requested) {
      cliId = requested as CliProviderId;
      binary = this.detectCli(cliId);
    }
    if (!cliId || !binary) return;
    this.pool.warm(input.chatId, this.sessionSpec(cliId, binary, model, input.frozenPrefix, input.prefixHash));
  }

  closeChat(chatId: string): void {
    this.pool?.closeChat(chatId);
  }

  closeAll(): void {
    this.pool?.closeAll();
  }

  private sessionSpec(id: CliProviderId, binary: string, model: string, frozenPrefix: string, prefixHash: string): PersistentSessionSpec {
    const cwd = this.options.cwd ?? "";
    const mcpActive = Boolean(this.options.mcpConfigPath && existsSync(this.options.mcpConfigPath));
    const mcpKey = mcpActive ? this.options.mcpConfigPath! : "";
    const key = JSON.stringify([id, binary, model, prefixHash, cwd, mcpKey, this.config.strict_mcp]);
    if (id === "codex") {
      return {
        kind: "codex-app-server",
        provider: "codex",
        key,
        binary,
        model,
        frozenPrefix,
        cwd: this.options.cwd,
        env: this.options.env,
        secrets: this.options.secrets,
        formatInput: (req, isFirst) => (isFirst ? buildClaudePromptBody(req) : buildFollowUpPromptBody(req)),
      };
    }
    if (id === "agy") {
      return {
        kind: "ndjson",
        provider: "agy",
        key,
        binary,
        args: ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands",
          ...(model ? ["--model", model] : [])],
        cwd: this.options.cwd,
        env: this.options.env,
        secrets: this.options.secrets,
        createParser: () => agyJsonParser(),
        formatInput: (req, isFirst) => agyStreamJsonInput(
          isFirst ? req.frozenPrefix + "\n\n" + buildClaudePromptBody(req) : buildFollowUpPromptBody(req),
        ),
      };
    }
    const env = id === "claude-carbon" ? carbonEnv(this.options.env) : this.options.env;
    const args = claudeStreamArgs(model, frozenPrefix, {
      ...this.options, providerId: id, strictMcp: this.config.strict_mcp, env,
    });
    return {
      kind: "ndjson",
      provider: id,
      key,
      binary,
      args,
      cwd: this.options.cwd,
      env,
      secrets: this.options.secrets,
      createParser: () => streamJsonParser(id),
      formatInput: (req, isFirst) => streamJsonInput(isFirst ? buildClaudePromptBody(req) : buildFollowUpPromptBody(req)),
    };
  }

  private cliAdapter(id: CliProviderId, binary?: string): ModelProvider {
    const resolvedBinary = binary ?? id;
    if (this.pool) {
      const pool = this.pool;
      return {
        id,
        stream: (request, signal) => pool.stream(
          request.chatId,
          this.sessionSpec(id, resolvedBinary, request.model ?? "", request.frozenPrefix, request.prefixHash),
          request,
          signal,
        ),
      };
    }
    const options = { ...this.options, binary: resolvedBinary };
    if (id === "codex") return new CodexExecJsonModelProvider(options);
    if (id === "agy") return new AgyStreamJsonModelProvider(options);
    return new ClaudeStreamJsonModelProvider({
      ...options, providerId: id, strictMcp: this.config.strict_mcp,
      env: id === "claude-carbon" ? carbonEnv(options.env) : options.env,
    });
  }

  private async *streamAuto(request: ModelStreamRequest, signal?: AbortSignal): AsyncIterable<ModelStreamChunk> {
    signal?.throwIfAborted();
    let target: ModelProvider | undefined;
    if (this.options.gateway) {
      target = this.adapter("gateway");
    } else {
      for (const id of CLI_PROVIDERS) {
        const injected = this.options.modelProvider;
        if (injected?.id === id) {
          target = injected;
          break;
        }
        const binary = this.detectCli(id);
        if (binary) {
          target = this.cliAdapter(id, binary);
          break;
        }
      }
    }
    if (!target) throw new Error("auto: no available model provider. Configure a gateway or install Claude Code, Claude Carbon, Codex or Antigravity.");
    yield { kind: "meta", provider: target.id, model: request.model || (target.id === "gateway" ? this.options.gateway?.model ?? "" : "") };
    yield* target.stream(request, signal);
  }
}

export interface CreateProviderRegistryOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly mcpConfigPath?: string;
  readonly memoryService?: MemoryMcpService;
  readonly controlPlane?: ControlPlane;
  readonly fetchImpl?: typeof fetch;
  readonly modelProvider?: ModelProvider;
  readonly persistent?: boolean;
  readonly sessionIdleMs?: number;
  readonly maxSessions?: number;
}

export function createProviderRegistry(config: BotConfig, options?: CreateProviderRegistryOptions): ProviderRegistry {
  const env = options?.env ?? process.env;
  const secrets = collectRuntimeSecrets(config, env);
  return new ProviderRegistry(resolveModelConfig(config.bot.model, env), {
    ...options, env, secrets, gateway: resolveGatewayConfig(config.bot.gateway, env),
    modelConfigPath: join(config.botDir, "bot.toml"),
    mcpConfigPath: options?.mcpConfigPath ?? join(config.botDir, ".mcp.json"),
    toolContext: {
      botDir: config.botDir, cwd: options?.cwd ?? config.botDir, secrets,
      memoryService: options?.memoryService, controlPlane: options?.controlPlane,
    },
  });
}
