import { z } from "zod";
import { BotIdSchema, findBotDirectory } from "../../core/bot-registry.ts";
import { PermissionModeSchema, type PermissionSettings } from "../../core/config.ts";
import { UnknownBotError } from "../../daemon/bot-runtime-manager.ts";
import { ApprovalDecisionError } from "../approval-broker.ts";
import { ChatCancelRequestSchema, DecideApprovalRequestSchema } from "../contracts.ts";
import type { ChatServer, ChatServerOptions } from "../server.ts";

type PermissionRoutesDeps = Pick<ChatServerOptions, "runtimes" | "brain" | "botDir" | "configDir" | "store">;
const SetPermissionModeSchema = z.object({
  bot_id: BotIdSchema.default("main"), permission_mode: PermissionModeSchema,
}).strict();

function permissionsResponse(botId: string, settings: PermissionSettings) {
  const { permission_mode, approval_timeout_ms, extra_allowed_tools } = settings;
  return { ok: true, bot_id: botId, permission_mode, approval_timeout_ms, extra_allowed_tools,
    supported_providers: ["claude", "claude-carbon"] };
}

export function registerPermissionRoutes(server: Pick<ChatServer, "registerRoute">, deps: PermissionRoutesDeps,
  json: (body: Record<string, unknown>, status?: number) => Response): void {
  const error = (code: string, status: number) => json({ ok: false, error: code }, status);
  const { brain, botDir, configDir, runtimes, store } = deps;

  // Only the main runtime owns approvals. Look there even for a mismatched chat_id.
  const mainBrain = () => runtimes?.get("main").brain ?? brain!;
  const target = (botId: string) => {
    if (runtimes) {
      const runtime = runtimes.get(botId);
      return { brain: runtime.brain, dir: runtime.config.botDir };
    }
    if (botId !== "main" || !brain) throw new UnknownBotError(botId);
    const dir = botDir ?? (configDir ? findBotDirectory(configDir, botId) : undefined);
    if (dir === null) throw new UnknownBotError(botId);
    return { brain, dir };
  };

  server.registerRoute({ method: "GET", path: "/v1/chat/approvals", auth: "human", handler: ({ url }) => {
    const parsed = ChatCancelRequestSchema.shape.chat_id.safeParse(url.searchParams.get("chat_id"));
    if (!parsed.success) return error("invalid_query", 400);
    if (runtimes && (store.getChat(parsed.data)?.bot_id ?? "main") !== "main") {
      return json({ ok: true, chat_id: parsed.data, last_seq: store.latestEventSeq(parsed.data), approvals: [] });
    }
    return json(mainBrain().listApprovals(parsed.data));
  } });

  server.registerRoute({ method: "POST", path: "/v1/chat/approvals/decide", auth: "human", handler: ({ body }) => {
    const parsed = DecideApprovalRequestSchema.safeParse(body);
    if (!parsed.success) return error("invalid_payload", 400);
    try { return json(mainBrain().decideApproval(parsed.data)); }
    catch (cause) {
      if (cause instanceof ApprovalDecisionError) return error(cause.message, cause.status);
      throw cause;
    }
  } });

  server.registerRoute({ method: "GET", path: "/v1/permissions", auth: "human", handler: ({ url }) => {
    const parsed = BotIdSchema.safeParse(url.searchParams.get("bot_id") ?? "main");
    if (!parsed.success) return error("invalid_query", 400);
    try {
      const { brain, dir } = target(parsed.data);
      return json(permissionsResponse(parsed.data, brain.permissionSettings(dir)));
    } catch (cause) {
      if (cause instanceof UnknownBotError) return error("bot_not_found", 404);
      return error("permission_config_read_failed", 500);
    }
  } });

  server.registerRoute({ method: "POST", path: "/v1/permissions", auth: "human", handler: ({ body }) => {
    const parsed = SetPermissionModeSchema.safeParse(body);
    if (!parsed.success) return error("invalid_payload", 400);
    const { bot_id, permission_mode } = parsed.data;
    if (bot_id !== "main" && permission_mode !== "none") return error("approval_mode_requires_main", 400);
    try {
      const { brain, dir } = target(bot_id);
      if (!dir) return error("permission_config_not_available", 500);
      return json(permissionsResponse(bot_id, brain.setPermissionMode(dir, permission_mode)));
    } catch (cause) {
      if (cause instanceof UnknownBotError) return error("bot_not_found", 404);
      return error("permission_config_write_failed", 500);
    }
  } });
}
