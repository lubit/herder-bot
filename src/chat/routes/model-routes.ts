import { randomUUID } from "node:crypto";
import { closeSync, fchmodSync, lstatSync, openSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { BotIdSchema, findBotDirectory, type BotId } from "../../core/bot-registry.ts";
import {
  ModelSelectionPatchSchema, readBotFile, writeModelSelection,
  type ModelSelection, type ModelSelectionPatch, type ModelSelectionPatchInput,
} from "../../core/config.ts";
import { UnknownBotError } from "../../daemon/bot-runtime-manager.ts";
import { ThreadStopSchema } from "../../worker/thread-manager.ts";
import type { ProviderRegistry } from "../model-providers.ts";
import type { ChatServer, ChatServerOptions, HttpRouteContext } from "../server.ts";

export interface ModelRoutesDeps extends Pick<ChatServerOptions, "db" | "store" | "localAdapter" | "runtimes" | "brain" | "botDir" | "configDir"> {
  readonly subscribedChatIds: () => Iterable<string>;
}

const scopeSchema = z.object({
  bot_id: BotIdSchema.optional(),
  source_chat_id: ThreadStopSchema.shape.chat_id.optional(),
});
const scopedPatchSchema = scopeSchema.passthrough().transform(({ source_chat_id, bot_id, ...input }, ctx) => {
  const parsed = ModelSelectionPatchSchema.safeParse(input);
  if (parsed.success) return { source_chat_id, bot_id, patch: parsed.data };
  for (const issue of parsed.error.issues) ctx.addIssue(issue);
  return z.NEVER;
});

class ModelScopeError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

class ModelConfigWriteError extends Error {}

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function resolveModelScope(store: ModelRoutesDeps["store"], sourceChatId?: string, explicitBotId?: BotId): BotId {
  const owner = sourceChatId === undefined ? undefined : store.getChat(sourceChatId)?.bot_id;
  if (explicitBotId !== undefined && owner !== undefined && explicitBotId !== owner) {
    throw new ModelScopeError("bot_mismatch", 409);
  }
  const target = BotIdSchema.safeParse(explicitBotId ?? owner ?? "main");
  if (!target.success) throw new ModelScopeError("bot_not_found", 404);
  return target.data;
}

function resolveModelTarget({ runtimes, brain, botDir, configDir }: ModelRoutesDeps, botId: BotId) {
  if (runtimes) {
    try {
      const runtime = runtimes.get(botId);
      return { botDir: runtime.config.botDir, providers: runtime.providers };
    } catch (error) {
      if (error instanceof UnknownBotError) throw new ModelScopeError("bot_not_found", 404);
      throw error;
    }
  }
  if (!brain || botId !== "main") throw new ModelScopeError("bot_not_found", 404);
  const directory = botDir ?? (configDir ? findBotDirectory(configDir, botId) : undefined);
  if (directory === null) throw new ModelScopeError("bot_not_found", 404);
  return { botDir: directory, providers: brain.providers };
}

function restoreModelConfig(path: string, source: string | undefined, mode: number): void {
  if (source === undefined) { unlinkSync(path); return; }
  const temporary = path + ".tmp." + randomUUID();
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try { writeFileSync(fd, source); fchmodSync(fd, mode); }
    finally { closeSync(fd); }
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

function persistModelPatch(botDir: string, current: ModelSelection, patch: ModelSelectionPatch) {
  const path = join(botDir, "bot.toml");
  try {
    const previous = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    const source = readBotFile(path);
    const provider = patch.provider ?? current.provider;
    const next = writeModelSelection(botDir, {
      provider,
      model: patch.model ?? (provider === current.provider ? current.model : undefined),
      effort: patch.effort ?? current.effort,
    });
    const written = lstatSync(path, { bigint: true });
    const rollback = () => {
      if (previous?.ino === written.ino && previous.dev === written.dev) return;
      const latest = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (latest?.ino !== written.ino || latest.dev !== written.dev || latest.ctimeNs !== written.ctimeNs) return;
      restoreModelConfig(path, source, Number(previous?.mode ?? 0o600n) & 0o777);
    };
    return { next, rollback };
  } catch (cause) { throw new ModelConfigWriteError("model_config_write_failed", { cause }); }
}

export function applyModelSelection<T>(
  db: ModelRoutesDeps["db"], botDir: string | undefined, providers: Pick<ProviderRegistry, "catalog" | "select">,
  input: ModelSelectionPatchInput, sync: (active: ModelSelection) => T,
) {
  const patch = ModelSelectionPatchSchema.parse(input);
  let rollback: (() => void) | undefined;
  const restore = (cause: unknown): never => {
    const undo = rollback;
    rollback = undefined;
    try { undo?.(); }
    catch (error) { throw new AggregateError([cause, error], "Could not restore the previous model configuration"); }
    throw cause;
  };
  const update = () => {
    if (botDir === undefined) {
      const next = providers.select(patch);
      return { next, result: sync(next) };
    }
    const saved = persistModelPatch(botDir, providers.catalog().active, patch);
    rollback = saved.rollback;
    try { return { next: saved.next, result: sync(saved.next) }; }
    catch (cause) { return restore(cause); }
  };
  const { next, result } = (() => {
    try { return db ? db.transaction(update).immediate() : update(); }
    catch (cause) { return restore(cause); }
  })();
  // Commit before updating the registry's active selection and remembered models.
  const active = botDir === undefined ? next : providers.select(patch.provider === undefined
    ? { model: next.model, effort: next.effort } : next);
  return { active, result };
}

export function selectModelForServer(
  deps: ModelRoutesDeps, patch: ModelSelectionPatchInput, sourceChatId?: string, explicitBotId?: BotId,
) {
  const { db, store, localAdapter } = deps;
  const botId = resolveModelScope(store, sourceChatId, explicitBotId);
  const { botDir, providers } = resolveModelTarget(deps, botId);
  const { active, result: events } = applyModelSelection(db, botDir, providers, patch, (active) => {
    const { provider, model, effort } = active;
    const chatIds = new Set([...deps.subscribedChatIds()].filter((id) => (store.getChat(id)?.bot_id ?? "main") === botId));
    if (db) {
      if (provider !== "deterministic") {
        db.run("UPDATE bot_thread_sessions SET provider = ?, model = ?, effort = ?, updated_at = ? WHERE bot_id = ?",
          provider, model, effort, Date.now(), botId);
      }
      for (const { chat_id } of db.query<{ chat_id: string }>(
        "SELECT s.chat_id FROM bot_thread_sessions s JOIN chats c USING (chat_id)"
        + " WHERE s.status = 'running' AND s.bot_id = ? AND s.bot_id = c.bot_id",
      ).all(botId)) chatIds.add(chat_id);
    }
    if (sourceChatId !== undefined) chatIds.delete(sourceChatId);
    const payload = {
      text: "已切换引擎为 " + [provider, model, effort].filter(Boolean).join(" · "),
      ...active,
      ...(deps.runtimes || explicitBotId !== undefined ? { bot_id: botId } : {}),
    };
    return [...chatIds].map((chat_id) => store.appendEvent({ chat_id, kind: "system_notice", payload }));
  });
  for (const event of events) {
    void localAdapter.deliver({ channel: localAdapter.id, chat_id: event.chat_id, event }).catch(() => undefined);
  }
  return { bot_id: botId, active, effective_effort: providers.catalog().effective_effort };
}

function handleGetModels(deps: ModelRoutesDeps, { url }: HttpRouteContext): Response {
  const parsed = scopeSchema.safeParse({
    bot_id: url.searchParams.get("bot_id") || undefined,
    source_chat_id: url.searchParams.get("source_chat_id") ?? undefined,
  });
  if (!parsed.success) return jsonResponse({ ok: false, error: "invalid_query", issues: parsed.error.issues }, 400);
  const { bot_id, source_chat_id } = parsed.data;
  try {
    const target = resolveModelScope(deps.store, source_chat_id, bot_id);
    const catalog = resolveModelTarget(deps, target).providers.catalog();
    return jsonResponse(deps.runtimes || bot_id !== undefined || source_chat_id !== undefined
      ? { ok: true, bot_id: target, ...catalog } : { ok: true, ...catalog });
  } catch (error) {
    if (error instanceof ModelScopeError) return jsonResponse({ ok: false, error: error.message, bot_id }, error.status);
    throw error;
  }
}

function handleSelectModel(deps: ModelRoutesDeps, { body }: HttpRouteContext): Response {
  const parsed = scopedPatchSchema.safeParse(body);
  if (!parsed.success) return jsonResponse({ ok: false, error: "invalid_payload", issues: parsed.error.issues }, 400);
  const { patch, source_chat_id, bot_id } = parsed.data;
  try {
    return jsonResponse({ ok: true, ...selectModelForServer(deps, patch, source_chat_id, bot_id) });
  } catch (error) {
    if (error instanceof ModelScopeError) return jsonResponse({ ok: false, error: error.message }, error.status);
    return jsonResponse({ ok: false, error: error instanceof ModelConfigWriteError ? error.message : "model_sync_failed" }, 500);
  }
}

export function registerModelRoutes(server: Pick<ChatServer, "registerRoute">, deps: ModelRoutesDeps): void {
  server.registerRoute({ method: "GET", path: "/v1/models", auth: "human", handler: (ctx) => handleGetModels(deps, ctx) });
  server.registerRoute({ method: "POST", path: "/v1/models/select", auth: "human", handler: (ctx) => handleSelectModel(deps, ctx) });
}
