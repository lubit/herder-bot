import { resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { BotContext } from "../core/bot-context.ts";
import type { PermissionMode } from "../core/config.ts";
import { resolveEffectiveEffort, type ModelEffort } from "../core/model-effort.ts";
import { redactText } from "../core/redact.ts";
import { CHAT_HISTORY_TURN_LIMIT, type ModelStreamChunk, type ModelStreamRequest, type ThinkingSource } from "./contracts.ts";
import type { ApprovalBroker, ApprovalListener } from "./approval-broker.ts";

import { asObject, asText, JsonLineProcess, type CliProcessOptions, type JsonObject } from "./cli-process.ts";

export { asObject, asText, errorMessage, killProcessTree, readJsonLines, spawnCliProcess, STDERR_TAIL_BYTES } from "./cli-process.ts";
export type { CliProcessOptions } from "./cli-process.ts";

export interface ParsedFrame {
  readonly chunks: readonly ModelStreamChunk[];
  readonly completed?: true;
}

export type FrameParserFactory = () => (frame: JsonObject) => ParsedFrame | undefined;

export interface PersistentStreamRequest extends ModelStreamRequest {
  readonly previousTurnId?: string | null;
  readonly botContext?: BotContext;
  readonly approvals?: { readonly broker: ApprovalBroker; readonly notify: ApprovalListener };
}

interface SessionSpec extends CliProcessOptions {
  readonly provider: string;
  readonly key?: string;
  readonly binary: string;
  readonly argvPrefix?: readonly string[];
  readonly launchSignature?: string;
  readonly model?: string;
  readonly effort?: ModelEffort;
  readonly prefixHash?: string;
  readonly mcpConfigHash?: string;
  readonly permissionScopeHash?: string;
  readonly formatInput: (request: ModelStreamRequest, isFirstTurn: boolean) => string;
}

export interface NdjsonSessionSpec extends SessionSpec {
  readonly kind: "ndjson";
  readonly args: readonly string[];
  readonly createParser: FrameParserFactory;
  readonly approval?: {
    readonly mode: Exclude<PermissionMode, "none">;
    readonly timeoutMs: number;
    readonly enabled: () => boolean;
  };
}

export interface CodexAppServerSpec extends SessionSpec {
  readonly kind: "codex-app-server";
  readonly provider: "codex";
  readonly model: string;
  readonly frozenPrefix: string;
}

export type PersistentSessionSpec = NdjsonSessionSpec | CodexAppServerSpec;

export interface PersistentCliPoolOptions {
  readonly idleTtlMs?: number;
  readonly maxSessions?: number;
  readonly interruptGraceMs?: number;
}

const DEFAULT_IDLE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_SESSIONS = 8;
const DEFAULT_INTERRUPT_GRACE_MS = 500;
const HANDSHAKE_TIMEOUT_MS = 15_000;

interface PoolEntry {
  readonly slot: string;
  readonly generation: number;
  readonly sessionKey: string;
  readonly transient: boolean;
  readonly proc: JsonLineProcess;
  readonly approvalMode?: Exclude<PermissionMode, "none">;
  readonly approvalRules?: Set<string>;
  retiring: boolean;
  busy: boolean;
  turnsCompleted: number;
  expectedHistoryLen: number;
  expectedTurnIds?: readonly string[];
  lastTurnId?: string;
  lastUsedAt: number;
  lastModel: string;
  idleTimer: ReturnType<typeof setTimeout> | null;
  // Codex app-server handshake state.
  codexReady?: Promise<string>;
  codexThreadId?: string;
  codexEffortSent?: boolean;
  nextRpcId: number;
}

function sessionKey(spec: SessionSpec): string {
  const { provider } = spec;
  const effort = provider === "claude" || provider === "claude-carbon" || provider === "agy"
    ? resolveEffectiveEffort(provider, spec.effort ?? "").applied : "";
  return JSON.stringify([spec.botId ?? "main", provider, spec.model ?? "", resolve(spec.cwd ?? process.cwd()),
    spec.prefixHash ?? "", spec.mcpConfigHash ?? "", spec.permissionScopeHash ?? "", spec.binary,
    spec.argvPrefix ?? [], spec.launchSignature ?? "", effort, spec.key ?? ""]);
}

function chatSlot(chatId: string, botId = "main", turnId?: string): string {
  return JSON.stringify(turnId === undefined ? [botId, chatId] : [botId, chatId, turnId]);
}

export function codexToolEvent(started: boolean, item: JsonObject, secrets?: readonly string[]): ModelStreamChunk | undefined {
  const type = asText(item.type);
  const normalized = type === "commandExecution" ? "command_execution"
    : type === "mcpToolCall" ? "mcp_tool_call"
    : type === "fileChange" ? "file_change"
    : type;
  if (normalized !== "command_execution" && normalized !== "mcp_tool_call" && normalized !== "file_change") return;
  const id = asText(item.id);
  const tool = asText(item.tool) || asText(item.name) || normalized;
  const paths = Array.isArray(item.changes) ? item.changes.map((c) => asText(asObject(c)?.path)).filter(Boolean) : [];
  const rawCommand = Array.isArray(item.command) ? item.command.map(asText).join(" ") : asText(item.command);
  const description = rawCommand || asText(item.path) || paths.join(", ");
  const summary = redactText(stripVTControlCharacters(description), secrets).slice(0, 120);
  const exitCode = typeof item.exitCode === "number" ? item.exitCode : typeof item.exit_code === "number" ? item.exit_code : 0;
  const failed = item.status === "failed" || exitCode > 0;
  return {
    kind: "tool_event",
    payload: {
      ...(id ? { id } : {}),
      tool,
      ...(normalized === "command_execution" ? { tool_kind: "command_execution" as const } : {}),
      ...(summary ? { summary } : {}),
      state: started ? "running" : failed ? "error" : "done",
    },
  };
}

export function createCodexReasoning() {
  const items = new Map<string, Record<ThinkingSource, Map<number, string>>>();
  const partsFor = (itemId: string, source: ThinkingSource) => {
    let parts = items.get(itemId);
    if (!parts) {
      parts = { summary: new Map(), content: new Map() };
      items.set(itemId, parts);
    }
    return parts[source];
  };
  const append = (itemId: string, source: ThinkingSource, index: number, text: string): ModelStreamChunk[] => {
    const parts = partsFor(itemId, source);
    const previous = parts.get(index);
    const separator = source === "summary" && index > 0 && previous === undefined ? "\n\n" : "";
    parts.set(index, (previous ?? "") + text);
    return separator || text ? [{ kind: "thinking_delta", source, text: separator + text }] : [];
  };
  return {
    append,
    snapshot(item: JsonObject): ModelStreamChunk[] {
      const itemId = asText(item.id);
      const chunks: ModelStreamChunk[] = [];
      for (const source of ["summary", "content"] as const) {
        const value = item[source] ?? (source === "content" ? item.text : undefined);
        const parts = partsFor(itemId, source);
        const values = Array.isArray(value) ? value : [value];
        for (const [index, part] of values.entries()) {
          const text = asText(part) || asText(asObject(part)?.text);
          const previous = parts.get(index) ?? "";
          if (text.length > previous.length && text.startsWith(previous)) {
            chunks.push(...append(itemId, source, index, text.slice(previous.length)));
          }
        }
      }
      return chunks;
    },
  };
}

function extractAgentMessageText(item: JsonObject): string {
  const direct = asText(item.text);
  if (direct) return direct;
  if (!Array.isArray(item.content)) return "";
  return item.content.map((part) => {
    const block = asObject(part);
    return asText(block?.text);
  }).join("");
}

export class PersistentCliPool {
  private readonly entries = new Map<string, PoolEntry>();
  private nextGeneration = 0;
  private readonly idleTtlMs: number;
  private readonly maxSessions: number;
  private readonly interruptGraceMs: number;

  constructor(options: PersistentCliPoolOptions = {}) {
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.maxSessions = Math.max(1, options.maxSessions ?? DEFAULT_MAX_SESSIONS);
    this.interruptGraceMs = options.interruptGraceMs ?? DEFAULT_INTERRUPT_GRACE_MS;
  }

  get size(): number {
    return this.entries.size;
  }

  warm(chatId: string, spec: PersistentSessionSpec, _onlyIfMissing = false): void {
    const slot = chatSlot(chatId, spec.botId);
    const key = sessionKey(spec);
    const existing = this.entries.get(slot);
    if (existing && existing.sessionKey === key && existing.proc.alive && !existing.retiring) {
      if (!existing.busy) this.touchIdle(existing);
      return;
    }
    if (existing?.busy) return;
    // Even a warmup requested only for missing sessions must replace a stale idle spec.
    if (existing) this.evict(slot);
    const entry = this.spawnEntry(slot, key, spec);
    if (spec.kind === "codex-app-server") {
      entry.codexReady = this.initCodex(entry, spec);
      void entry.codexReady.catch(() => {
        // Once a turn has claimed the entry, its stream owns failure and retry.
        if (!entry.busy) this.evictIfCurrent(entry);
      });
    }
    this.touchIdle(entry);
  }

  closeChat(chatId: string, botId?: string): void {
    this.evict(chatSlot(chatId, botId));
  }

  closeAll(): void {
    for (const slot of [...this.entries.keys()]) this.evict(slot);
  }

  invalidateApprovalSessions(keep: PermissionMode = "none"): void {
    for (const entry of this.entries.values()) {
      if (!entry.approvalMode || entry.approvalMode === keep) continue;
      entry.approvalRules?.clear();
      entry.retiring = true;
      // Auto can execute tools without consulting the broker, even on a busy turn.
      // Ask can receive its pending denials and finish before the slot is evicted.
      if (entry.approvalMode === "auto" || !entry.busy) this.evictIfCurrent(entry);
    }
  }

  async *stream(chatId: string, spec: PersistentSessionSpec, request: PersistentStreamRequest, signal?: AbortSignal): AsyncIterable<ModelStreamChunk> {
    signal?.throwIfAborted();
    const transient = request.botContext !== undefined && request.botContext.turnKind !== "user";
    const slot = chatSlot(chatId, spec.botId, transient ? request.turnId : undefined);
    const key = sessionKey(spec);
    const effort = spec.kind === "codex-app-server" ? resolveEffectiveEffort("codex", request.effort ?? "").applied : "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const existing = this.entries.get(slot);
      const historyIds = request.historyTurnIds;
      const historyMatches = existing && (historyIds !== undefined
        ? historyIds.length === existing.expectedTurnIds?.length
          && historyIds.every((id, index) => id === existing.expectedTurnIds?.[index])
        : existing.expectedTurnIds === undefined && (request.previousTurnId === undefined
          ? request.history.length === existing.expectedHistoryLen : request.previousTurnId === existing.lastTurnId));
      const effortMatches = effort !== "" || !existing?.codexEffortSent;
      const canReuse = existing && existing.sessionKey === key && existing.proc.alive && !existing.busy && !existing.retiring
        && (existing.turnsCompleted === 0 || historyMatches) && effortMatches;
      const reason = attempt > 0 ? "pre_submit_failure" : !canReuse && existing
        ? existing.proc.alive ? "session_context_changed" : "process_exited" : undefined;
      if (existing && !canReuse) {
        if (existing.busy) throw new Error(spec.provider + ": session is already running a turn for chat " + chatId);
        this.evict(slot);
      }
      const entry = canReuse ? existing : this.spawnEntry(slot, key, spec, transient);
      this.clearIdle(entry);
      entry.busy = true;
      entry.lastUsedAt = Date.now();
      entry.proc.resetTurnDiagnostics();
      const reused = canReuse && (spec.kind !== "codex-app-server" || entry.codexThreadId !== undefined);
      let submitted = false;
      const submit = (line: string) => {
        signal?.throwIfAborted();
        this.assertCurrent(entry);
        // Once a write can reach the child, a disconnect cannot prove the turn never ran.
        entry.proc.writeLine(line, () => { submitted = true; });
      };
      let completed = false;
      try {
        yield { kind: "session_status", state: reused ? "reused" : reason ? "restarting" : "cold_start", ...(reason ? { reason } : {}) };
        signal?.throwIfAborted();
        this.assertCurrent(entry);
        const gen = spec.kind === "codex-app-server"
          ? this.runCodexTurn(entry, spec, request, effort, submit, !reused, signal)
          : this.runNdjsonTurn(entry, spec, request, submit, !reused, signal);
        for await (const chunk of gen) {
          this.assertCurrent(entry);
          if (chunk.kind === "meta" && chunk.model) entry.lastModel = chunk.model;
          yield chunk;
        }
        this.assertCurrent(entry);
        completed = true;
        entry.turnsCompleted += 1;
        entry.expectedHistoryLen = request.history.length + 2;
        entry.expectedTurnIds = historyIds && [...historyIds, request.turnId].slice(-CHAT_HISTORY_TURN_LIMIT);
        entry.lastTurnId = request.turnId;
        entry.lastUsedAt = Date.now();
        return;
      } catch (error) {
        signal?.throwIfAborted();
        // A close or replacement invalidates this stream even if it never produced output.
        if (!this.isCurrent(entry)) throw new Error(spec.provider + ": CLI session is closed");
        if (canReuse && !submitted && attempt === 0) continue;
        throw error instanceof Error && error.message.startsWith(spec.provider + ": ")
          ? error
          : entry.proc.formatError(spec.provider, error, spec.secrets);
      } finally {
        entry.busy = false;
        if (!transient && completed && entry.proc.alive && this.isCurrent(entry) && !entry.retiring) {
          this.touchIdle(entry);
        } else {
          this.evictIfCurrent(entry);
        }
      }
    }
  }

  private spawnEntry(slot: string, key: string, spec: PersistentSessionSpec, transient = false): PoolEntry {
    if (!transient) this.evictOverflow();
    const protocolArgs = spec.kind === "codex-app-server" ? ["app-server"] : spec.args;
    const proc = new JsonLineProcess(spec.binary, [...(spec.argvPrefix ?? []), ...protocolArgs], spec);
    const approvalMode = spec.kind === "ndjson" ? spec.approval?.mode : undefined;
    const entry: PoolEntry = {
      slot, sessionKey: key, generation: ++this.nextGeneration, transient, proc,
      approvalMode, approvalRules: approvalMode ? new Set<string>() : undefined,
      retiring: false, busy: false, turnsCompleted: 0, expectedHistoryLen: 0,
      lastUsedAt: Date.now(), lastModel: "", idleTimer: null, nextRpcId: 1,
    };
    this.entries.set(slot, entry);
    proc.onClose(() => {
      if (!entry.busy) this.evictIfCurrent(entry);
    });
    return entry;
  }

  private evictOverflow(): void {
    let sessionCount = [...this.entries.values()].filter((entry) => !entry.transient).length;
    while (sessionCount >= this.maxSessions) {
      let oldest: PoolEntry | undefined;
      for (const candidate of this.entries.values()) {
        if (candidate.busy || candidate.transient) continue;
        if (!oldest || candidate.lastUsedAt < oldest.lastUsedAt) oldest = candidate;
      }
      if (!oldest) break;
      this.evict(oldest.slot);
      sessionCount--;
    }
  }

  private clearIdle(entry: PoolEntry): void {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private touchIdle(entry: PoolEntry): void {
    this.clearIdle(entry);
    entry.lastUsedAt = Date.now();
    entry.idleTimer = setTimeout(() => {
      if (!entry.busy) this.evictIfCurrent(entry);
    }, this.idleTtlMs);
    entry.idleTimer.unref?.();
  }

  private isCurrent(entry: PoolEntry): boolean {
    return this.entries.get(entry.slot)?.generation === entry.generation;
  }

  private assertCurrent(entry: PoolEntry): void {
    if (!this.isCurrent(entry)) throw new Error("CLI session is closed");
  }

  private evictIfCurrent(entry: PoolEntry): void {
    if (this.isCurrent(entry)) this.evict(entry.slot);
  }

  private evict(slot: string): void {
    const entry = this.entries.get(slot);
    if (!entry) return;
    // Invalidate the generation before disposing wakes a pending handshake or turn.
    this.entries.delete(slot);
    entry.approvalRules?.clear();
    this.clearIdle(entry);
    entry.proc.dispose();
  }

  private async *runNdjsonTurn(
    entry: PoolEntry,
    spec: NdjsonSessionSpec,
    request: PersistentStreamRequest,
    submit: (line: string) => void,
    announceReady: boolean,
    signal?: AbortSignal,
  ): AsyncIterable<ModelStreamChunk> {
    const parser = spec.createParser();
    const { approvals, chatId, turnId } = request;
    const { approval } = spec;
    const rules = entry.approvalRules;
    const handled = new Set<string>();
    let active = true;
    const respond = (requestId: string, response: JsonObject) => {
      if (!active || signal?.aborted || !this.isCurrent(entry) || !entry.proc.alive) return false;
      try {
        // Node queues full writes on this child's stdin in invocation order.
        entry.proc.writeLine(JSON.stringify({ type: "control_response", response: {
          subtype: "success", request_id: requestId, response,
        } }));
        return true;
      } catch { return false; }
    };
    const handleControl = (frame: JsonObject, warming = false) => {
      if (frame.type !== "control_request") return false;
      const requestId = asText(frame.request_id);
      if (!requestId) throw new Error("CLI control request has no request_id");
      if (handled.has(requestId)) return true;
      if (handled.size >= 1024) throw new Error("Too many CLI control requests in one turn");
      handled.add(requestId);
      const control = asObject(frame.request);
      const toolName = asText(control?.tool_name);
      if (!warming && control?.subtype === "can_use_tool" && toolName
        && approvals && rules && approval && !entry.retiring && approval.enabled()) {
        const input = control.input === undefined ? {} : control.input;
        approvals.broker.request({
          requestId, toolName, input, displayName: asText(control.display_name),
          description: asText(control.description), decisionReason: asText(control.decision_reason),
        }, {
          chatId, turnId, timeoutMs: approval.timeoutMs, rules, mode: approval.mode, notify: approvals.notify,
          respond: (decision, message) => respond(requestId, decision === "deny"
            ? { behavior: "deny", message } : { behavior: "allow", updatedInput: input }),
        });
      } else {
        const message = warming ? "Unexpected control request during session warmup" : "Interactive tool approval is disabled";
        if (!respond(requestId, { behavior: "deny", message })) throw new Error("Could not deny CLI control request");
      }
      return true;
    };
    // Consume any early init frame emitted right after prewarm spawn.
    entry.proc.drainBufferedFrames((frame) => {
      if (handleControl(frame, true)) return;
      try {
        const parsed = parser(frame);
        for (const chunk of parsed?.chunks ?? []) {
          if (chunk.kind === "meta" && chunk.model) entry.lastModel = chunk.model;
        }
      } catch {
        // Ignore stale diagnostic frame prior to turn submission.
      }
    });
    if (entry.lastModel) {
      yield { kind: "meta", provider: spec.provider, model: entry.lastModel };
    }
    const isFirstTurn = entry.turnsCompleted === 0;
    submit(spec.formatInput(request, isFirstTurn));
    if (announceReady) yield { kind: "session_status", state: "ready" };

    let hasReply = false;
    let completed = false;
    try {
      while (true) {
        const frame = await entry.proc.nextFrame(signal);
        if (frame === null) break;
        signal?.throwIfAborted();
        if (handleControl(frame)) continue;
        const parsed = parser(frame);
        if (!parsed) continue;
        for (const chunk of parsed.chunks) {
          if (chunk.kind === "delta" && chunk.text) hasReply = true;
          if (chunk.kind === "meta" && chunk.model && chunk.model === entry.lastModel) continue;
          yield chunk;
        }
        if (parsed.completed) {
          if (approvals?.broker.hasPendingTurn(turnId)) throw new Error("CLI finished while tool approvals were pending");
          completed = true;
          break;
        }
      }
    } finally {
      active = false;
      approvals?.broker.finishTurn(turnId, signal?.aborted ? "cancelled" : "process_exit");
    }
    signal?.throwIfAborted();
    if (entry.proc.failure) throw entry.proc.failure;
    if (!completed) {
      const exit = entry.proc.exit;
      if (exit && exit.code !== 0) {
        throw new Error(exit.signal ? "terminated by " + exit.signal : "exited with code " + exit.code);
      }
      throw new Error("session closed before completing the turn");
    }
    if (!hasReply) throw new Error("returned no reply text");
  }

  private rejectServerRequest(entry: PoolEntry, frame: JsonObject): boolean {
    if (frame.id !== undefined && typeof frame.method === "string") {
      try {
        entry.proc.writeLine(JSON.stringify({
          jsonrpc: "2.0",
          id: frame.id,
          error: { code: -32601, message: "Interactive server request unsupported in headless Bot session: " + frame.method },
        }));
      } catch {
        // Write errors surface via JsonLineProcess failure handler.
      }
      return true;
    }
    return false;
  }

  private async rpcCall(entry: PoolEntry, method: string, params: JsonObject, signal?: AbortSignal): Promise<JsonObject> {
    const id = entry.nextRpcId++;
    entry.proc.writeLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    const timeout = AbortSignal.timeout(HANDSHAKE_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    while (true) {
      const frame = await entry.proc.nextFrame(combined);
      if (frame === null) throw entry.proc.failure ?? new Error("codex app-server closed during " + method);
      if (this.rejectServerRequest(entry, frame)) continue;
      if (frame.id !== id) continue;
      const err = asObject(frame.error);
      if (err) throw new Error(asText(err.message) || method + " failed");
      return asObject(frame.result) ?? {};
    }
  }

  private async initCodex(entry: PoolEntry, spec: CodexAppServerSpec, signal?: AbortSignal): Promise<string> {
    await this.rpcCall(entry, "initialize", { clientInfo: { name: "herdr-bot", version: "0.1.0" } }, signal);
    this.assertCurrent(entry);
    entry.proc.writeLine(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }));
    const started = await this.rpcCall(entry, "thread/start", {
      cwd: spec.cwd ?? process.cwd(),
      model: spec.model || null,
      approvalPolicy: "never",
      sandbox: "read-only",
      baseInstructions: spec.frozenPrefix,
      ephemeral: true,
    }, signal);
    this.assertCurrent(entry);
    const threadId = asText(asObject(started.thread)?.id);
    if (!threadId) throw new Error("codex app-server returned no thread id");
    entry.codexThreadId = threadId;
    const model = asText(started.model);
    if (model) entry.lastModel = model;
    return threadId;
  }

  private async *runCodexTurn(
    entry: PoolEntry,
    spec: CodexAppServerSpec,
    request: ModelStreamRequest,
    effort: ModelEffort,
    submit: (line: string) => void,
    announceReady: boolean,
    signal?: AbortSignal,
  ): AsyncIterable<ModelStreamChunk> {
    if (!entry.codexThreadId) {
      signal?.throwIfAborted();
      entry.codexReady ??= this.initCodex(entry, spec, signal);
      const { promise: aborted, reject } = Promise.withResolvers<never>();
      const onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        entry.codexThreadId = await Promise.race([entry.codexReady, aborted]);
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
      this.assertCurrent(entry);
    }
    const threadId = entry.codexThreadId;
    if (entry.lastModel) {
      yield { kind: "meta", provider: "codex", model: entry.lastModel };
    }
    const isFirstTurn = entry.turnsCompleted === 0;
    const turnRpcId = entry.nextRpcId++;
    const body = spec.formatInput(request, isFirstTurn);
    entry.proc.drainBufferedFrames((frame) => { this.rejectServerRequest(entry, frame); });
    submit(JSON.stringify({
      jsonrpc: "2.0",
      id: turnRpcId,
      method: "turn/start",
      params: {
        threadId,
        input: [{ type: "text", text: body }],
        summary: "concise",
        ...(effort ? { effort } : {}),
      },
    }));
    if (effort) entry.codexEffortSent = true;

    let turnId = "";
    let hasReply = false;
    let completed = false;
    let fallbackReply = "";
    const earlyFrames: JsonObject[] = [];
    const reasoning = createCodexReasoning();
    const notificationTurn = (params: JsonObject) => asText(params.turnId) || asText(asObject(params.turn)?.id);
    const onAbort = () => {
      if (turnId && entry.proc.alive) {
        try {
          entry.proc.writeLine(JSON.stringify({
            jsonrpc: "2.0",
            id: entry.nextRpcId++,
            method: "turn/interrupt",
            params: { threadId, turnId },
          }));
        } catch {
          // Will dispose below.
        }
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      if (announceReady) yield { kind: "session_status", state: "ready" };
      while (true) {
        signal?.throwIfAborted();
        const frame = (turnId ? earlyFrames.shift() : undefined) ?? await entry.proc.nextFrame(signal);
        if (frame === null) break;
        if (this.rejectServerRequest(entry, frame)) continue;
        if (frame.id === turnRpcId) {
          const err = asObject(frame.error);
          if (err) throw new Error(asText(err.message) || "turn/start failed");
          turnId = asText(asObject(asObject(frame.result)?.turn)?.id);
          if (!turnId) throw new Error("codex app-server returned no turn id");
          continue;
        }
        const method = asText(frame.method);
        const params = asObject(frame.params);
        if (!method || !params) continue;
        const frameThread = asText(params.threadId) || asText(asObject(params.thread)?.id);
        if (frameThread && frameThread !== threadId) continue;
        const frameTurn = notificationTurn(params);
        if (!turnId) {
          // Notifications can precede the RPC response. Only that response identifies this turn.
          if (frameThread === threadId && frameTurn) earlyFrames.push(frame);
          continue;
        }
        if (frameTurn !== turnId) continue;

        if (method === "item/agentMessage/delta") {
          const text = asText(params.delta);
          if (text) {
            hasReply = true;
            yield { kind: "delta", text };
          }
        } else if (method === "item/reasoning/summaryPartAdded" || method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
          const source = method === "item/reasoning/textDelta" ? "content" : "summary";
          const index = source === "summary" ? params.summaryIndex : params.contentIndex;
          yield* reasoning.append(asText(params.itemId), source, typeof index === "number" ? index : 0, asText(params.delta));
        } else if (method === "item/started" || method === "item/completed") {
          const item = asObject(params.item);
          if (!item) continue;
          const started = method === "item/started";
          const toolChunk = codexToolEvent(started, item, spec.secrets);
          if (toolChunk) yield toolChunk;
          const itemType = asText(item.type);
          if (itemType === "reasoning") {
            if (started) yield { kind: "thinking_delta", text: "" };
            else yield* reasoning.snapshot(item);
          } else if (!started && (itemType === "agentMessage" || itemType === "agent_message") && !hasReply) {
            const text = extractAgentMessageText(item);
            if (text) fallbackReply = text;
          }
        } else if (method === "error") {
          if (params.willRetry === true) continue;
          const errMsg = asText(asObject(params.error)?.message) || asText(params.message) || "reported an error";
          throw new Error(errMsg);
        } else if (method === "turn/completed") {
          const turn = asObject(params.turn);
          const status = asText(turn?.status);
          if (status === "failed" || status === "interrupted") {
            const errMsg = asText(asObject(turn?.error)?.message) || "reported an " + status + " turn";
            throw new Error(errMsg);
          }
          if (!hasReply && fallbackReply) {
            hasReply = true;
            yield { kind: "delta", text: fallbackReply };
          }
          completed = true;
          break;
        }
      }
    } catch (error) {
      if (signal?.aborted && turnId && entry.proc.alive && this.interruptGraceMs > 0) {
        const grace = AbortSignal.timeout(this.interruptGraceMs);
        try {
          while (true) {
            const frame = await entry.proc.nextFrame(grace);
            if (frame === null) break;
            const params = asObject(frame.params);
            if (frame.method === "turn/completed" && params && params.threadId === threadId && notificationTurn(params) === turnId) break;
          }
        } catch {
          // Exceeded interrupt grace period; caller finally block will dispose.
        }
      }
      throw error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    signal?.throwIfAborted();
    if (entry.proc.failure) throw entry.proc.failure;
    if (!completed) {
      const exit = entry.proc.exit;
      if (exit && exit.code !== 0) {
        throw new Error(exit.signal ? "terminated by " + exit.signal : "exited with code " + exit.code);
      }
      throw new Error("codex app-server closed before completing the turn");
    }
    if (!hasReply) throw new Error("returned no reply text");
  }
}
