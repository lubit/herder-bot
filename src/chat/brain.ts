import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { searchMemory } from "../memory/search.ts";
import type { InboundHub } from "./channel.ts";
import type { PersistentStreamRequest } from "./cli-session-pool.ts";
import {
  SendChatRequestSchema,
  type ChatEventRecord,
  type ChatRecord,
  type ChatStore,
  type ChatTurnRecord,
  type ContextRef,
  type ConversationMessage,
  type FrozenPrefixSnapshot,
  type MemoryRecallProvider,
  type MemoryRecallQuery,
  type MemorySnippet,
  type ModelProvider,
  type PromptFilesProvider,
  type SendChatInput,
  type SendChatRequest,
} from "./contracts.ts";

import { ProviderRegistry, type TurnModel } from "./model-providers.ts";

export {
  AgyStreamJsonModelProvider,
  buildClaudePromptBody,
  ClaudeStreamJsonModelProvider,
  CodexExecJsonModelProvider,
  createProviderRegistry,
  DeterministicStreamModelProvider,
  ProviderRegistry,
  type ClaudeStreamJsonOptions,
  type CreateProviderRegistryOptions,
  type DeterministicModelOptions,
  type ModelCatalog,
  type ProviderRegistryOptions,
} from "./model-providers.ts";
export { GatewayStreamModelProvider, type GatewayStreamModelOptions, type GatewayToolContext } from "./gateway-provider.ts";
export type { ToolEventPayload } from "./contracts.ts";

const DEFAULT_SOUL = "# SOUL\nYou are Herdr Bot, a local-first engineering copilot.";
const DEFAULT_MEMORY = "# MEMORY\nNo consolidated memory yet.";
const DEFAULT_USER = "# USER\nNo user preferences recorded yet.";

export class FileSystemPromptFilesProvider implements PromptFilesProvider {
  private readonly soulPath: string;
  private readonly memoryPath: string;
  private readonly userPath: string;

  constructor(paths?: { readonly soulPath?: string; readonly memoryPath?: string; readonly userPath?: string }) {
    const baseDir = join(homedir(), ".config", "herdr-core");
    this.soulPath = paths?.soulPath ?? join(baseDir, "bots", "main", "SOUL.md");
    this.memoryPath = paths?.memoryPath ?? join(baseDir, "bots", "main", "MEMORY.md");
    this.userPath = paths?.userPath ?? join(baseDir, "memory", "USER.md");
  }

  private readOrFallback(filePath: string, fallback: string): string {
    if (!existsSync(filePath)) return fallback;
    try {
      const content = readFileSync(filePath, "utf8").trim();
      return content.length > 0 ? content : fallback;
    } catch {
      return fallback;
    }
  }

  async loadSoul(): Promise<string> {
    return this.readOrFallback(this.soulPath, DEFAULT_SOUL);
  }

  async loadMemorySnapshot(epoch: number): Promise<{ readonly epoch: number; readonly content: string }> {
    return { epoch, content: this.readOrFallback(this.memoryPath, DEFAULT_MEMORY) };
  }

  async loadUserProfile(): Promise<string> {
    return this.readOrFallback(this.userPath, DEFAULT_USER);
  }
}

export class NoopMemoryRecallProvider implements MemoryRecallProvider {
  async recall(): Promise<readonly MemorySnippet[]> {
    return [];
  }
}

export class FtsMemoryRecallProvider implements MemoryRecallProvider {
  constructor(private readonly db: Database) {}

  async recall(query: MemoryRecallQuery): Promise<readonly MemorySnippet[]> {
    const repoFromRef = query.contextRefs.find((r) => r.kind === "repo" || r.kind === "space")?.id;
    const repoSlug = query.repoSlug ?? repoFromRef ?? undefined;
    const hits = searchMemory(this.db, {
      query: query.query.slice(0, 1024),
      repoSlug: repoSlug && repoSlug.length > 0 ? repoSlug : undefined,
      limit: query.limit ?? 5,
    });
    return hits.map((hit) => ({
      episode_id: hit.episode_id,
      title: hit.title,
      summary: hit.pitfalls_md ? `${hit.summary_md}\nPitfalls: ${hit.pitfalls_md}` : hit.summary_md,
      verified_level: hit.verified_level,
      md_path: hit.md_path,
      verified_at: new Date(hit.created_at).toISOString().slice(0, 10),
      repo_slug: hit.repo_slug ?? undefined,
    }));
  }
}

