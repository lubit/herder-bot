import { z } from "zod";
import { BotIdSchema } from "../../core/bot-registry.ts";
import { WorkerKeepRequestSchema } from "../contracts.ts";
import type { ChatServer, HttpRouteContext } from "../server.ts";
import { RunAnswerRequestSchema, RunStatusSchema } from "../../worker/run-contracts.ts";
import type { SqliteRunStore } from "../../worker/run-store.ts";

export interface OrcaRunRoutesDeps {
  readonly store: SqliteRunStore;
  readonly deliverPendingAnswers?: () => Promise<number>;
  readonly stopWorker?: (workId: string) => Promise<unknown>;
}

const idSchema = z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/u);

const CancelRunOrDispatchSchema = z.union([
  z.object({ run_id: idSchema }).strict(),
  z.object({ dispatch_id: idSchema }).strict(),
]);

const ListRunsQuerySchema = z.object({
  run_id: idSchema.optional(),
  bot_id: BotIdSchema.optional(),
  status: z.union([RunStatusSchema, z.literal("open")]).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function normalizeAnswerPayload(body: unknown): unknown {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return body;
  const obj = body as Record<string, unknown>;
  if ("expected_version" in obj && !("version" in obj)) {
    const { expected_version, ...rest } = obj;
    return { ...rest, version: expected_version };
  }
  return body;
}

export function handleStrictWorkerKeep(store: SqliteRunStore, body: unknown): Response {
  const parsed = WorkerKeepRequestSchema.safeParse(body);
  if (!parsed.success) {
    return jsonResponse({ ok: false, error: "invalid_payload", issues: parsed.error.issues }, 400);
  }
  const outcome = store.keepWorker({
    terminalId: parsed.data.terminal_id,
    workId: parsed.data.work_id,
  });
  if (!outcome.ok) {
    const status = outcome.reason === "not_found" ? 404 : 409;
    return jsonResponse({
      ok: false,
      error: "keep_failed",
      reason: outcome.detail,
      terminal_id: parsed.data.terminal_id,
      work_id: parsed.data.work_id ?? null,
      updated: 0,
    }, status);
  }
  return jsonResponse({
    ok: true,
    terminal_id: outcome.terminalId,
    work_id: outcome.workId,
    human_kept: outcome.humanKept,
    updated: 1,
    dispatch_status: outcome.dispatch?.status ?? null,
  }, 200);
}

async function handleGetRuns(deps: OrcaRunRoutesDeps, ctx: HttpRouteContext): Promise<Response> {
  const parsed = ListRunsQuerySchema.safeParse({
    run_id: ctx.url.searchParams.get("run_id") ?? undefined,
    bot_id: ctx.url.searchParams.get("bot_id") ?? undefined,
    status: ctx.url.searchParams.get("status") ?? undefined,
    limit: ctx.url.searchParams.get("limit") ?? 20,
  });
  if (!parsed.success) {
    return jsonResponse({ ok: false, error: "invalid_query", issues: parsed.error.issues }, 400);
  }
  const scopedBotId = ctx.principal.kind === "bot" ? ctx.principal.botId : parsed.data.bot_id;
  if (parsed.data.run_id) {
    const view = deps.store.getRunView(parsed.data.run_id);
    if (!view || (scopedBotId && view.run.initiator_bot_id !== scopedBotId)) {
      return jsonResponse({ ok: false, error: "run_not_found", run_id: parsed.data.run_id }, 404);
    }
    return jsonResponse({ ok: true, run: view }, 200);
  }
  const openOnly = parsed.data.status === "open";
  const status = parsed.data.status && parsed.data.status !== "open" ? parsed.data.status : undefined;
  const runs = deps.store.readRunSnapshots({
    botId: scopedBotId,
    status,
    openOnly,
    limit: parsed.data.limit,
  });
  return jsonResponse({ ok: true, runs }, 200);
}

async function handleAnswerRunQuestion(deps: OrcaRunRoutesDeps, ctx: HttpRouteContext): Promise<Response> {
  const parsed = RunAnswerRequestSchema.safeParse(normalizeAnswerPayload(ctx.body));
  if (!parsed.success) {
    return jsonResponse({ ok: false, error: "invalid_payload", issues: parsed.error.issues }, 400);
  }
  const answeredBy = ctx.principal.kind === "human" ? "human" : `bot:${ctx.principal.botId}`;
  const result = deps.store.answerQuestion(parsed.data, answeredBy);
  if (!result.ok) {
    if (result.reason === "not_found") {
      return jsonResponse({ ok: false, error: "question_not_found", question_id: parsed.data.question_id }, 404);
    }
    if (result.reason === "invalid_answer") {
      return jsonResponse({
        ok: false,
        error: "invalid_answer",
        message: "Answer does not match allowed choices or text policy",
      }, 422);
    }
    const current = deps.store.getQuestion(parsed.data.question_id);
    return jsonResponse({
      ok: false,
      error: "version_conflict",
      current: current ? { status: current.status, version: current.version } : null,
    }, 409);
  }

  let delivery: "written" | "pending" = "pending";
  if (deps.deliverPendingAnswers) {
    await deps.deliverPendingAnswers().catch(() => undefined);
    const refreshed = deps.store.getQuestion(result.value.question_id);
    if (refreshed?.delivered_at !== null && refreshed?.delivered_at !== undefined) {
      delivery = "written";
    }
  }
  const latest = deps.store.getQuestion(result.value.question_id) ?? result.value;
  return jsonResponse({ ok: true, question: latest, delivery }, 200);
}

async function handleCancelRunOrDispatch(deps: OrcaRunRoutesDeps, ctx: HttpRouteContext): Promise<Response> {
  const parsed = CancelRunOrDispatchSchema.safeParse(ctx.body);
  if (!parsed.success) {
    return jsonResponse({ ok: false, error: "invalid_payload", issues: parsed.error.issues }, 400);
  }

  if ("dispatch_id" in parsed.data) {
    const result = deps.store.cancelDispatch(parsed.data.dispatch_id);
    if (!result.ok) {
      return jsonResponse(
        { ok: false, error: result.reason === "not_found" ? "dispatch_not_found" : "already_settled" },
        result.reason === "not_found" ? 404 : 409,
      );
    }
    if (result.value.status === "taken_over") {
      return jsonResponse({ ok: true, status: "taken_over", kept: true, dispatch: result.value }, 200);
    }
    if (result.value.work_id && deps.stopWorker) {
      await deps.stopWorker(result.value.work_id).catch(() => undefined);
    }
    return jsonResponse({ ok: true, status: result.value.status, kept: false, dispatch: result.value }, 200);
  }

  const result = deps.store.cancelRun({ run_id: parsed.data.run_id });
  if (!result.ok) {
    return jsonResponse(
      { ok: false, error: result.reason === "not_found" ? "run_not_found" : "already_settled" },
      result.reason === "not_found" ? 404 : 409,
    );
  }
  const snapshot = deps.store.getRun(parsed.data.run_id);
  const takenOver: string[] = [];
  for (const dispatch of snapshot?.dispatches ?? []) {
    if (dispatch.status === "taken_over") {
      takenOver.push(dispatch.dispatch_id);
    } else if (dispatch.status === "canceled" && dispatch.work_id && deps.stopWorker) {
      await deps.stopWorker(dispatch.work_id).catch(() => undefined);
    }
  }
  return jsonResponse({
    ok: true,
    status: takenOver.length > 0 ? "taken_over" : "canceled",
    run: result.value,
    taken_over_dispatches: takenOver,
  }, 200);
}

export function registerOrcaRunRoutes(
  server: Pick<ChatServer, "registerRoute">,
  deps: OrcaRunRoutesDeps,
): void {
  server.registerRoute({
    method: "GET",
    path: "/v1/orca/runs",
    auth: "any",
    handler: (ctx) => handleGetRuns(deps, ctx),
  });
  server.registerRoute({
    method: "POST",
    path: "/v1/orca/runs/answer",
    auth: "human",
    handler: (ctx) => handleAnswerRunQuestion(deps, ctx),
  });
  server.registerRoute({
    method: "POST",
    path: "/v1/orca/runs/cancel",
    auth: "human",
    handler: (ctx) => handleCancelRunOrDispatch(deps, ctx),
  });
}
