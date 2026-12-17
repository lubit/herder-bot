import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import {
  bindToolContext,
  createToolAuthorizer,
  readBotContext,
  type BotContext,
  type ToolAuthorizer,
} from "../core/bot-context.ts";
import { BotIdSchema, getBot, type BotDescriptor } from "../core/bot-registry.ts";
import { collectRuntimeSecrets, loadConfig } from "../core/config.ts";
import { episodeScopeRecord, openDatabase } from "../core/db.ts";
import { HcClient } from "../core/hc-client.ts";
import { redactText } from "../core/redact.ts";
import { RepositoryScope, repositorySlug } from "../core/repo-id.ts";
import { BoardUpsertSchema, ControlPlane } from "../worker/control-plane.ts";
import { WorkerDispatcher } from "../worker/dispatcher.ts";
import { workerAgent } from "../worker/instance-guard.ts";
import { RunStatusSchema } from "../worker/run-contracts.ts";
import { distillEpisode } from "./distiller.ts";
import { repoKnowledgePath } from "./compiler.ts";
import { readScopedMemoryFile, readUserMemory, repositoryScopeForBot, scopeLabel } from "./context.ts";
import { readPublishedRevision } from "./git-publication.ts";
import { repoIdSchema } from "./memory-items.ts";
import { searchMemory, type MemoryAccess } from "./search.ts";

const PROTOCOL_VERSION = "2024-11-05";
export const MAX_MCP_FRAME_BYTES = 4 * 1024 * 1024;
const SAFE_REPO_SLUG = /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,127}$/u;

const RepositoryArgsSchema = z.object({
  repo_slug: z.string().min(1).max(256).optional(),
  canonical_repo_id: repoIdSchema.optional(),
  cwd: z.string().min(1).max(4096).optional(),
});

const MemorySearchArgsSchema = RepositoryArgsSchema.extend({
  query: z.string().max(2048).default(""),
  limit: z.number().int().min(1).max(50).default(10),
});

const RepoPitfallsArgsSchema = RepositoryArgsSchema.extend({
  limit: z.number().int().min(1).max(50).default(20),
});

const RecordLessonArgsSchema = z.object({
  episode_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
  title: z.string().min(1).max(256),
  goal: z.string().min(1).max(4000),
  summary_md: z.string().min(1).max(32_000),
  pitfalls_md: z.string().max(16_000).optional(),
  verified_level: z.enum(["verified", "pitfall", "unverified"]).default("verified"),
  repo_slug: z.string().regex(SAFE_REPO_SLUG).optional(),
  canonical_repo_id: repoIdSchema.optional(),
  user_corrections: z.array(z.string().min(1).max(4000)).max(20).optional(),
});

const RpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1),
  params: z.record(z.unknown()).optional(),
});

export interface MemoryMcpServiceOptions {
  readonly db: Database;
  readonly memoryDir: string;
  readonly secrets?: readonly string[];
  readonly hostId?: string;
  readonly botId?: string;
  readonly repositories?: RepositoryScope;
}