export function parseMentionRefs(text: string): readonly ContextRef[] {
  const refs: ContextRef[] = [];
  const seen = new Set<string>();
  const regex = /@(space|agent|repo|terminal):([A-Za-z0-9_./:-]+)/g;
  let match: RegExpExecArray | null = regex.exec(text);
  while (match !== null) {
    const kind = match[1] as ContextRef["kind"];
    const id = match[2];
    if (id && !seen.has(`${kind}:${id}`)) {
      seen.add(`${kind}:${id}`);
      refs.push({ kind, id, label: `@${kind}:${id}` });
    }
    match = regex.exec(text);
  }
  return refs;
}

export function mergeContextRefs(
  explicitRefs: readonly ContextRef[] | undefined,
  parsedRefs: readonly ContextRef[],
): readonly ContextRef[] {
  const merged: ContextRef[] = [];
  const seen = new Set<string>();
  for (const ref of [...(explicitRefs ?? []), ...parsedRefs]) {
    const key = `${ref.kind}:${ref.id}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push({ ...ref });
    }
  }
  return merged;
}

function buildFrozenPrefixText(soul: string, memory: string, user: string, epoch: number): string {
  return [
    "=== SOUL (FIXED) ===", soul.trim(), "",
    `=== MEMORY SNAPSHOT (EPOCH ${epoch}, FROZEN) ===`, memory.trim(), "",
    "=== USER PROFILE (FIXED) ===", user.trim(),
  ].join("\n");
}

function buildDynamicContextText(contextRefs: readonly ContextRef[], memories: readonly MemorySnippet[]): string {
  const sections: string[] = [];
  if (contextRefs.length > 0) {
    const lines = contextRefs.map((ref) => {
      const extras = [ref.cwd ? `cwd=${ref.cwd}` : null, ref.branch ? `branch=${ref.branch}` : null]
        .filter((v): v is string => v !== null)
        .join(", ");
      return `- @${ref.kind}:${ref.id}${extras ? ` (${extras})` : ""}`;
    });
    sections.push(["### Referenced Context", ...lines].join("\n"));
  }
  if (memories.length > 0) {
    const lines = memories.map(
      (m) => `- [${m.verified_level}] ${m.title} (${m.md_path}${m.verified_at ? ` · verified ${m.verified_at}` : ""}): ${m.summary}`,
    );
    sections.push(["### Recalled Memory", ...lines].join("\n"));
  }
  return sections.join("\n\n");
}

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export interface BrainEngineOptions {
  readonly store: ChatStore;
  readonly hub: InboundHub;
  readonly modelProvider?: ModelProvider;
  readonly providerRegistry?: ProviderRegistry;
  readonly promptFiles?: PromptFilesProvider;
  readonly memoryRecall?: MemoryRecallProvider;
}

export interface EnqueueTurnResult {
  readonly turn: ChatTurnRecord;
  readonly duplicate: boolean;
  readonly done: Promise<ChatTurnRecord>;
}

interface PendingTurn {
  readonly chat: ChatRecord;
  readonly turn: ChatTurnRecord;
  readonly input: SendChatRequest;
  readonly contextRefs: readonly ContextRef[];
  readonly selection: TurnModel;
  readonly controller: AbortController;
  readonly completion: PromiseWithResolvers<ChatTurnRecord>;
}

type TurnOutcome =
  | { readonly status: "succeeded"; readonly reply_md: string }
  | { readonly status: "failed" | "interrupted"; readonly error: string };

const THINKING_BATCH_MS = 90;

class TurnCancelledError extends Error {}

async function runUntilAbort<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const { promise, reject } = Promise.withResolvers<never>();
  const onAbort = () => reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([promise, run()]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export class BrainEngine {
  readonly providers: ProviderRegistry;
  private readonly store: ChatStore;
  private readonly hub: InboundHub;
  private readonly promptFiles: PromptFilesProvider;
  private readonly memoryRecall: MemoryRecallProvider;
  private readonly frozenPrefixCache = new Map<string, FrozenPrefixSnapshot>();
  private readonly chatQueues = new Map<string, Promise<void>>();
  private readonly pending = new Map<string, PendingTurn>();

  constructor(options: BrainEngineOptions) {
    this.store = options.store;
    this.hub = options.hub;
    this.providers = options.providerRegistry ?? new ProviderRegistry(undefined, { modelProvider: options.modelProvider });
    this.promptFiles = options.promptFiles ?? new FileSystemPromptFilesProvider();
    this.memoryRecall = options.memoryRecall ?? new NoopMemoryRecallProvider();
  }

  async getFrozenPrefix(chatId: string, signal?: AbortSignal): Promise<FrozenPrefixSnapshot> {
    const chat = this.store.ensureChat({ chat_id: chatId });
    const cacheKey = `${chat.chat_id}:${chat.frozen_memory_epoch}`;
    const cached = this.frozenPrefixCache.get(cacheKey);
    if (cached) return cached;

    const [soul, memorySnapshot, user] = await Promise.all([
      this.promptFiles.loadSoul(),
      this.promptFiles.loadMemorySnapshot(chat.frozen_memory_epoch),
      this.promptFiles.loadUserProfile(),
    ]);
    signal?.throwIfAborted();
    const content = buildFrozenPrefixText(soul, memorySnapshot.content, user, chat.frozen_memory_epoch);
    const snapshot: FrozenPrefixSnapshot = {
      chatId: chat.chat_id,
      epoch: chat.frozen_memory_epoch,
      content,
      hash: sha256Hex(content),
      createdAt: Date.now(),
    };
    this.frozenPrefixCache.set(cacheKey, snapshot);
    return snapshot;
  }

  enqueueTurn(rawInput: SendChatInput): EnqueueTurnResult {
    const input = SendChatRequestSchema.parse(rawInput);
    const chat = this.store.ensureChat({
      chat_id: input.chat_id,
      channel: input.channel,
      external_thread_id: input.external_thread_id ?? null,
      scope_space_id: input.scope_space_id ?? null,
      scope_repo: input.scope_repo ?? null,
    });
    const submitted = this.store.submitTurn({
      chat_id: chat.chat_id,
      client_msg_id: input.client_msg_id,
      user_text: input.text,
    });
    if (submitted.duplicate) {
      return { turn: submitted.turn, duplicate: true, done: Promise.resolve(submitted.turn) };
    }

    const { turn } = submitted;
    const contextRefs = mergeContextRefs(input.context_refs, parseMentionRefs(input.text));
    const selection = this.providers.forTurn(input);
    const completion = Promise.withResolvers<ChatTurnRecord>();
    const task = { chat, turn, input, contextRefs, selection, controller: new AbortController(), completion };
    this.pending.set(turn.turn_id, task);
    const previous = this.chatQueues.get(chat.chat_id) ?? Promise.resolve();
    const run = previous.then(async () => {
      if (task.controller.signal.aborted) return;
      try {
        completion.resolve(await this.executeTurn(task));
      } catch (error) {
        completion.reject(error);
      } finally {
        this.pending.delete(turn.turn_id);
      }
    });
    this.chatQueues.set(chat.chat_id, run);
    void run.then(() => {
      if (this.chatQueues.get(chat.chat_id) === run) this.chatQueues.delete(chat.chat_id);
    });
    // HTTP and WS acknowledge enqueue without awaiting completion.
    void completion.promise.catch(() => undefined);
    this.emitEvent(task, "user_msg", {
      client_msg_id: turn.client_msg_id, text: turn.user_text, context_refs: contextRefs,
      requested_provider: selection.provider, requested_model: selection.model,
    });
    return { turn, duplicate: false, done: completion.promise };
  }

  async runTurn(rawInput: SendChatInput): Promise<ChatTurnRecord> {
    return this.enqueueTurn(rawInput).done;
  }

  cancelTurn(chatId: string, turnId?: string): string | null {
    const task = turnId === undefined
      ? [...this.pending.values()].find((entry) => entry.chat.chat_id === chatId)
      : this.pending.get(turnId);
    if (!task || task.chat.chat_id !== chatId || task.controller.signal.aborted) return null;
    const id = task.turn.turn_id;
    const status = this.store.getTurn(id)?.status;
    if (status !== "queued" && status !== "running") return null;

    const error = new TurnCancelledError("Turn cancelled");
    task.controller.abort(error);
    if (status === "queued") {
      this.pending.delete(id);
      task.completion.resolve(this.completeTurn(task, { status: "interrupted", error: error.message }, task.selection.model, 0));
    }
    return id;
  }

  async abortChat(chatId: string): Promise<void> {
    for (const task of this.pending.values()) {
      if (task.chat.chat_id === chatId) this.cancelTurn(chatId, task.turn.turn_id);
    }
    await this.chatQueues.get(chatId);

    // The turn loop records its own completion. Only interrupt unfinished rows it did not handle.
    const chat = this.store.getChat(chatId);
    if (!chat) return;
    for (const event of this.store.interruptChatTurns(chatId)) this.deliverEvent(chat.channel, event);
  }

  private emitEvent(
    task: PendingTurn,
    kind: ChatEventRecord["kind"],
    payload: Readonly<Record<string, unknown>>,
  ): void {
    const { channel, chat_id } = task.chat;
    const event = this.store.appendEvent({ chat_id, turn_id: task.turn.turn_id, kind, payload });
    this.deliverEvent(channel, event);
  }

  private deliverEvent(channel: string, event: ChatEventRecord): void {
    const { chat_id } = event;
    // The hub already falls back to Herdr for channels without their own adapter.
    if (channel !== "herdr_local" && this.hub.getAdapter(channel)) {
      void this.hub.deliver({ channel: "herdr_local", chat_id, event }).catch(() => undefined);
    }
    void this.hub.deliver({ channel, chat_id, event }).catch(() => undefined);
  }

  private buildHistory(chatId: string, excludeTurnId: string) {
    const history: ConversationMessage[] = [];
    let previousTurnId: string | undefined;
    for (const turn of this.store.listTurns(chatId, 20)) {
      if (turn.turn_id !== excludeTurnId && turn.status === "succeeded" && turn.reply_md !== null) {
        history.push({ role: "user", content: turn.user_text }, { role: "assistant", content: turn.reply_md });
        previousTurnId = turn.turn_id;
      }
    }
    return { history, previousTurnId };
  }

  private async recallMemory(task: PendingTurn): Promise<readonly MemorySnippet[]> {
    const { input, chat, contextRefs } = task;
    try {
      return await this.memoryRecall.recall({
        query: input.text.slice(0, 1024), chatId: chat.chat_id,
        repoSlug: input.scope_repo ?? chat.scope_repo, spaceId: input.scope_space_id ?? chat.scope_space_id,
        contextRefs, limit: 5,
      });
    } catch {
      return [];
    }
  }

  private completeTurn(task: PendingTurn, outcome: TurnOutcome, model: string, durationMs: number,
    details: Readonly<{
      recalled_count: number; thinking_md?: string; thinking_ms?: number; prefix_hash?: string; frozen_memory_epoch?: number;
    }> = { recalled_count: 0 }, provider = task.selection.provider): ChatTurnRecord {
    const completed = this.store.updateTurnStatus(task.turn.turn_id, outcome.status, {
      completed_at: Date.now(), reply_md: outcome.status === "succeeded" ? outcome.reply_md : null,
    });
    this.emitEvent(task, "turn_done", {
      ...outcome, provider, model, duration_ms: durationMs, ...details,
    });
    return completed;
  }

  private async executeTurn(task: PendingTurn): Promise<ChatTurnRecord> {
    const { turn, contextRefs, selection, controller } = task;
    const { adapter, timeoutMs } = selection;
    const { signal } = controller;
    const startedAt = Date.now();
    let activeProvider = selection.provider;
    let model = selection.model;
    let currentPhase: "recalling" | "starting" | "thinking" | "tool" | "streaming" = "recalling";
    let prefix: FrozenPrefixSnapshot | undefined;
    let recalledCount = 0;
    let thinkingMs: number | undefined;
    const thinkingParts: string[] = [];
    const runningTools = new Map<string, number>();
    let pendingThinking = "";
    let thinkingTimer: ReturnType<typeof setTimeout> | undefined;
    let outcome: TurnOutcome;

    const emitStatus = (firstReplyMs?: number) => this.emitEvent(task, "turn_status", {
      status: "running", phase: currentPhase, provider: activeProvider, model,
      ...(currentPhase === "recalling" ? {} : { recalled_count: recalledCount }),
      ...(firstReplyMs === undefined ? {} : { thinking_ms: firstReplyMs }),
    });
    const flushThinking = () => {
      clearTimeout(thinkingTimer);
      thinkingTimer = undefined;
      if (!pendingThinking) return;
      const text = pendingThinking;
      pendingThinking = "";
      const index = thinkingParts.length;
      thinkingParts.push(text);
      this.emitEvent(task, "thinking_delta", { text, index });
    };

    const timer = setTimeout(() => controller.abort(new Error("Turn timed out after " + timeoutMs + " ms")), timeoutMs);
    try {
      this.store.updateTurnStatus(turn.turn_id, "running", { started_at: startedAt });
      emitStatus();
      const reply = await runUntilAbort(signal, async () => {
        if (!adapter) throw new Error("Unsupported model provider: " + activeProvider);
        prefix = await this.getFrozenPrefix(turn.chat_id, signal);
        signal.throwIfAborted();
        const recalledMemories = await this.recallMemory(task);
        signal.throwIfAborted();
        recalledCount = recalledMemories.length;
        const request: PersistentStreamRequest = {
          chatId: turn.chat_id, turnId: turn.turn_id, frozenPrefix: prefix.content,
          prefixHash: prefix.hash, frozenMemoryEpoch: prefix.epoch, model: selection.model,
          dynamicContext: buildDynamicContextText(contextRefs, recalledMemories),
          ...this.buildHistory(turn.chat_id, turn.turn_id),
          userText: turn.user_text, contextRefs, recalledMemories,
        };
        currentPhase = "starting";
        emitStatus();
        const parts: string[] = [];
        for await (const chunk of adapter.stream(request, signal)) {
          signal.throwIfAborted();
          switch (chunk.kind) {
            case "thinking_delta":
              if (!chunk.text) break;
              if (currentPhase !== "thinking") {
                currentPhase = "thinking";
                emitStatus();
              }
              pendingThinking += chunk.text;
              thinkingTimer ??= setTimeout(() => {
                try { flushThinking(); } catch (error) { controller.abort(error); }
              }, THINKING_BATCH_MS);
              break;
            case "tool_event": {
              flushThinking();
              signal.throwIfAborted();
              const { id, tool, state } = chunk.payload;
              const key = id ? "id:" + id : "tool:" + tool;
              const count = runningTools.get(key) ?? 0;
              if (state === "running") {
                runningTools.set(key, id ? 1 : count + 1);
                if (currentPhase !== "tool") {
                  currentPhase = "tool";
                  emitStatus();
                }
              }
              this.emitEvent(task, "tool_event", { ...chunk.payload });
              if (state !== "running" && count > 0) {
                if (count === 1) runningTools.delete(key);
                else runningTools.set(key, count - 1);
                if (runningTools.size === 0 && currentPhase === "tool") {
                  currentPhase = "thinking";
                  emitStatus();
                }
              }
              break;
            }
            case "delta": {
              if (!chunk.text) break;
              flushThinking();
              signal.throwIfAborted();
              if (currentPhase !== "streaming") {
                const firstReply = thinkingMs === undefined ? Math.max(0, Date.now() - startedAt) : undefined;
                if (firstReply !== undefined) thinkingMs = firstReply;
                currentPhase = "streaming";
                emitStatus(firstReply);
              }
              const index = parts.length;
              parts.push(chunk.text);
              this.emitEvent(task, "delta", { text: chunk.text, index });
              break;
            }
            case "meta":
              if ((chunk.provider && chunk.provider !== activeProvider) || chunk.model !== model) {
                activeProvider = chunk.provider || activeProvider;
                model = chunk.model;
                emitStatus();
              }
              break;
            default:
              this.emitEvent(task, chunk.kind, chunk.payload);
          }
        }
        return parts.join("");
      }).finally(flushThinking);
      signal.throwIfAborted();
      outcome = { status: "succeeded", reply_md: reply };
    } catch (error) {
      const reason = signal.aborted ? signal.reason : error;
      outcome = {
        status: reason instanceof TurnCancelledError ? "interrupted" : "failed",
        error: reason instanceof Error ? reason.message : String(reason),
      };
    } finally {
      clearTimeout(timer);
    }
    return this.completeTurn(task, outcome, model, Math.max(0, Date.now() - startedAt), {
      recalled_count: recalledCount,
      ...(thinkingParts.length > 0 ? { thinking_md: thinkingParts.join("") } : {}),
      ...(thinkingMs !== undefined ? { thinking_ms: thinkingMs } : {}),
      ...(prefix ? { prefix_hash: prefix.hash, frozen_memory_epoch: prefix.epoch } : {}),
    }, activeProvider);
  }
}
