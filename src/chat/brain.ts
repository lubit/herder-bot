import type { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { searchMemory } from "../memory/search.ts";
import type { InboundHub } from "./channel.ts";
import {
  SendChatRequestSchema,
  type ChatEventRecord,
  type ChatStore,
  type ChatTurnRecord,
  type ContextRef,
  type ConversationMessage,
  type FrozenPrefixSnapshot,
  type MemoryRecallProvider,
  type MemoryRecallQuery,
  type MemorySnippet,
  type ModelProvider,
  type ModelStreamChunk,
  type ModelStreamRequest,
  type PromptFilesProvider,
  type SendChatInput,
  type SendChatRequest,
} from "./contracts.ts";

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
      query: query.query,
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

export interface ClaudeStreamJsonOptions {
  readonly binary?: string;
  readonly cwd?: string;
  readonly extraArgs?: readonly string[];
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

export class ClaudeStreamJsonModelProvider implements ModelProvider {
  readonly id = "claude-stream-json";
  private readonly binary: string;
  private readonly cwd?: string;
  private readonly extraArgs: readonly string[];

  constructor(options?: ClaudeStreamJsonOptions) {
    this.binary = options?.binary ?? "claude";
    this.cwd = options?.cwd;
    this.extraArgs = options?.extraArgs ?? [];
  }

  async *stream(request: ModelStreamRequest, signal?: AbortSignal): AsyncIterable<ModelStreamChunk> {
    const args = [
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--append-system-prompt", request.frozenPrefix, ...this.extraArgs,
    ];
    const child = spawn(this.binary, args, { cwd: this.cwd, stdio: ["pipe", "pipe", "pipe"] });
    const onAbort = () => child.kill("SIGTERM");
    signal?.addEventListener("abort", onAbort, { once: true });

    const promptBody = buildClaudePromptBody(request);
    child.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: promptBody }] } })}\n`);
    child.stdin.end();

    let buffer = "";
    let emitted = false;
    try {
      for await (const rawChunk of child.stdout) {
        if (signal?.aborted) break;
        buffer += typeof rawChunk === "string" ? rawChunk : rawChunk.toString("utf8");
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const text = extractClaudeDeltaText(line.trim(), emitted);
          if (text) {
            emitted = true;
            yield { kind: "delta", text };
          }
        }
      }
      const trailing = extractClaudeDeltaText(buffer.trim(), emitted);
      if (trailing) yield { kind: "delta", text: trailing };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (!child.killed) child.kill("SIGTERM");
    }
  }
}

function extractClaudeDeltaText(line: string, alreadyEmitted: boolean): string | null {
  if (!line.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (parsed.type === "stream_event" && typeof parsed.event === "object" && parsed.event !== null) {
      const ev = parsed.event as Record<string, unknown>;
      if (ev.type === "content_block_delta" && typeof ev.delta === "object" && ev.delta !== null) {
        const delta = ev.delta as Record<string, unknown>;
        if (delta.type === "text_delta" && typeof delta.text === "string") return delta.text;
      }
    }
    if (!alreadyEmitted && parsed.type === "result" && typeof parsed.result === "string") return parsed.result;
  } catch {
    return null;
  }
  return null;
}

export interface BrainEngineOptions {
  readonly store: ChatStore;
  readonly hub: InboundHub;
  readonly modelProvider: ModelProvider;
  readonly promptFiles?: PromptFilesProvider;
  readonly memoryRecall?: MemoryRecallProvider;
}

export interface EnqueueTurnResult {
  readonly turn: ChatTurnRecord;
  readonly duplicate: boolean;
  readonly done: Promise<ChatTurnRecord>;
}

export class BrainEngine {
  private readonly store: ChatStore;
  private readonly hub: InboundHub;
  private readonly modelProvider: ModelProvider;
  private readonly promptFiles: PromptFilesProvider;
  private readonly memoryRecall: MemoryRecallProvider;
  private readonly frozenPrefixCache = new Map<string, FrozenPrefixSnapshot>();
  private readonly chatQueues = new Map<string, Promise<void>>();

  constructor(options: BrainEngineOptions) {
    this.store = options.store;
    this.hub = options.hub;
    this.modelProvider = options.modelProvider;
    this.promptFiles = options.promptFiles ?? new FileSystemPromptFilesProvider();
    this.memoryRecall = options.memoryRecall ?? new NoopMemoryRecallProvider();
  }

  async getFrozenPrefix(chatId: string): Promise<FrozenPrefixSnapshot> {
    const chat = this.store.ensureChat({ chat_id: chatId });
    const cacheKey = `${chat.chat_id}:${chat.frozen_memory_epoch}`;
    const cached = this.frozenPrefixCache.get(cacheKey);
    if (cached) return cached;

    const [soul, memorySnapshot, user] = await Promise.all([
      this.promptFiles.loadSoul(),
      this.promptFiles.loadMemorySnapshot(chat.frozen_memory_epoch),
      this.promptFiles.loadUserProfile(),
    ]);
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

    const previous = this.chatQueues.get(chat.chat_id) ?? Promise.resolve();
    const runPromise = previous.then(() => this.executeTurn(chat.channel, submitted.turn, input));
    this.chatQueues.set(chat.chat_id, runPromise.then(() => undefined, () => undefined));
    return { turn: submitted.turn, duplicate: false, done: runPromise };
  }

  async runTurn(rawInput: SendChatInput): Promise<ChatTurnRecord> {
    return this.enqueueTurn(rawInput).done;
  }

  private async emitEvent(
    channel: string,
    chatId: string,
    turnId: string,
    kind: ChatEventRecord["kind"],
    payload: Readonly<Record<string, unknown>>,
  ): Promise<ChatEventRecord> {
    const event = this.store.appendEvent({ chat_id: chatId, turn_id: turnId, kind, payload });
    await this.hub.deliver({ channel, chat_id: chatId, event });
    return event;
  }

  private buildHistory(chatId: string, excludeTurnId: string): readonly ConversationMessage[] {
    const messages: ConversationMessage[] = [];
    for (const turn of this.store.listTurns(chatId, 20)) {
      if (turn.turn_id !== excludeTurnId && turn.status === "succeeded" && turn.reply_md !== null) {
        messages.push({ role: "user", content: turn.user_text }, { role: "assistant", content: turn.reply_md });
      }
    }
    return messages;
  }

  private async executeTurn(channel: string, turn: ChatTurnRecord, input: SendChatRequest): Promise<ChatTurnRecord> {
    this.store.updateTurnStatus(turn.turn_id, "running", { started_at: Date.now() });
    const chat = this.store.ensureChat({ chat_id: turn.chat_id });
    const frozenPrefix = await this.getFrozenPrefix(turn.chat_id);
    const contextRefs = mergeContextRefs(input.context_refs, parseMentionRefs(input.text));
    const recalledMemories = await this.memoryRecall.recall({
      query: input.text,
      chatId: turn.chat_id,
      repoSlug: input.scope_repo ?? chat.scope_repo,
      spaceId: input.scope_space_id ?? chat.scope_space_id,
      contextRefs,
      limit: 5,
    });

    await this.emitEvent(channel, turn.chat_id, turn.turn_id, "user_msg", {
      client_msg_id: turn.client_msg_id,
      text: turn.user_text,
      context_refs: contextRefs,
      prefix_hash: frozenPrefix.hash,
      frozen_memory_epoch: frozenPrefix.epoch,
    });

    const request: ModelStreamRequest = {
      chatId: turn.chat_id,
      turnId: turn.turn_id,
      frozenPrefix: frozenPrefix.content,
      prefixHash: frozenPrefix.hash,
      frozenMemoryEpoch: frozenPrefix.epoch,
      dynamicContext: buildDynamicContextText(contextRefs, recalledMemories),
      history: this.buildHistory(turn.chat_id, turn.turn_id),
      userText: turn.user_text,
      contextRefs,
      recalledMemories,
    };

    const deltaParts: string[] = [];
    let chunkIndex = 0;
    try {
      for await (const chunk of this.modelProvider.stream(request)) {
        if (chunk.kind === "delta") {
          deltaParts.push(chunk.text);
          await this.emitEvent(channel, turn.chat_id, turn.turn_id, "delta", { text: chunk.text, index: chunkIndex });
          chunkIndex += 1;
        } else {
          await this.emitEvent(channel, turn.chat_id, turn.turn_id, chunk.kind, chunk.payload);
        }
      }
      const replyMd = deltaParts.join("");
      const completed = this.store.updateTurnStatus(turn.turn_id, "succeeded", { reply_md: replyMd, completed_at: Date.now() });
      await this.emitEvent(channel, turn.chat_id, turn.turn_id, "turn_done", {
        status: "succeeded", reply_md: replyMd, prefix_hash: frozenPrefix.hash, frozen_memory_epoch: frozenPrefix.epoch,
      });
      return completed;
    } catch (err) {
      const failed = this.store.updateTurnStatus(turn.turn_id, "failed", { completed_at: Date.now() });
      await this.emitEvent(channel, turn.chat_id, turn.turn_id, "turn_done", {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
        prefix_hash: frozenPrefix.hash,
        frozen_memory_epoch: frozenPrefix.epoch,
      });
      return failed;
    }
  }
}