function parseCorrections(json: string | null): readonly string[] {
  if (!json) return [];
  try {
    const parsed = z.array(z.string()).safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

function stripContextFields(args: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { chat_id: _chatId, bot_id: _botId, turn_id: _turnId, ...rest } = args;
  return rest;
}

function asArgsRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export class MemoryMcpService {
  private readonly db: Database;
  private readonly memoryDir: string;
  private readonly secrets: readonly string[];
  private readonly hostId: string;
  private readonly repositories: RepositoryScope;
  private readonly access: MemoryAccess;

  constructor(options: MemoryMcpServiceOptions) {
    this.db = options.db;
    this.memoryDir = resolve(options.memoryDir);
    this.secrets = options.secrets ?? [];
    this.hostId = options.hostId ?? hostname();
    const botId = BotIdSchema.parse(options.botId ?? "main");
    this.repositories = options.repositories ?? new RepositoryScope(botId === "main" ? undefined : []);
    this.access = { botId, repoIds: this.repositories.ids };
  }

  private userPreferences(revision?: string | null): string {
    return this.clean(readUserMemory(this.memoryDir, revision, this.access.botId === "main" && this.repositories.ids === undefined));
  }

  private clean<T extends string | null>(text: T): T extends null ? null : string;
  private clean(text: string | null): string | null {
    return text === null ? null : redactText(text, this.secrets);
  }

  private repository(args: { readonly repo_slug?: string; readonly canonical_repo_id?: string; readonly cwd?: string }, ctx?: BotContext) {
    const chat = ctx && this.db.query<{ scope_repo: string | null }>("SELECT scope_repo FROM chats WHERE chat_id = ? AND bot_id = ?")
      .get(ctx.chatId, this.access.botId);
    const hint = args.canonical_repo_id ?? (args.cwd ? resolve(args.cwd) : args.repo_slug) ?? chat?.scope_repo;
    const canonical = this.repositories.resolve(hint);
    const slug = scopeLabel(args.repo_slug ?? (args.cwd ? repositorySlug(args.cwd) : chat?.scope_repo));
    const denied = Boolean(hint && !canonical && (this.repositories.ids !== undefined || args.canonical_repo_id || isAbsolute(hint)));
    return { canonical, slug, denied };
  }

  memorySearch(rawArgs: unknown, ctx?: BotContext) {
    const args = MemorySearchArgsSchema.parse(rawArgs ?? {});
    return this.db.transaction(() => this.search(args, ctx)).immediate();
  }

  private search(args: z.output<typeof MemorySearchArgsSchema>, ctx?: BotContext) {
    const revision = readPublishedRevision(this.db);
    const repo = this.repository(args, ctx);
    const hits = repo.denied ? [] : searchMemory(this.db, {
      query: args.query,
      repoSlug: repo.slug,
      canonicalRepoId: repo.canonical,
      onlyRepo: args.cwd !== undefined || args.canonical_repo_id !== undefined,
      limit: args.limit,
      trackRecall: true,
    }, this.access);
    return {
      episodes: hits.map((hit) => ({
        episode_id: hit.episode_id,
        title: this.clean(hit.title),
        repo_slug: this.clean(hit.repo_slug),
        verified_level: hit.verified_level,
        summary_md: this.clean(hit.summary_md),
        pitfalls_md: this.clean(hit.pitfalls_md),
        md_path: this.clean(hit.md_path),
        verified_at: new Date(hit.created_at).toISOString().slice(0, 10),
        created_at: hit.created_at,
        score: hit.score,
      })),
      user_preferences: this.userPreferences(revision),
    };
  }

  repoPitfalls(rawArgs: unknown, ctx?: BotContext) {
    const args = RepoPitfallsArgsSchema.parse(rawArgs ?? {});
    return this.db.transaction(() => this.pitfalls(args, ctx)).immediate();
  }

  private pitfalls(args: z.output<typeof RepoPitfallsArgsSchema>, ctx?: BotContext) {
    const revision = readPublishedRevision(this.db);
    const repo = this.repository(args, ctx);
    const rows = repo.denied ? [] : searchMemory(this.db, {
      repoSlug: repo.slug, canonicalRepoId: repo.canonical, limit: args.limit, onlyRepo: true, pitfallsOnly: true, trackRecall: true,
    }, this.access);

    const correctionsSet = new Set<string>();
    const pitfalls = rows.map((row) => {
      const corrections = parseCorrections(row.user_corrections_json).map((value) => this.clean(value));
      for (const item of corrections) correctionsSet.add(item);
      return {
        episode_id: row.episode_id,
        title: this.clean(row.title),
        repo_slug: this.clean(row.repo_slug),
        verified_level: row.verified_level,
        pitfalls_md: this.clean(row.pitfalls_md),
        summary_md: this.clean(row.summary_md),
        user_corrections: corrections,
        md_path: this.clean(row.md_path),
        verified_at: new Date(row.created_at).toISOString().slice(0, 10),
      };
    });

    const knowledge = repo.denied ? undefined : repo.canonical ? repoKnowledgePath(repo.canonical)
      : this.access.botId === "main" && repo.slug && SAFE_REPO_SLUG.test(repo.slug) ? "knowledge/" + repo.slug + ".md" : undefined;
    return {
      repo_slug: this.clean(repo.slug ?? null),
      pitfalls,
      user_corrections: Array.from(correctionsSet),
      knowledge_md: knowledge ? this.clean(readScopedMemoryFile(this.memoryDir, knowledge, revision)) : "",
      user_preferences: this.userPreferences(revision),
    };
  }

  recordLesson(rawArgs: unknown, ctx?: BotContext) {
    const args = RecordLessonArgsSchema.parse(rawArgs ?? {});
    const repo = this.repository(args, ctx);
    if (repo.denied) throw new Error("Repository is outside allowed bot scope");
    const clean = (text: string) => redactText(text, this.secrets);
    const episodeId = args.episode_id ?? `lesson-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const row = distillEpisode(
      { db: this.db, memoryDir: this.memoryDir, secrets: this.secrets },
      {
        episodeId,
        hostId: this.hostId,
        harness: "shell",
        repoSlug: repo.slug && SAFE_REPO_SLUG.test(repo.slug) ? repo.slug : undefined,
        title: clean(args.title),
        goal: clean(args.goal),
        summaryMd: clean(args.summary_md),
        pitfallsMd: args.pitfalls_md !== undefined ? clean(args.pitfalls_md) : undefined,
        verifiedLevel: args.verified_level,
        userCorrections: args.user_corrections?.map(clean),
        gitCommits: [episodeScopeRecord({ bot_id: this.access.botId, canonical_repo_id: repo.canonical ?? null,
          scope: "bot_private", source: "lesson" })],
        createdAt: Date.now(),
      },
    );
    return {
      episode_id: row.episode_id,
      title: row.title,
      repo_slug: row.repo_slug,
      verified_level: row.verified_level,
      md_path: row.md_path,
      verified_at: new Date(row.created_at).toISOString().slice(0, 10),
    };
  }
}

const TOOL_DEFINITIONS = [
  {
    name: "memory_search",
    description: "Search cross-agent verified episodes and pitfalls via FTS5, plus USER.md preferences.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query (supports CJK, error codes, and keywords)." },
        repo_slug: { type: "string", description: "Optional repository slug to boost ranking." },
        canonical_repo_id: { type: "string", description: "Limit to this authorized repository ID." },
        cwd: { type: "string", description: "Limit to the authorized repository containing this directory." },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
      },
      required: ["query"],
    },
  },
  {
    name: "repo_pitfalls",
    description: "Retrieve known pitfalls, user corrections, knowledge/<repo>.md summary, and USER.md guidelines for a repository.",
    inputSchema: {
      type: "object",
      properties: {
        repo_slug: { type: "string", description: "Target repository slug." },
        canonical_repo_id: { type: "string", description: "Canonical ID of an authorized repository." },
        cwd: { type: "string", description: "Working directory path used to infer repo_slug if omitted." },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      },
    },
  },
  {
    name: "record_lesson",
    description: "Redact secrets and persist a verified engineering lesson/pitfall into SQLite FTS5 and memory Git repository.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        goal: { type: "string" },
        summary_md: { type: "string" },
        pitfalls_md: { type: "string" },
        verified_level: { type: "string", enum: ["verified", "pitfall", "unverified"], default: "verified" },
        repo_slug: { type: "string" },
        user_corrections: { type: "array", items: { type: "string" } },
      },
      required: ["title", "goal", "summary_md"],
    },
  },
  {
    name: "board_upsert_item",
    description: "Create or update an item on the user's Herdr Board. Pass the current chat_id to receive actions in this thread.",
    inputSchema: {
      type: "object",
      properties: {
        item_id: { type: "string" },
        chat_id: { type: "string" },
        kind: { type: "string", enum: BoardUpsertSchema.shape.kind.options },
        status: { type: "string", enum: BoardUpsertSchema.shape.status.options },
        title: { type: "string" },
        summary: { type: "string" },
        choices: { type: "array", items: { type: "string" } },
      },
      required: ["kind", "status", "title"],
    },
  },
  {
    name: "worker_dispatch",
    description: "Dispatch a sandboxed coding worker in a linked worktree and create a Board item for the task.",
    inputSchema: {
      type: "object",
      properties: {
        chat_id: { type: "string", default: "default" },
        repo_path: { type: "string", description: "Absolute path to the target Git repository." },
        task_spec: { type: "string", description: "Task, scope, and acceptance criteria." },
        agent: { type: "string", enum: workerAgent.options, default: "codex" },
        title: { type: "string" },
        external_id: { type: "string", description: "Stable task identifier to prevent multiple active dispatches for the same task." },
      },
      required: ["repo_path", "task_spec"],
    },
  },
  {
    name: "worker_status",
    description: "List active and recent workers and their replies, optionally filtered by work_id or chat_id.",
    inputSchema: {
      type: "object",
      properties: {
        work_id: { type: "string" },
        chat_id: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
    },
  },
  {
    name: "worker_stop",
    description: "Stop a worker that the user has not kept, without removing its worktree.",
    inputSchema: {
      type: "object",
      properties: { work_id: { type: "string" } },
      required: ["work_id"],
    },
  },
  {
    name: "run_dispatch",
    description: "Dispatch one or more parallel sandboxed workers under a tracked orchestration run.",
    inputSchema: {
      type: "object",
      properties: {
        objective: { type: "string" },
        dispatches: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              target_kind: { type: "string", enum: ["worker"], default: "worker" },
              target_agent: { type: "string", enum: workerAgent.options, default: "codex" },
              repo_path: { type: "string" },
              title: { type: "string" },
              task_spec: { type: "string" },
            },
            required: ["repo_path", "title", "task_spec"],
          },
        },
      },
      required: ["objective", "dispatches"],
    },
  },
  {
    name: "run_status",
    description: "Inspect orchestration runs, dispatches, and open worker questions for this bot.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string" },
        status: { type: "string", enum: RunStatusSchema.options },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
    },
  },
  {
    name: "run_cancel",
    description: "Cancel an orchestration run while preserving human-kept workers.",
    inputSchema: {
      type: "object",
      properties: { run_id: { type: "string" } },
      required: ["run_id"],
    },
  },
] as const;

export interface McpServerOptions extends MemoryMcpServiceOptions {
  readonly controls?: ControlPlane;
  readonly input?: Readable;
  readonly output?: Writable;
  readonly env?: NodeJS.ProcessEnv;
  readonly configDir?: string;
  readonly botDescriptor?: BotDescriptor;
  readonly botContext?: BotContext;
  readonly toolAuthorizer?: ToolAuthorizer;
}

export interface McpServerHandle {
  readonly service: MemoryMcpService;
  start(): void;
  stop(): Promise<void>;
}

type FramingMode = "ndjson" | "content-length";

interface ResolvedTrust {
  readonly botId: string;
  readonly trustedChatId?: string;
  readonly turnId?: string;
  readonly descriptor?: BotDescriptor;
  readonly authorizer: ToolAuthorizer;
  readonly explicitContext?: BotContext;
}

function buildTrustScope(options: McpServerOptions): {
  readonly trust?: ResolvedTrust;
  readonly repositories?: RepositoryScope;
} {
  const envBotId = options.env?.HERDR_BOT_ID?.trim() || undefined;
  const envChatId = options.env?.HERDR_BOT_CHAT_ID?.trim() || undefined;
  const hasTrustConfig = Boolean(
    options.botContext || options.botDescriptor || options.toolAuthorizer || envBotId || envChatId,
  );
  if (!hasTrustConfig) {
    return { repositories: options.repositories };
  }
  const rawBotId = options.botContext?.botId ?? options.botDescriptor?.botId ?? envBotId ?? "main";
  const botId = BotIdSchema.parse(rawBotId);
  const configDir = options.configDir ?? options.env?.HERDR_BOT_CONFIG_DIR?.trim() ?? undefined;
  const descriptor = options.botDescriptor ?? (configDir ? getBot(configDir, botId) ?? undefined : undefined);
  const authorizer = options.toolAuthorizer ?? createToolAuthorizer(
    options.db,
    descriptor ?? { botId, allowedTools: undefined, allowedRepos: undefined, canDelegateTo: [] },
  );
  const repositories = options.repositories ?? new RepositoryScope(descriptor?.allowedRepos ?? (botId === "main" ? undefined : []));
  return {
    trust: {
      botId,
      trustedChatId: options.botContext?.chatId ?? envChatId,
      turnId: options.botContext?.turnId,
      descriptor,
      authorizer,
      explicitContext: options.botContext,
    },
    repositories,
  };
}

function resolveCallContext(db: Database, trust: ResolvedTrust, rawArgs: Record<string, unknown>): BotContext {
  const candidateChatId = trust.trustedChatId
    ?? (typeof rawArgs.chat_id === "string" && rawArgs.chat_id.trim() ? rawArgs.chat_id.trim() : undefined)
    ?? (trust.botId === "main" ? "default" : `${trust.botId}:home`);
  const persisted = readBotContext(db, trust.botId, candidateChatId, trust.turnId);
  if (persisted) {
    if (trust.explicitContext?.turnKind === "run_summary" && persisted.turnKind !== "run_summary") {
      return { ...persisted, turnKind: "run_summary" };
    }
    return persisted;
  }
  // If chat exists in DB under a different bot_id, deny immediately.
  const owner = db.query<{ bot_id: string }>("SELECT bot_id FROM chats WHERE chat_id = ?").get(candidateChatId);
  if (owner && owner.bot_id !== trust.botId) {
    throw new Error(`Permission denied: chat ${candidateChatId} does not belong to bot ${trust.botId}`);
  }
  if (trust.explicitContext) return trust.explicitContext;
  return { botId: trust.botId, chatId: candidateChatId, turnId: trust.turnId, turnKind: "user", principal: "bot" };
}

export function createMcpServer(options: McpServerOptions): McpServerHandle {
  const { trust, repositories } = buildTrustScope(options);
  const service = new MemoryMcpService({ ...options, botId: trust?.botId ?? options.botId, repositories });
  const controls = options.controls ?? new ControlPlane(options.db, undefined, options.secrets);
  const inFlight = new Set<Promise<void>>();
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  let buffer = Buffer.alloc(0);
  let active = false;

  const visibleTools = trust?.descriptor?.allowedTools
    ? TOOL_DEFINITIONS.filter((tool) => trust.descriptor!.allowedTools!.includes(tool.name))
    : TOOL_DEFINITIONS;

  const writeFrame = (payload: Record<string, unknown>, mode: FramingMode) => {
    const json = JSON.stringify(payload);
    if (mode === "content-length") {
      const len = Buffer.byteLength(json, "utf8");
      output.write(`Content-Length: ${len}\r\n\r\n${json}`);
    } else {
      output.write(`${json}\n`);
    }
  };

  const handleMessage = (rawJson: string, mode: FramingMode) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      writeFrame({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, mode);
      return;
    }

    const req = RpcRequestSchema.safeParse(parsed);
    if (!req.success) {
      writeFrame({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, mode);
      return;
    }

    const { id, method, params } = req.data;
    if (id === undefined) return;

    const reportError = (err: unknown) => {
      const message = redactText(err instanceof Error ? err.message : String(err), options.secrets);
      writeFrame({ jsonrpc: "2.0", id, error: { code: -32602, message } }, mode);
    };

    const writeToolResult = (result: unknown) => writeFrame({
      jsonrpc: "2.0", id,
      result: {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
        isError: false,
      },
    }, mode);

    try {
      if (method === "initialize") {
        writeFrame({
          jsonrpc: "2.0", id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: "herdr-bot-mcp", version: "0.1.0" },
          },
        }, mode);
        return;
      }
      if (method === "ping") { writeFrame({ jsonrpc: "2.0", id, result: {} }, mode); return; }
      if (method === "tools/list") { writeFrame({ jsonrpc: "2.0", id, result: { tools: visibleTools } }, mode); return; }
      if (method === "tools/call") {
        const call = z.object({ name: z.string().min(1), arguments: z.unknown().optional() }).parse(params ?? {});
        const rawArgs = asArgsRecord(call.arguments);
        let ctx: BotContext | undefined;
        let effectiveArgs: unknown = call.arguments;
        if (trust) {
          ctx = resolveCallContext(options.db, trust, rawArgs);
          const bound = bindToolContext(rawArgs, ctx);
          if (!trust.authorizer.authorize(ctx, call.name, bound)) {
            throw new Error(`Permission denied for tool: ${call.name}`);
          }
          effectiveArgs = bound;
        }
        const cleanArgs = stripContextFields(asArgsRecord(effectiveArgs));

        let result: unknown;
        if (call.name === "memory_search") result = service.memorySearch(effectiveArgs, ctx);
        else if (call.name === "repo_pitfalls") result = service.repoPitfalls(effectiveArgs, ctx);
        else if (call.name === "record_lesson") result = service.recordLesson(effectiveArgs, ctx);
        else if (call.name === "board_upsert_item") result = controls.upsertItem(effectiveArgs);
        else if (call.name === "worker_status") result = controls.workerStatus(effectiveArgs);
        else if (call.name === "worker_dispatch") result = controls.dispatchWorker(effectiveArgs, ctx);
        else if (call.name === "worker_stop") result = controls.stopWorker(effectiveArgs);
        else if (call.name === "run_dispatch") result = controls.dispatchRun(effectiveArgs, ctx);
        else if (call.name === "run_status") result = controls.runStatus(cleanArgs, ctx);
        else if (call.name === "run_cancel") result = controls.cancelRun(cleanArgs, ctx);
        else {
          writeFrame({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${call.name}` } }, mode);
          return;
        }
        if (result instanceof Promise) {
          const pending = result.then(writeToolResult, reportError).finally(() => inFlight.delete(pending));
          inFlight.add(pending);
        } else writeToolResult(result);
        return;
      }
      writeFrame({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } }, mode);
    } catch (err) { reportError(err); }
  };

  const drainBuffer = () => {
    while (buffer.length > 0) {
      let start = 0;
      while (start < buffer.length && (buffer[start] === 0x20 || buffer[start] === 0x09 || buffer[start] === 0x0d || buffer[start] === 0x0a)) {
        start += 1;
      }
      if (start > 0) buffer = buffer.subarray(start);
      if (buffer.length === 0) return;

      const peek = buffer.subarray(0, Math.min(32, buffer.length)).toString("ascii");
      if (/^content-length\s*:/i.test(peek)) {
        const sepIdx = buffer.indexOf("\r\n\r\n");
        const altIdx = sepIdx === -1 ? buffer.indexOf("\n\n") : sepIdx;
        const sepLen = sepIdx !== -1 ? 4 : 2;
        if (altIdx === -1) return;

        const headerText = buffer.subarray(0, altIdx).toString("ascii");
        const match = /content-length\s*:\s*(\d+)/i.exec(headerText);
        if (!match?.[1]) { buffer = buffer.subarray(altIdx + sepLen); continue; }
        const contentLen = Number.parseInt(match[1], 10);
        if (!Number.isSafeInteger(contentLen) || contentLen < 0 || contentLen > MAX_MCP_FRAME_BYTES) {
          buffer = Buffer.alloc(0);
          writeFrame(
            { jsonrpc: "2.0", id: null, error: { code: -32600, message: `Frame exceeds maximum size limit (${MAX_MCP_FRAME_BYTES} bytes)` } },
            "content-length",
          );
          return;
        }
        const bodyStart = altIdx + sepLen;
        if (buffer.length < bodyStart + contentLen) return;
        const body = buffer.subarray(bodyStart, bodyStart + contentLen).toString("utf8");
        buffer = buffer.subarray(bodyStart + contentLen);
        handleMessage(body, "content-length");
        continue;
      }

      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) return;
      const line = buffer.subarray(0, nlIdx).toString("utf8").trim();
      buffer = buffer.subarray(nlIdx + 1);
      if (line.length > 0) handleMessage(line, "ndjson");
    }
  };

  const onData = (chunk: Buffer | string) => {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (buffer.length + bytes.length > MAX_MCP_FRAME_BYTES) {
      const peek = (buffer.length > 0 ? buffer : bytes).subarray(0, 32).toString("ascii");
      const mode: FramingMode = /^content-length\s*:/i.test(peek.trimStart()) ? "content-length" : "ndjson";
      buffer = Buffer.alloc(0);
      writeFrame(
        { jsonrpc: "2.0", id: null, error: { code: -32600, message: `Frame exceeds maximum size limit (${MAX_MCP_FRAME_BYTES} bytes)` } },
        mode,
      );
      return;
    }
    buffer = Buffer.concat([buffer, bytes]);
    drainBuffer();
  };

  return {
    service,
    start() {
      if (active) return;
      active = true;
      input.on("data", onData);
    },
    async stop() {
      active = false;
      input.off("data", onData);
      await Promise.allSettled(inFlight);
    },
  };
}

