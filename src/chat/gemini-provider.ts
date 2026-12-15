import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Readable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import type { ResolvedCliLaunch } from "../core/herdr-agents.ts";
import { redactText } from "../core/redact.ts";
import {
  asObject, asText, errorMessage, killProcessTree, spawnCliProcess, STDERR_TAIL_BYTES,
  type CliProcessOptions, type ParsedFrame,
} from "./cli-session-pool.ts";
import type { ModelProvider, ModelStreamChunk, ModelStreamRequest } from "./contracts.ts";

export const MAX_GEMINI_STDIN_BYTES = 4 * 1024 * 1024;
const DEFAULT_NATURAL_EXIT_GRACE_MS = 2_000;
const DEFAULT_SIGTERM_GRACE_MS = 500;
const MAX_DIAGNOSTIC_LINES = 8;

type JsonObject = Record<string, unknown>;
export type GeminiFrameParser = (frame: JsonObject) => ParsedFrame | undefined;

export interface GeminiStreamJsonOptions extends CliProcessOptions {
  readonly binary?: string; readonly launch?: ResolvedCliLaunch; readonly extraArgs?: readonly string[];
  readonly maxInputBytes?: number; readonly naturalExitGraceMs?: number; readonly sigtermGraceMs?: number;
}

export function geminiStreamArgs(model: string, extraArgs?: readonly string[]): readonly string[] {
  const trimmed = model.trim();
  return Object.freeze([
    "-p", "", "-o", "stream-json", "--approval-mode", "plan", "--skip-trust",
    ...(trimmed ? ["-m", trimmed] : []), ...(extraArgs ?? []),
  ]);
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

const joinSections = (parts: readonly string[]): string => parts.filter((part) => part.length > 0).join("\n\n");

export function buildGeminiPrompt(request: ModelStreamRequest, maxBytes = MAX_GEMINI_STDIN_BYTES): string {
  const prefix = request.frozenPrefix.trim();
  const dynamic = request.dynamicContext.trim();
  const current = prefix || dynamic || request.history.length > 0 ? `### Current Message\n${request.userText}` : request.userText;
  const historyLines = request.history.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`);

  const render = (lines: readonly string[], truncated: boolean): string => {
    const histBlock = lines.length > 0
      ? ["### Conversation History", ...(truncated ? ["[older history truncated]"] : []), ...lines].join("\n")
      : (truncated ? "### Conversation History\n[older history truncated]" : "");
    return joinSections([prefix, dynamic, histBlock, current]);
  };

  const full = render(historyLines, false);
  if (Buffer.byteLength(full, "utf8") <= maxBytes) return full;
  for (let drop = 1; drop <= historyLines.length; drop++) {
    const candidate = render(historyLines.slice(drop), true);
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) return candidate;
  }
  if (Buffer.byteLength(current, "utf8") >= maxBytes) return truncateUtf8(request.userText, maxBytes);

  const clippedPrefix = truncateUtf8(prefix, Math.max(0, maxBytes - Buffer.byteLength(current, "utf8") - 4));
  const rem = Math.max(0, maxBytes - Buffer.byteLength(joinSections([clippedPrefix, current]), "utf8") - 2);
  return truncateUtf8(joinSections([clippedPrefix, rem > 0 ? truncateUtf8(dynamic, rem) : "", current]), maxBytes);
}

function dedupText(emitted: string, incoming: string, isDelta: boolean): { readonly next: string; readonly diff: string } {
  if (!incoming) return { next: emitted, diff: "" };
  if (isDelta) return { next: emitted + incoming, diff: incoming };
  if (emitted && incoming.startsWith(emitted)) return { next: incoming, diff: incoming.slice(emitted.length) };
  if (emitted && (incoming === emitted || emitted.endsWith(incoming))) return { next: emitted, diff: "" };
  return { next: emitted + incoming, diff: incoming };
}

function cleanSnippet(value: unknown, maxLen: number, secrets?: readonly string[]): string {
  const raw = typeof value === "string"
    ? value
    : (value !== undefined && value !== null ? (() => { try { return JSON.stringify(value); } catch { return ""; } })() : "");
  return redactText(stripVTControlCharacters(raw), secrets).trim().slice(0, maxLen);
}

export function geminiJsonParser(secrets?: readonly string[]): GeminiFrameParser {
  let emittedText = "";
  let emittedThinking = "";
  const activeTools = new Map<string, string>();

  return (frame: JsonObject): ParsedFrame | undefined => {
    const type = asText(frame.type);
    if (type === "init") {
      const model = asText(frame.model);
      return model ? { chunks: [{ kind: "meta", provider: "gemini", model }] } : undefined;
    }
    if (type === "message") {
      if (asText(frame.role) !== "assistant") return undefined;
      const isDelta = frame.delta === true;
      if (typeof frame.content === "string") {
        const { next, diff } = dedupText(emittedText, frame.content, isDelta);
        emittedText = next;
        return diff ? { chunks: [{ kind: "delta", text: diff }] } : undefined;
      }
      if (!Array.isArray(frame.content)) return undefined;
      const chunks: ModelStreamChunk[] = [];
      for (const rawBlock of frame.content) {
        const block = asObject(rawBlock);
        if (!block) continue;
        const bType = asText(block.type).toLowerCase();
        const blockDelta = isDelta || block.delta === true;
        if (bType === "thought" || bType === "thinking" || block.thought === true) {
          const text = asText(block.text) || asText(block.thinking) || (typeof block.thought === "string" ? block.thought : "");
          const { next, diff } = dedupText(emittedThinking, text, blockDelta);
          emittedThinking = next;
          if (diff) chunks.push({ kind: "thinking_delta", text: diff });
        } else if (bType === "text" || (!bType && typeof block.text === "string")) {
          const { next, diff } = dedupText(emittedText, asText(block.text), blockDelta);
          emittedText = next;
          if (diff) chunks.push({ kind: "delta", text: diff });
        }
      }
      return chunks.length > 0 ? { chunks } : undefined;
    }
    if (type === "tool_use") {
      const id = asText(frame.tool_id) || asText(frame.id) || undefined;
      const tool = asText(frame.tool_name) || asText(frame.name) || "tool";
      if (id) activeTools.set(id, tool);
      const summary = cleanSnippet(frame.parameters ?? frame.input ?? frame.args, 120, secrets);
      return { chunks: [{ kind: "tool_event", payload: { ...(id ? { id } : {}), tool,
        ...(tool === "run_shell_command" ? { tool_kind: "command_execution" } : {}), ...(summary ? { summary } : {}), state: "running" } }] };
    }
    if (type === "tool_result") {
      const id = asText(frame.tool_id) || asText(frame.id) || undefined;
      const tool = asText(frame.tool_name) || asText(frame.name) || (id ? activeTools.get(id) : undefined) || "tool";
      if (id) activeTools.delete(id);
      const isError = asText(frame.status).toLowerCase() === "error" || frame.is_error === true || Boolean(frame.error);
      const detail = cleanSnippet(asObject(frame.error)?.message ?? frame.error ?? frame.output ?? frame.result, 240, secrets);
      return { chunks: [{ kind: "tool_event", payload: { ...(id ? { id } : {}), tool,
        ...(tool === "run_shell_command" ? { tool_kind: "command_execution" } : {}), state: isError ? "error" : "done", ...(detail ? { detail } : {}) } }] };
    }
    if (type === "error") {
      if (asText(frame.severity).toLowerCase() === "warning") return undefined;
      throw new Error(cleanSnippet(frame.message ?? asObject(frame.error)?.message ?? frame.error, 500, secrets) || "stream error");
    }
    if (type === "result") {
      const status = asText(frame.status).toLowerCase();
      if (status === "error" || status === "failed" || frame.is_error === true) {
        throw new Error(cleanSnippet(asObject(frame.error)?.message ?? frame.error ?? frame.message, 500, secrets) || "reported a failed result");
      }
      const fallback = asText(frame.response) || asText(frame.result);
      if (!emittedText && fallback) { emittedText = fallback; return { completed: true, chunks: [{ kind: "delta", text: fallback }] }; }
      return { completed: true, chunks: [] };
    }
    return undefined;
  };
}

async function* readJsonLinesWithDiagnostics(stdout: Readable, diagnostics: string[]): AsyncIterable<JsonObject> {
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  const parseLine = (line: string): JsonObject | undefined => {
    const trimmed = line.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith("{")) {
      try { const parsed = asObject(JSON.parse(trimmed)); if (parsed) return parsed; } catch { /* fall through */ }
    }
    if (diagnostics.length >= MAX_DIAGNOSTIC_LINES) diagnostics.shift();
    diagnostics.push(trimmed);
    return undefined;
  };
  for await (const chunk of stdout) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) { const frame = parseLine(line); if (frame) yield frame; }
  }
  const tail = parseLine(buffer + decoder.decode());
  if (tail) yield tail;
}

function signalProcessTree(child: ChildProcessWithoutNullStreams, sig: "SIGTERM" | "SIGKILL"): void {
  try {
    if (child.pid !== undefined && process.platform !== "win32") {
      try { process.kill(-child.pid, sig); return; } catch { /* fallback to leader */ }
    }
    if (child.exitCode === null && child.signalCode === null) child.kill(sig);
  } catch { /* ignore ESRCH */ }
}

export class GeminiStreamJsonModelProvider implements ModelProvider {
  readonly id = "gemini";

  constructor(private readonly options: GeminiStreamJsonOptions = {}) {}

  async *stream(request: ModelStreamRequest, signal?: AbortSignal): AsyncIterable<ModelStreamChunk> {
    signal?.throwIfAborted();
    const { launch } = this.options;
    const command = launch?.command ?? this.options.binary ?? "gemini";
    const args = [...(launch?.argvPrefix ?? []), ...geminiStreamArgs(request.model ?? "", this.options.extraArgs)];
    const env = launch?.envOverrides ? { ...(this.options.env ?? {}), ...launch.envOverrides } : this.options.env;
    const child = spawnCliProcess(command, args, { ...this.options, env });

    let stderrTail = Buffer.alloc(0);
    const diagnostics: string[] = [];
    let ioError: Error | undefined;
    let closed = false;
    let naturalExitTimer: ReturnType<typeof setTimeout> | undefined;
    let sigkillTimer: ReturnType<typeof setTimeout> | undefined;

    const clearTimers = () => {
      if (naturalExitTimer) { clearTimeout(naturalExitTimer); naturalExitTimer = undefined; }
      if (sigkillTimer) { clearTimeout(sigkillTimer); sigkillTimer = undefined; }
    };
    const forceKill = () => {
      clearTimers();
      if (!closed) killProcessTree(child, (err) => { ioError ??= new Error("could not stop CLI: " + errorMessage(err)); });
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
    };
    const scheduleNaturalExitDeadline = () => {
      if (closed || naturalExitTimer) return;
      naturalExitTimer = setTimeout(() => {
        naturalExitTimer = undefined;
        if (closed) return;
        signalProcessTree(child, "SIGTERM");
        sigkillTimer = setTimeout(() => { sigkillTimer = undefined; if (!closed) forceKill(); }, this.options.sigtermGraceMs ?? DEFAULT_SIGTERM_GRACE_MS);
      }, this.options.naturalExitGraceMs ?? DEFAULT_NATURAL_EXIT_GRACE_MS);
    };
    const exit = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((done) => {
      child.once("close", (code, exitSignal) => { closed = true; clearTimers(); done({ code, signal: exitSignal }); });
    });
    const ioFailed = (where: string, err: Error) => { ioError ??= new Error(where + ": " + err.message); forceKill(); };
    child.on("error", (err) => ioFailed("spawn failed", err));
    child.stdin.on("error", (err: NodeJS.ErrnoException) => {
      if (!closed && err.code !== "EPIPE" && err.code !== "ERR_STREAM_DESTROYED") ioFailed("stdin failed", err);
    });
    child.stderr.on("error", (err) => { if (!closed) ioFailed("stderr failed", err); });
    child.stderr.on("data", (chunk: Buffer) => {
      const tail = chunk.subarray(-STDERR_TAIL_BYTES);
      stderrTail = Buffer.concat([stderrTail.subarray(Math.min(stderrTail.length, Math.max(0, stderrTail.length + tail.length - STDERR_TAIL_BYTES))), tail]);
    });
    signal?.addEventListener("abort", forceKill, { once: true });

    const parseFrame = geminiJsonParser(this.options.secrets);
    const input = buildGeminiPrompt(request, this.options.maxInputBytes ?? MAX_GEMINI_STDIN_BYTES);
    let hasReply = false;
    let completed = false;
    try {
      child.stdin.end(input, "utf8");
      for await (const frame of readJsonLinesWithDiagnostics(child.stdout, diagnostics)) {
        signal?.throwIfAborted();
        const parsed = parseFrame(frame);
        if (!parsed) continue;
        for (const chunk of parsed.chunks) { if (chunk.kind === "delta" && chunk.text) hasReply = true; yield chunk; }
        if (parsed.completed) { completed = true; scheduleNaturalExitDeadline(); }
      }
      if (ioError) throw ioError;
      const result = await exit;
      signal?.throwIfAborted();
      if (ioError) throw ioError;
      if (!completed && result.code !== 0) throw new Error(result.signal ? "terminated by " + result.signal : "exited with code " + result.code);
      if (!hasReply) throw new Error("returned no reply text");
    } catch (err) {
      signal?.throwIfAborted();
      const stderrText = stripVTControlCharacters(stderrTail.toString("utf8")).trim();
      const detail = stderrText || (diagnostics.length > 0 ? stripVTControlCharacters(diagnostics.join("\n")).trim() : "");
      throw new Error("gemini: " + redactText(errorMessage(ioError ?? err) + (detail ? "\n" + detail : ""), this.options.secrets));
    } finally {
      signal?.removeEventListener("abort", forceKill);
      clearTimers();
      if (!closed) forceKill();
    }
  }
}
