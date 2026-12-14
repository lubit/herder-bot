import type { Database } from "bun:sqlite";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ModelSelectionSchema, writeModelSelection, type ModelSelection } from "../core/config.ts";
import { adoptCandidate } from "../evolution/autonomy.ts";
import { buildBotSummary, computeEvolutionStats } from "../evolution/stats.ts";
import { CannotArchiveHomeChatError, ProjectsSyncSchema, ThreadCloseSchema, ThreadOpenSchema, ThreadStopSchema, type ThreadManager } from "../worker/thread-manager.ts";
import { buildOrcaBoardPayload, OrcaItemActionSchema, performOrcaItemAction } from "./board-routes.ts";
import type { BrainEngine } from "./brain.ts";
import type { HerdrLocalChannelAdapter, InboundHub } from "./channel.ts";
import {
  ChatCancelRequestSchema,
  CorrectionRequestSchema,
  EndpointFileSchema,
  EventsQuerySchema,
  IdempotencyConflictError,
  ProposalActionRequestSchema,
  SendChatRequestSchema,
  WorkerKeepRequestSchema,
  WsAuthFrameSchema,
  WsClientMessageSchema,
  type ChatEventRecord,
  type ChatStore,
  type CorrectionRequest,
  type EndpointFile,
  type ProposalActionRequest,
  type WorkerActionHandler,
  type WorkerKeepRequest,
} from "./contracts.ts";

const SelectModelRequestSchema = ModelSelectionSchema.extend({ source_chat_id: ThreadStopSchema.shape.chat_id.optional() });

class ModelConfigWriteError extends Error {}

interface WsConnData {
  authenticated: boolean;
  chatId?: string;
  lastSentSeq: number;
  authTimer: ReturnType<typeof setTimeout> | null;
}

export interface ChatServerOptions {
  readonly store: ChatStore;
  readonly hub: InboundHub;
  readonly localAdapter: HerdrLocalChannelAdapter;
  readonly brain: BrainEngine;
  readonly db?: Database;
  readonly botDir?: string;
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
  private readonly brain: BrainEngine;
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