export async function startStdioMcpServer(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const configuredBotId = env.HERDR_BOT_ID?.trim();
  const botId = configuredBotId ? BotIdSchema.parse(configuredBotId) : "main";
  const config = loadConfig(env, botId);
  const db = openDatabase(config.dbPath, { recoverRunning: false });
  const secrets = collectRuntimeSecrets(config, env);
  const dispatcher = new WorkerDispatcher(db, new HcClient(), { stateDir: config.stateDir, secrets });
  const hasScopedEnv = Boolean(configuredBotId || env.HERDR_BOT_CHAT_ID?.trim());
  const botDescriptor = hasScopedEnv ? getBot(config.configDir, botId) ?? undefined : undefined;
  const server = createMcpServer({
    db,
    memoryDir: config.memoryDir,
    secrets,
    repositories: repositoryScopeForBot(config, process.cwd()),
    controls: new ControlPlane(db, dispatcher, secrets),
    ...(hasScopedEnv ? { env, configDir: config.configDir, botDescriptor } : {}),
  });

  let done!: () => void;
  const ended = new Promise<void>((resolveDone) => { done = resolveDone; });
  process.stdin.once("end", done);
  process.stdin.once("close", done);
  process.once("SIGINT", done);
  process.once("SIGTERM", done);
  try {
    server.start();
    await ended;
    await server.stop();
  } finally {
    process.stdin.off("end", done);
    process.stdin.off("close", done);
    process.off("SIGINT", done);
    process.off("SIGTERM", done);
    process.stdin.pause();
    db.close();
  }
}
