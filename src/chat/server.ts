import type { Database } from "bun:sqlite";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { EndpointAuthorizationMatrix, type EndpointAuthorization, type EndpointPrincipal, type ScopedBotTokens } from "../core/bot-context.ts";
import type { BotId } from "../core/bot-registry.ts";
import type { ModelSelection, ModelSelectionPatchInput } from "../core/config.ts";
import { UnknownBotError, type BotRuntimeManager } from "../daemon/bot-runtime-manager.ts";
import { adoptCandidate } from "../evolution/autonomy.ts";
import { buildBotSummary, computeEvolutionStats } from "../evolution/stats.ts";
import { SqliteRunStore } from "../worker/run-store.ts";
import {
  CannotArchiveHomeChatError, ProjectsSyncSchema, ThreadBotMismatchError,
  ThreadCloseSchema, ThreadOpenSchema, ThreadStopSchema, type ThreadManager,
} from "../worker/thread-manager.ts";
import { buildOrcaBoardPayload, OrcaItemActionSchema, performOrcaItemAction } from "./board-routes.ts";
import type { BrainEngine, ProviderRegistry } from "./brain.ts";
import type { HerdrLocalChannelAdapter, InboundHub } from "./channel.ts";
import { registerModelRoutes, selectModelForServer, type ModelRoutesDeps } from "./routes/model-routes.ts";
import { handleStrictWorkerKeep, registerOrcaRunRoutes } from "./routes/orca-runs.ts";
import {
  ChatCancelRequestSchema, CorrectionRequestSchema, EndpointFileSchema, EventsQuerySchema,
  IdempotencyConflictError, ProposalActionRequestSchema, SendChatRequestSchema, WorkerKeepRequestSchema,
  WsAuthFrameSchema, WsClientMessageSchema, type ChatEventRecord, type ChatStore, type CorrectionRequest,
  type EndpointFile, type ProposalActionRequest, type WorkerActionHandler, type WorkerKeepRequest,
} from "./contracts.ts";

const EMPTY_STATS = Object.freeze({
  totalRuns: 0, independentCompletionRate: 0, avgHumanInterventions: 0,
  firstPassAcceptanceRate: 0, topBlockers: [], byCategory: [],
});
const EMPTY_SUMMARY = Object.freeze({
  episodes_count: 0, active_skills_count: 0, pending_items: [], recent_episodes: [], recent_chats: [], stats: EMPTY_STATS,
});

interface WsConnData {
  authenticated: boolean;
  chatId?: string;
  lastSentSeq: number;
  authTimer: ReturnType<typeof setTimeout> | null;
}

export interface HttpRouteContext {
  readonly request: Request;
  readonly url: URL;
  readonly principal: EndpointPrincipal;
  readonly body: unknown;
}

export interface HttpRoute {
  readonly method: string;
  readonly path: string;
  readonly auth?: EndpointAuthorization;
  readonly handler: (context: HttpRouteContext) => Response | Promise<Response>;
  readonly allowLegacyToken?: boolean;
}

export interface ChatServerOptions {
  readonly store: ChatStore;
  readonly hub: InboundHub;
  readonly localAdapter: HerdrLocalChannelAdapter;
  readonly brain?: BrainEngine;
  readonly runtimes?: BotRuntimeManager;
  readonly runStore?: SqliteRunStore;
  readonly deliverPendingAnswers?: () => Promise<number>;
  readonly stopWorker?: (workId: string) => Promise<unknown>;
  readonly botTokens?: ScopedBotTokens;
  readonly db?: Database;
  readonly botDir?: string;
  readonly configDir?: string;
  readonly memoryDir?: string;
  readonly secrets?: readonly string[];
  readonly workerActions?: WorkerActionHandler;
  readonly threads?: Pick<ThreadManager, "openThread" | "stopThread" | "syncProjects" | "notify">
    & Partial<Pick<ThreadManager, "closeThread" | "isStopping">>;
  readonly endpointPath?: string;
  readonly host?: string;
  readonly port?: number;
  readonly token?: string;
  readonly generation?: number;
  readonly authTimeoutMs?: number;
}