  constructor(options: ChatServerOptions) {
    this.store = options.store;
    this.hub = options.hub;
    this.localAdapter = options.localAdapter;
    this.brain = options.brain;
    this.db = options.db;
    this.botDir = options.botDir;
    this.memoryDir = options.memoryDir;
    this.secrets = options.secrets;
    this.workerActions = options.workerActions;
    this.threads = options.threads;
    this.endpointPath = options.endpointPath ?? join(homedir(), ".local", "state", "herdr-bot", "endpoint.json");
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 0;
    this.token = options.token ?? randomBytes(32).toString("hex");
    this.generation = options.generation ?? 1;
    this.authTimeoutMs = options.authTimeoutMs ?? 5_000;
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

  private isAuthorizedHttp(req: Request, bearerOnly: boolean): boolean {
    const auth = req.headers.get("authorization");
    const token = auth && auth.toLowerCase().startsWith("bearer ")
      ? auth.slice(7).trim()
      : bearerOnly ? null : req.headers.get("x-bot-token")?.trim();
    return constantTimeTokenMatch(this.token, token);
  }

  private handleHttp(req: Request, server: Bun.Server<WsConnData>): Response | Promise<Response> | undefined {
    const url = new URL(req.url);
    if (url.pathname === "/v1/ws") {
      if (server.upgrade(req, { data: { authenticated: false, lastSentSeq: 0, authTimer: null } })) {
        return undefined;
      }
      return jsonResponse({ ok: false, error: "websocket_upgrade_failed" }, 400);
    }
    return this.handleHttpRequest(req, url);
  }

  private async handleHttpRequest(req: Request, url: URL): Promise<Response> {
    const { pathname } = url;
    if (pathname === "/v1/health" && req.method === "GET") {
      return jsonResponse({ ok: true, pid: process.pid, generation: this.generation, channel: this.localAdapter.id });
    }
    const threadMutation = pathname === "/v1/threads/open" || pathname === "/v1/threads/stop"
      || pathname === "/v1/threads/close" || pathname === "/v1/projects/sync";
    const bearerOnly = threadMutation || pathname === "/v1/models" || pathname === "/v1/models/select" || pathname === "/v1/chat/cancel";
    if (!this.isAuthorizedHttp(req, bearerOnly)) {
      return jsonResponse({ ok: false, error: "unauthorized" }, 401);
    }
    if (pathname === "/v1/stats" && req.method === "GET") {
      const repoScope = url.searchParams.get("repo_scope") ?? url.searchParams.get("repo") ?? undefined;
      const stats = this.db
        ? computeEvolutionStats(this.db, { repoScope: repoScope || undefined })
        : {
            totalRuns: 0,
            independentCompletionRate: 0,
            avgHumanInterventions: 0,
            firstPassAcceptanceRate: 0,
            topBlockers: [],
            byCategory: [],
          };
      return jsonResponse({ ok: true, stats }, 200);
    }
    if (pathname === "/v1/summary" && req.method === "GET") {
      const repoScope = url.searchParams.get("repo_scope") ?? url.searchParams.get("repo") ?? undefined;
      const summary = this.db
        ? buildBotSummary(this.db, { repoScope: repoScope || undefined })
        : {
            episodes_count: 0,
            active_skills_count: 0,
            pending_items: [],
            recent_episodes: [],
            recent_chats: [],
            stats: {
              totalRuns: 0,
              independentCompletionRate: 0,
              avgHumanInterventions: 0,
              firstPassAcceptanceRate: 0,
              topBlockers: [],
              byCategory: [],
            },
          };
      return jsonResponse({ ok: true, ...summary }, 200);
    }
    if (pathname === "/v1/orca/board" && req.method === "GET") {
      const repoScope = url.searchParams.get("repo_scope") ?? url.searchParams.get("repo") ?? undefined;
      const closedRaw = Number.parseInt(url.searchParams.get("closed_limit") ?? "5", 10);
      const closedLimit = Number.isFinite(closedRaw) && closedRaw > 0 ? closedRaw : 5;
      const payload = buildOrcaBoardPayload(
        {
          db: this.db, store: this.store, localAdapter: this.localAdapter,
          botDir: this.botDir, memoryDir: this.memoryDir, secrets: this.secrets,
        },
        { repoScope: repoScope || undefined, closedLimit, modelConfig: this.brain.providers.catalog() },
      );
      return jsonResponse(payload, 200);
    }
    if (pathname === "/v1/models" && req.method === "GET") {
      return jsonResponse({ ok: true, ...this.brain.providers.catalog() });
    }
    if (pathname === "/v1/chat/events" && req.method === "GET") {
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

    const body = await req.json().catch(() => null);
    if (threadMutation && req.method === "POST") return this.handleThreadMutation(pathname, body);
    if (pathname === "/v1/models/select" && req.method === "POST") {
      const parsed = SelectModelRequestSchema.safeParse(body);
      if (!parsed.success) return jsonResponse({ ok: false, error: "invalid_payload", issues: parsed.error.issues }, 400);
      const { provider, model, source_chat_id } = parsed.data;
      try {
        return jsonResponse({ ok: true, active: this.selectModel({ provider, model }, source_chat_id) });
      } catch (error) {
        return jsonResponse({ ok: false, error: error instanceof ModelConfigWriteError ? error.message : "model_sync_failed" }, 500);
      }
    }
    if (pathname === "/v1/chat/cancel" && req.method === "POST") {
      const parsed = ChatCancelRequestSchema.safeParse(body);
      if (!parsed.success) return jsonResponse({ ok: false, error: "invalid_payload", issues: parsed.error.issues }, 400);
      const turnId = this.brain.cancelTurn(parsed.data.chat_id, parsed.data.turn_id);
      return jsonResponse({ ok: true, cancelled: turnId !== null, turn_id: turnId });
    }
    if (pathname === "/v1/chat/send" && req.method === "POST") {
      const parsed = SendChatRequestSchema.safeParse(body);
      if (!parsed.success) return jsonResponse({ ok: false, error: "invalid_payload", issues: parsed.error.issues }, 400);
      if (this.threads?.isStopping?.(parsed.data.chat_id)) return jsonResponse({ ok: false, error: "thread_stopping" }, 409);
      try {
        const enqueued = this.brain.enqueueTurn(parsed.data);
        return jsonResponse(
          { ok: true, chat_id: enqueued.turn.chat_id, turn_id: enqueued.turn.turn_id, status: enqueued.turn.status, duplicate: enqueued.duplicate },
          enqueued.duplicate ? 200 : 202,
        );
      } catch (err) {
        if (err instanceof IdempotencyConflictError) {
          return jsonResponse({ ok: false, error: "idempotency_conflict", message: err.message }, 409);
        }
        return jsonResponse({ ok: false, error: "internal_error", message: err instanceof Error ? err.message : String(err) }, 500);
      }
    }
    if (pathname === "/v1/worker/keep" && req.method === "POST") {
      const parsed = WorkerKeepRequestSchema.safeParse(body);
      if (!parsed.success) return jsonResponse({ ok: false, error: "invalid_payload", issues: parsed.error.issues }, 400);
      const result = await this.performWorkerKeep(parsed.data);
      return jsonResponse({ ok: true, ...result }, 200);
    }
    if (pathname === "/v1/corrections" && req.method === "POST") {
      const parsed = CorrectionRequestSchema.safeParse(body);
      if (!parsed.success) return jsonResponse({ ok: false, error: "invalid_payload", issues: parsed.error.issues }, 400);
      const correction = await this.performCorrection(parsed.data);
      return jsonResponse({ ok: true, correction }, 201);
    }
    if (pathname === "/v1/proposals/action" && req.method === "POST") {
      const parsed = ProposalActionRequestSchema.safeParse(body);
      if (!parsed.success) return jsonResponse({ ok: false, error: "invalid_payload", issues: parsed.error.issues }, 400);
      const result = await this.performProposalAction(parsed.data);
      return jsonResponse({ ok: true, result }, 200);
    }
    if (pathname === "/v1/orca/items/action" && req.method === "POST") {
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
    return jsonResponse({ ok: false, error: "not_found" }, 404);
  }

  selectModel(selection: ModelSelection, sourceChatId?: string): ModelSelection {
    try {
      if (this.botDir) writeModelSelection(this.botDir, selection);
    } catch (error) {
      throw new ModelConfigWriteError("model_config_write_failed", { cause: error });
    }
    const active = this.brain.providers.select(selection);
    const { provider, model } = active;
    const chatIds = new Set<string>();
    for (const { data } of this.wsClients) {
      if (data.authenticated && data.chatId !== undefined) chatIds.add(data.chatId);
    }
    const label = model ? provider + " · " + model : provider;
    const payload = { text: "已切换引擎为 " + label, provider, model };
    const appendNotices = () => {
      if (this.db) {
        if (provider !== "deterministic") {
          this.db.run("UPDATE bot_thread_sessions SET provider = ?, model = ?, updated_at = ?", provider, model, Date.now());
        }
        for (const { chat_id } of this.db.query<{ chat_id: string }>(
          "SELECT chat_id FROM bot_thread_sessions WHERE status = 'running'",
        ).all()) chatIds.add(chat_id);
      }
      if (sourceChatId !== undefined) chatIds.delete(sourceChatId);
      return [...chatIds].map((chat_id) => this.store.appendEvent({ chat_id, kind: "system_notice", payload }));
    };
    const events = this.db ? this.db.transaction(appendNotices).immediate() : appendNotices();
    for (const event of events) {
      void this.localAdapter.deliver({ channel: this.localAdapter.id, chat_id: event.chat_id, event }).catch(() => undefined);
    }
    return active;
  }

  private async handleThreadMutation(pathname: string, body: unknown): Promise<Response> {
    if (!this.threads) return jsonResponse({ ok: false, error: "threads_unavailable" }, 503);
    try {
      if (pathname === "/v1/threads/open") return jsonResponse(await this.threads.openThread(ThreadOpenSchema.parse(body)));
      if (pathname === "/v1/threads/stop") return jsonResponse(await this.threads.stopThread(ThreadStopSchema.parse(body)));
      if (pathname === "/v1/threads/close") {
        if (!this.threads.closeThread) return jsonResponse({ ok: false, error: "threads_unavailable" }, 503);
        return jsonResponse(await this.threads.closeThread(ThreadCloseSchema.parse(body)));
      }
      return jsonResponse(this.threads.syncProjects(ProjectsSyncSchema.parse(body)));
    } catch (error) {
      if (error instanceof z.ZodError) return jsonResponse({ ok: false, error: "invalid_payload", issues: error.issues }, 400);
      if (error instanceof CannotArchiveHomeChatError) return jsonResponse({ ok: false, error: "cannot_archive_home_chat", message: error.message }, 400);
      const message = error instanceof Error ? error.message : String(error);
      return jsonResponse({ ok: false, error: "thread_operation_failed", message }, 500);
    }
  }

  private async performWorkerKeep(input: WorkerKeepRequest) {
    return this.workerActions
      ? this.workerActions.markHumanKept(input)
      : this.store.markWorkerHumanKept(input.terminal_id, input.work_id);
  }

  private async performCorrection(input: CorrectionRequest) {
    return this.workerActions?.recordCorrection
      ? this.workerActions.recordCorrection(input)
      : this.store.saveCorrection(input);
  }

  private async performProposalAction(input: ProposalActionRequest) {
    if (this.workerActions?.handleProposalAction) {
      return this.workerActions.handleProposalAction(input);
    }
    if (this.db && this.memoryDir) {
      const item = this.db
        .query<{ payload_json: string }>("SELECT payload_json FROM bot_items WHERE item_id = ? AND kind = 'skill_proposal'")
        .get(input.proposal_id);
      if (item) {
        const parsed = z.object({
          skill_slug: z.string().min(1),
          version: z.number().int().positive(),
          repo_scope: z.string().min(1).default("*"),
        }).safeParse(JSON.parse(item.payload_json));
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
    ws.send(JSON.stringify({ type, chat_id: chatId ?? null, after_seq: afterSeq, active_model: this.brain.providers.catalog().active }));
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
        const turnId = this.brain.cancelTurn(chatId, msg.data.turn_id);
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
          const enqueued = this.brain.enqueueTurn({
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
            code: err instanceof IdempotencyConflictError ? "idempotency_conflict" : "send_failed",
            message: err instanceof Error ? err.message : String(err),
          }));
        }
        break;
      }
      case "worker_keep": {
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