export interface StartedServerInfo extends EndpointFile {
  readonly endpointPath: string;
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function constantTimeTokenMatch(expected: string, candidate: string | null | undefined): boolean {
  return Boolean(candidate) && timingSafeEqual(sha256Digest(expected), sha256Digest(candidate!));
}

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function writeEndpointAtomic(endpointPath: string, data: EndpointFile): void {
  const dir = dirname(endpointPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${endpointPath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, endpointPath);
  chmodSync(endpointPath, 0o600);
}

export class ChatServer {
  private readonly store: ChatStore;
  private readonly hub: InboundHub;
  private readonly localAdapter: HerdrLocalChannelAdapter;
  private readonly brain?: BrainEngine;
  private readonly runtimes?: BotRuntimeManager;
  private readonly runStore?: SqliteRunStore;
  private readonly botTokens?: ScopedBotTokens;
  private readonly db?: Database;
  private readonly botDir?: string;
  private readonly memoryDir?: string;
  private readonly secrets?: readonly string[];
  private readonly workerActions?: WorkerActionHandler;
  private readonly threads?: ChatServerOptions["threads"];
  private readonly endpointPath: string;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly token: string;
  private readonly generation: number;
  private readonly authTimeoutMs: number;

  private server: Bun.Server<WsConnData> | null = null;
  private unsubscribeAdapter: (() => void) | null = null;
  private readonly wsClients = new Set<Bun.ServerWebSocket<WsConnData>>();
  private readonly routes = new Map<string, Map<string, HttpRoute>>();
  private readonly modelRoutes: ModelRoutesDeps;

  constructor(options: ChatServerOptions) {
    if (!options.brain && !options.runtimes) {
      throw new Error("ChatServer requires either brain or runtimes");
    }
    this.store = options.store;
    this.hub = options.hub;
    this.localAdapter = options.localAdapter;
    this.brain = options.brain;
    this.runtimes = options.runtimes;
    this.runStore = options.runStore;
    this.botTokens = options.botTokens;
    this.db = options.db;
    this.botDir = options.botDir;
    this.memoryDir = options.memoryDir ?? options.runtimes?.memoryDir;
    this.secrets = options.secrets;
    this.workerActions = options.workerActions;
    this.threads = options.threads;
    this.endpointPath = options.endpointPath ?? join(homedir(), ".local", "state", "herdr-bot", "endpoint.json");
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 0;
    this.token = options.token ?? randomBytes(32).toString("hex");
    this.generation = options.generation ?? 1;
    this.authTimeoutMs = options.authTimeoutMs ?? 5_000;
    this.registerReadRoutes();
    this.registerMutationRoutes();
    this.registerThreadRoutes();
    this.modelRoutes = {
      store: this.store, localAdapter: this.localAdapter, db: this.db, botDir: this.botDir,
      brain: this.brain, runtimes: this.runtimes, configDir: options.configDir,
      subscribedChatIds: () => Array.from(this.wsClients).flatMap(({ data }) =>
        data.authenticated && data.chatId !== undefined ? [data.chatId] : []),
    };
    registerModelRoutes(this, this.modelRoutes);
    if (this.runStore) {
      registerOrcaRunRoutes(this, {
        store: this.runStore,
        deliverPendingAnswers: options.deliverPendingAnswers,
        stopWorker: options.stopWorker,
      });
    }
  }

  async start(): Promise<StartedServerInfo> {
    if (this.server) throw new Error("ChatServer is already started");
    await this.hub.startAll();
    this.unsubscribeAdapter = this.localAdapter.subscribe((envelope) => this.broadcastEvent(envelope.event));

    this.server = Bun.serve<WsConnData>({
      hostname: this.host,
      port: this.requestedPort,
      fetch: (req, server) => this.handleHttp(req, server),
      websocket: {
        open: (ws) => this.handleWsOpen(ws),
        message: (ws, message) => this.handleWsMessage(ws, message),
        close: (ws) => this.handleWsClose(ws),
      },
    });

    const endpoint = EndpointFileSchema.parse({
      port: this.server.port,
      token: this.token,
      pid: process.pid,
      generation: this.generation,
    });
    writeEndpointAtomic(this.endpointPath, endpoint);
    return { ...endpoint, endpointPath: this.endpointPath };
  }

  async stop(): Promise<void> {
    this.unsubscribeAdapter?.();
    this.unsubscribeAdapter = null;

    for (const ws of this.wsClients) {
      if (ws.data.authTimer) clearTimeout(ws.data.authTimer);
      ws.data.authTimer = null;
      ws.close(1001, "server_stopping");
    }
    this.wsClients.clear();

    if (this.server) {
      const active = this.server;
      this.server = null;
      await Promise.race([
        active.stop(true),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 50);
          timer.unref?.();
        }),
      ]);
    }
    this.cleanupEndpointFile();
  }

  private cleanupEndpointFile(): void {
    try {
      if (!existsSync(this.endpointPath)) return;
      const parsed = EndpointFileSchema.safeParse(JSON.parse(readFileSync(this.endpointPath, "utf8")));
      if (parsed.success && parsed.data.pid === process.pid && parsed.data.generation === this.generation) {
        unlinkSync(this.endpointPath);
      }
    } catch {
      // Ignore cleanup race if file was already removed.
    }
  }

  registerRoute(route: HttpRoute): void {
    const method = route.method.toUpperCase();
    const methods = this.routes.get(route.path) ?? new Map<string, HttpRoute>();
    if (methods.has(method)) throw new Error(`Route already registered: ${method} ${route.path}`);
    methods.set(method, { ...route, method });
    this.routes.set(route.path, methods);
  }

  private authenticateHttp(req: Request, allowLegacyToken: boolean): EndpointPrincipal | null {
    const auth = req.headers.get("authorization");
    const bearer = auth && auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : null;
    const token = bearer ?? (allowLegacyToken ? req.headers.get("x-bot-token")?.trim() ?? null : null);
    if (!token) return null;
    if (constantTimeTokenMatch(this.token, token)) return { kind: "human" };
    if (bearer && this.botTokens) return this.botTokens.verify(bearer);
    return null;
  }

  private brainForChat(chatId: string | undefined): BrainEngine {
    if (this.runtimes) return chatId ? this.runtimes.forChat(chatId).brain : this.runtimes.get("main").brain;
    return this.brain!;
  }

  private providersForChat(chatId: string | undefined): ProviderRegistry {
    return this.brainForChat(chatId).providers;
  }

  private strictRunStore(): SqliteRunStore | undefined {
    if (this.runStore) return this.runStore;
    if (this.db && !this.workerActions) return new SqliteRunStore(this.db, { secrets: this.secrets });
    return undefined;
  }

  private handleHttp(req: Request, server: Bun.Server<WsConnData>): Response | Promise<Response> | undefined {
    const url = new URL(req.url);
    if (url.pathname === "/v1/ws" && req.method !== "POST") {
      if (server.upgrade(req, { data: { authenticated: false, lastSentSeq: 0, authTimer: null } })) {
        return undefined;
      }
      return jsonResponse({ ok: false, error: "websocket_upgrade_failed" }, 400);
    }
    return this.handleHttpRequest(req, url);
  }

  private async handleHttpRequest(req: Request, url: URL): Promise<Response> {
    if (url.pathname === "/v1/health" && req.method === "GET") {
      return jsonResponse({ ok: true, pid: process.pid, generation: this.generation, channel: this.localAdapter.id });
    }
    const methods = this.routes.get(url.pathname);
    const route = methods?.get(req.method);
    // Preserve the legacy 401/404 behavior on paths without a matching method.
    const allowLegacyToken = route ? route.allowLegacyToken ?? false
      : !methods || [...methods.values()].some((candidate) => candidate.allowLegacyToken);
    const principal = this.authenticateHttp(req, allowLegacyToken);
    if (!principal) return jsonResponse({ ok: false, error: "unauthorized" }, 401);
    if (url.pathname === "/v1/ws" && req.method === "POST") {
      return jsonResponse({ ok: false, error: "websocket_upgrade_failed" }, 400);
    }
    if (!route) return jsonResponse({ ok: false, error: "not_found" }, 404);
    if (!EndpointAuthorizationMatrix[route.auth ?? "human"][principal.kind]) {
      return jsonResponse({ ok: false, error: "forbidden" }, 403);
    }
    const body = req.method === "POST" ? await req.json().catch(() => null) : undefined;
    return route.handler({ request: req, url, principal, body });
  }

  private registerReadRoutes(): void {
    this.registerRoute({ method: "GET", path: "/v1/stats", auth: "human", allowLegacyToken: true, handler: ({ url }) => this.handleStats(url) });
    this.registerRoute({ method: "GET", path: "/v1/summary", auth: "human", allowLegacyToken: true, handler: ({ url }) => this.handleSummary(url) });
    this.registerRoute({ method: "GET", path: "/v1/orca/board", auth: "human", allowLegacyToken: true, handler: ({ url }) => this.handleOrcaBoard(url) });
    this.registerRoute({ method: "GET", path: "/v1/chat/events", auth: "human", allowLegacyToken: true, handler: ({ url }) => this.handleEvents(url) });
  }

  private registerMutationRoutes(): void {
    this.registerRoute({ method: "POST", path: "/v1/chat/cancel", auth: "human", handler: ({ body }) => this.handleChatCancel(body) });
    this.registerRoute({ method: "POST", path: "/v1/chat/send", auth: "human", allowLegacyToken: true, handler: ({ body }) => this.handleChatSend(body) });
    this.registerRoute({ method: "POST", path: "/v1/worker/keep", auth: "human", allowLegacyToken: true, handler: ({ body }) => this.handleWorkerKeep(body) });
    this.registerRoute({ method: "POST", path: "/v1/corrections", auth: "human", allowLegacyToken: true, handler: ({ body }) => this.handleCorrection(body) });
    this.registerRoute({ method: "POST", path: "/v1/proposals/action", auth: "human", allowLegacyToken: true, handler: ({ body }) => this.handleProposalAction(body) });
    this.registerRoute({ method: "POST", path: "/v1/orca/items/action", auth: "human", allowLegacyToken: true, handler: ({ body }) => this.handleOrcaItemAction(body) });
  }

  private registerThreadRoutes(): void {
    this.registerRoute({ method: "POST", path: "/v1/threads/open", auth: "human",
      handler: ({ body }) => this.handleThreadMutation(async (threads) => jsonResponse(await threads.openThread(ThreadOpenSchema.parse(body)))) });
    this.registerRoute({ method: "POST", path: "/v1/threads/stop", auth: "human",
      handler: ({ body }) => this.handleThreadMutation(async (threads) => jsonResponse(await threads.stopThread(ThreadStopSchema.parse(body)))) });
    this.registerRoute({ method: "POST", path: "/v1/threads/close", auth: "human",
      handler: ({ body }) => this.handleThreadMutation(async (threads) => {
        if (!threads.closeThread) return jsonResponse({ ok: false, error: "threads_unavailable" }, 503);
        return jsonResponse(await threads.closeThread(ThreadCloseSchema.parse(body)));
      }) });
    this.registerRoute({ method: "POST", path: "/v1/projects/sync", auth: "human",
      handler: ({ body }) => this.handleThreadMutation((threads) => jsonResponse(threads.syncProjects(ProjectsSyncSchema.parse(body)))) });
  }

  private handleStats(url: URL): Response {
    const repoScope = url.searchParams.get("repo_scope") ?? url.searchParams.get("repo") ?? undefined;
    const stats = this.db ? computeEvolutionStats(this.db, { repoScope: repoScope || undefined }) : EMPTY_STATS;
    return jsonResponse({ ok: true, stats }, 200);
  }

  private handleSummary(url: URL): Response {
    const repoScope = url.searchParams.get("repo_scope") ?? url.searchParams.get("repo") ?? undefined;
    const summary = this.db ? buildBotSummary(this.db, { repoScope: repoScope || undefined }) : EMPTY_SUMMARY;
    return jsonResponse({ ok: true, ...summary }, 200);
  }

  private handleOrcaBoard(url: URL): Response {
    const repoScope = url.searchParams.get("repo_scope") ?? url.searchParams.get("repo") ?? undefined;
    const closedRaw = Number.parseInt(url.searchParams.get("closed_limit") ?? "5", 10);
    const closedLimit = Number.isFinite(closedRaw) && closedRaw > 0 ? closedRaw : 5;
    const payload = buildOrcaBoardPayload(
      {
        db: this.db, store: this.store, localAdapter: this.localAdapter,
        botDir: this.botDir, memoryDir: this.memoryDir, secrets: this.secrets,
      },
      { repoScope: repoScope || undefined, closedLimit, modelConfig: this.providersForChat(undefined).catalog() },
    );
    return jsonResponse(payload, 200);
  }

  private handleEvents(url: URL): Response {
    const parsed = EventsQuerySchema.safeParse({
      chat_id: url.searchParams.get("chat_id") ?? undefined,
      after_seq: url.searchParams.get("after_seq") ?? 0,
      limit: url.searchParams.get("limit") ?? 200,
    });
    if (!parsed.success) return jsonResponse({ ok: false, error: "invalid_query", issues: parsed.error.issues }, 400);
    const events = this.store.listEventsAfter(parsed.data.chat_id, parsed.data.after_seq, parsed.data.limit);
    const last = events[events.length - 1];
    return jsonResponse({ ok: true, events, last_seq: last ? last.seq : parsed.data.after_seq });
  }

  private handleChatCancel(body: unknown): Response {
    const parsed = ChatCancelRequestSchema.safeParse(body);
    if (!parsed.success) return jsonResponse({ ok: false, error: "invalid_payload", issues: parsed.error.issues }, 400);
    const turnId = this.runtimes
      ? this.runtimes.cancelTurn(parsed.data.chat_id, parsed.data.turn_id)
      : this.brain!.cancelTurn(parsed.data.chat_id, parsed.data.turn_id);
    return jsonResponse({ ok: true, cancelled: turnId !== null, turn_id: turnId });
  }

  private handleChatSend(body: unknown): Response {
    const parsed = SendChatRequestSchema.safeParse(body);
    if (!parsed.success) return jsonResponse({ ok: false, error: "invalid_payload", issues: parsed.error.issues }, 400);
    if (this.threads?.isStopping?.(parsed.data.chat_id)) return jsonResponse({ ok: false, error: "thread_stopping" }, 409);
    try {
      const enqueued = this.brainForChat(parsed.data.chat_id).enqueueTurn(parsed.data);
      return jsonResponse(
        { ok: true, chat_id: enqueued.turn.chat_id, turn_id: enqueued.turn.turn_id, status: enqueued.turn.status, duplicate: enqueued.duplicate },
        enqueued.duplicate ? 200 : 202,
      );
    } catch (err) {
      if (err instanceof IdempotencyConflictError) {
        return jsonResponse({ ok: false, error: "idempotency_conflict", message: err.message }, 409);
      }
      if (err instanceof UnknownBotError) {
        return jsonResponse({ ok: false, error: "bot_not_found", message: err.message }, 404);
      }
      return jsonResponse({ ok: false, error: "internal_error", message: err instanceof Error ? err.message : String(err) }, 500);
    }
  }

  private async handleWorkerKeep(body: unknown): Promise<Response> {
    const strict = this.strictRunStore();
    if (strict) return handleStrictWorkerKeep(strict, body);
    const parsed = WorkerKeepRequestSchema.safeParse(body);
    if (!parsed.success) return jsonResponse({ ok: false, error: "invalid_payload", issues: parsed.error.issues }, 400);
    const result = await this.performWorkerKeep(parsed.data);
    return jsonResponse({ ok: true, ...result }, 200);
  }

  private async handleCorrection(body: unknown): Promise<Response> {
    const parsed = CorrectionRequestSchema.safeParse(body);
    if (!parsed.success) return jsonResponse({ ok: false, error: "invalid_payload", issues: parsed.error.issues }, 400);
    const correction = await this.performCorrection(parsed.data);
    return jsonResponse({ ok: true, correction }, 201);
  }

  private async handleProposalAction(body: unknown): Promise<Response> {
    const parsed = ProposalActionRequestSchema.safeParse(body);
    if (!parsed.success) return jsonResponse({ ok: false, error: "invalid_payload", issues: parsed.error.issues }, 400);
    const result = await this.performProposalAction(parsed.data);
    return jsonResponse({ ok: true, result }, 200);
  }

  private handleOrcaItemAction(body: unknown): Response {
    const parsed = OrcaItemActionSchema.safeParse(body);
    if (!parsed.success) return jsonResponse({ ok: false, error: "invalid_payload", issues: parsed.error.issues }, 400);
    const out = performOrcaItemAction(
      {
        db: this.db, store: this.store, localAdapter: this.localAdapter,
        botDir: this.botDir, memoryDir: this.memoryDir, secrets: this.secrets,
      },
      parsed.data,
    );
    if (this.threads && out.notification) {
      const { chatId, message } = out.notification;
      void this.threads.notify(chatId, message).catch(() => undefined);
    }
    return jsonResponse(out.body, out.statusCode);
  }

  selectModel(selection: ModelSelectionPatchInput, sourceChatId?: string, explicitBotId?: BotId): ModelSelection {
    return selectModelForServer(this.modelRoutes, selection, sourceChatId, explicitBotId).active;
  }

  private async handleThreadMutation(
    operation: (threads: NonNullable<ChatServerOptions["threads"]>) => Response | Promise<Response>,
  ): Promise<Response> {
    if (!this.threads) return jsonResponse({ ok: false, error: "threads_unavailable" }, 503);
    try {
      return await operation(this.threads);
    } catch (error) {
      if (error instanceof z.ZodError) return jsonResponse({ ok: false, error: "invalid_payload", issues: error.issues }, 400);
      if (error instanceof CannotArchiveHomeChatError) return jsonResponse({ ok: false, error: "cannot_archive_home_chat", message: error.message }, 400);
      if (error instanceof ThreadBotMismatchError) return jsonResponse({ ok: false, error: "bot_mismatch", message: error.message }, 409);
      return jsonResponse({ ok: false, error: "thread_operation_failed", message: error instanceof Error ? error.message : String(error) }, 500);
    }
  }

  private performWorkerKeep(input: WorkerKeepRequest) {
    return this.workerActions ? this.workerActions.markHumanKept(input) : this.store.markWorkerHumanKept(input.terminal_id, input.work_id);
  }

  private performCorrection(input: CorrectionRequest) {
    return this.workerActions?.recordCorrection ? this.workerActions.recordCorrection(input) : this.store.saveCorrection(input);
  }

  private async performProposalAction(input: ProposalActionRequest) {
    if (this.workerActions?.handleProposalAction) return this.workerActions.handleProposalAction(input);
    if (this.db && this.memoryDir) {
      const item = this.db.query<{ payload_json: string }>("SELECT payload_json FROM bot_items WHERE item_id = ? AND kind = 'skill_proposal'").get(input.proposal_id);
      if (item) {
        const parsed = z.object({ skill_slug: z.string().min(1), version: z.number().int().positive(), repo_scope: z.string().min(1).default("*") })
          .safeParse(JSON.parse(item.payload_json));
        if (input.action === "adopt" && parsed.success) {
          adoptCandidate(
            { db: this.db, memoryDir: this.memoryDir, secrets: this.secrets },
            { skillSlug: parsed.data.skill_slug, version: parsed.data.version, repoScope: parsed.data.repo_scope },
          );
          this.db.run("UPDATE bot_items SET status = 'done', updated_at = ? WHERE item_id = ?", Date.now(), input.proposal_id);
          return { proposal_id: input.proposal_id, action: input.action, accepted: true };
        }
        const nextStatus = input.action === "ignore" ? "canceled" : "waiting";
        this.db.run("UPDATE bot_items SET status = ?, updated_at = ? WHERE item_id = ?", nextStatus, Date.now(), input.proposal_id);
      }
    }
    return { proposal_id: input.proposal_id, action: input.action, accepted: input.action !== "ignore" };
  }

  private handleWsOpen(ws: Bun.ServerWebSocket<WsConnData>): void {
    this.wsClients.add(ws);
    ws.data.authTimer = setTimeout(() => {
      if (!ws.data.authenticated) this.rejectUnauthorizedWs(ws, "auth_timeout");
    }, this.authTimeoutMs);
  }

  private handleWsClose(ws: Bun.ServerWebSocket<WsConnData>): void {
    if (ws.data.authTimer) clearTimeout(ws.data.authTimer);
    ws.data.authTimer = null;
    this.wsClients.delete(ws);
  }

  private rejectUnauthorizedWs(ws: Bun.ServerWebSocket<WsConnData>, reason: string): void {
    if (ws.data.authTimer) clearTimeout(ws.data.authTimer);
    ws.data.authTimer = null;
    try {
      ws.send(JSON.stringify({ type: "error", code: "unauthorized", reason }));
    } catch {
      // Ignore send failure on closing socket.
    }
    this.wsClients.delete(ws);
    ws.close(4001, "unauthorized");
  }

  private sendEventToClient(ws: Bun.ServerWebSocket<WsConnData>, ev: ChatEventRecord): void {
    if (!ws.data.authenticated) return;
    if (ws.data.chatId !== undefined && ws.data.chatId !== ev.chat_id) return;
    if (ev.seq <= ws.data.lastSentSeq) return;
    ws.data.lastSentSeq = ev.seq;
    ws.send(JSON.stringify({
      type: "event", seq: ev.seq, chat_id: ev.chat_id, turn_id: ev.turn_id,
      kind: ev.kind, payload: ev.payload, created_at: ev.created_at,
    }));
  }

  private broadcastEvent(ev: ChatEventRecord): void {
    for (const ws of this.wsClients) this.sendEventToClient(ws, ev);
  }

  private subscribeWs(ws: Bun.ServerWebSocket<WsConnData>, type: "auth_ok" | "subscribed", chatId: string | undefined, afterSeq: number): void {
    ws.data.chatId = chatId;
    ws.data.lastSentSeq = afterSeq;
    let activeModel: ModelSelection;
    try {
      activeModel = this.providersForChat(chatId).catalog().active;
    } catch {
      activeModel = this.providersForChat(undefined).catalog().active;
    }
    ws.send(JSON.stringify({ type, chat_id: chatId ?? null, after_seq: afterSeq, active_model: activeModel }));
    const batchSize = 500;
    let cursor = afterSeq;
    for (;;) {
      const batch = this.store.listEventsAfter(chatId, cursor, batchSize);
      for (const event of batch) {
        this.sendEventToClient(ws, event);
        cursor = event.seq;
      }
      if (batch.length < batchSize) return;
    }
  }

  private async handleWsMessage(ws: Bun.ServerWebSocket<WsConnData>, rawMessage: string | Buffer): Promise<void> {
    const rawText = typeof rawMessage === "string" ? rawMessage : rawMessage.toString("utf8");
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      if (!ws.data.authenticated) this.rejectUnauthorizedWs(ws, "invalid_json");
      else ws.send(JSON.stringify({ type: "error", code: "invalid_json" }));
      return;
    }

    if (!ws.data.authenticated) {
      const auth = WsAuthFrameSchema.safeParse(parsedJson);
      if (!auth.success || !constantTimeTokenMatch(this.token, auth.data.token)) {
        this.rejectUnauthorizedWs(ws, "invalid_auth_frame");
        return;
      }
      if (ws.data.authTimer) clearTimeout(ws.data.authTimer);
      ws.data.authTimer = null;
      ws.data.authenticated = true;
      this.subscribeWs(ws, "auth_ok", auth.data.chat_id, auth.data.after_seq);
      return;
    }

    const msg = WsClientMessageSchema.safeParse(parsedJson);
    if (!msg.success) {
      ws.send(JSON.stringify({ type: "error", code: "invalid_frame", issues: msg.error.issues }));
      return;
    }

    switch (msg.data.type) {
      case "ping":
        ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        break;
      case "subscribe":
        this.subscribeWs(ws, "subscribed", msg.data.chat_id, msg.data.after_seq);
        break;
      case "chat_cancel": {
        const chatId = msg.data.chat_id
          ?? (msg.data.turn_id ? this.store.getTurn(msg.data.turn_id)?.chat_id : undefined)
          ?? ws.data.chatId ?? "default";
        const turnId = this.runtimes
          ? this.runtimes.cancelTurn(chatId, msg.data.turn_id)
          : this.brain!.cancelTurn(chatId, msg.data.turn_id);
        ws.send(JSON.stringify({ type: "chat_cancel_ok", chat_id: chatId, turn_id: turnId, cancelled: turnId !== null }));
        break;
      }
      case "chat_send": {
        const { type: _type, ...input } = msg.data;
        const chatId = input.chat_id ?? ws.data.chatId ?? "default";
        if (this.threads?.isStopping?.(chatId)) {
          ws.send(JSON.stringify({ type: "error", code: "thread_stopping" }));
          break;
        }
        try {
          const enqueued = this.brainForChat(chatId).enqueueTurn({
            ...input,
            chat_id: chatId,
            channel: this.localAdapter.id,
          });
          ws.send(JSON.stringify({
            type: "ack", client_msg_id: msg.data.client_msg_id, turn_id: enqueued.turn.turn_id, duplicate: enqueued.duplicate,
          }));
          if (ws.data.chatId !== undefined && ws.data.chatId !== chatId) {
            this.subscribeWs(ws, "subscribed", chatId, 0);
          }
        } catch (err) {
          ws.send(JSON.stringify({
            type: "error",
            code: err instanceof IdempotencyConflictError ? "idempotency_conflict"
              : err instanceof UnknownBotError ? "bot_not_found" : "send_failed",
            message: err instanceof Error ? err.message : String(err),
          }));
        }
        break;
      }
      case "worker_keep": {
        const strict = this.strictRunStore();
        if (strict) {
          const outcome = strict.keepWorker({ terminalId: msg.data.terminal_id, workId: msg.data.work_id });
          if (!outcome.ok) {
            ws.send(JSON.stringify({ type: "error", code: "keep_failed", reason: outcome.detail }));
            break;
          }
          ws.send(JSON.stringify({
            type: "worker_keep_ok",
            terminal_id: outcome.terminalId,
            work_id: outcome.workId,
            human_kept: outcome.humanKept,
            updated: 1,
            dispatch_status: outcome.dispatch?.status ?? null,
          }));
          break;
        }
        const result = await this.performWorkerKeep(msg.data);
        ws.send(JSON.stringify({ type: "worker_keep_ok", ...result }));
        break;
      }
      case "proposal_action": {
        const result = await this.performProposalAction(msg.data);
        ws.send(JSON.stringify({ type: "proposal_action_ok", ...result }));
        break;
      }
      case "correction": {
        const record = await this.performCorrection({
          ...msg.data,
          chat_id: msg.data.chat_id ?? ws.data.chatId ?? "default",
        });
        ws.send(JSON.stringify({ type: "correction_ok", correction: record }));
        break;
      }
    }
  }
}
