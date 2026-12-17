import type { Database } from "bun:sqlite";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { z } from "zod";
import { BotIdSchema, type BotDescriptor } from "./bot-registry.ts";

export const TurnKindSchema = z.enum(["user", "run_summary", "bot_delegate"]);
export type TurnKind = z.infer<typeof TurnKindSchema>;

export interface BotContext {
  readonly botId: string;
  readonly chatId: string;
  readonly turnId?: string;
  readonly turnKind: TurnKind;
  readonly principal: "human" | "bot";
}

export type EndpointPrincipal =
  | { readonly kind: "human" }
  | ({ readonly kind: "bot" } & Omit<BotContext, "principal">);

export type EndpointAuthorization = EndpointPrincipal["kind"] | "any";

export const EndpointAuthorizationMatrix = Object.freeze({
  human: Object.freeze({ human: true, bot: false }),
  bot: Object.freeze({ human: false, bot: true }),
  any: Object.freeze({ human: true, bot: true }),
} satisfies Record<EndpointAuthorization, Record<EndpointPrincipal["kind"], boolean>>);

export interface ToolAuthorizer {
  authorize(context: BotContext, tool: string, args: Readonly<Record<string, unknown>>): boolean;
}

const dispatchTools = new Set(["run_dispatch", "worker_dispatch", "bot_delegate"]);
type ToolArgs = Readonly<Record<string, unknown>>;
type ToolScope = Pick<BotDescriptor, "botId" | "allowedTools" | "allowedRepos" | "canDelegateTo">;

export const defaultToolAuthorizer: ToolAuthorizer = Object.freeze({
  authorize: (context: BotContext, tool: string) => context.principal === "human"
    && !(context.turnKind === "run_summary" && dispatchTools.has(tool)),
});

export function bindToolContext(args: ToolArgs, context: BotContext): ToolArgs {
  return { ...args, chat_id: context.chatId, bot_id: context.botId, turn_id: context.turnId };
}

export function realPathWithin(path: string, roots: readonly string[]): string | null {
  try {
    const target = realpathSync(path);
    return roots.some((root) => {
      try {
        const parent = realpathSync(root);
        if (!statSync(parent).isDirectory()) return false;
        const entry = relative(parent, target);
        return !isAbsolute(entry) && entry !== ".." && !entry.startsWith(".." + sep);
      } catch { return false; }
    }) ? target : null;
  } catch { return null; }
}

export function readBotContext(db: Database, botId: string, chatId: string, turnId?: string): BotContext | null {
  const chat = db.query<{ bot_id: string }>("SELECT bot_id FROM chats WHERE chat_id = ?").get(chatId);
  if (chat?.bot_id !== botId) return null;
  type TurnScope = { turn_id: string; turn_kind: TurnKind };
  const turn = turnId === undefined
    ? db.query<TurnScope>("SELECT turn_id, turn_kind FROM chat_turns WHERE chat_id = ? AND status = 'running' "
      + "ORDER BY (turn_kind = 'run_summary') DESC, rowid DESC LIMIT 1").get(chatId)
    : db.query<TurnScope>("SELECT turn_id, turn_kind FROM chat_turns WHERE chat_id = ? AND turn_id = ?").get(chatId, turnId);
  if (turnId !== undefined && !turn) return null;
  return { botId, chatId, turnId: turn?.turn_id, turnKind: turn?.turn_kind ?? "user", principal: "bot" };
}

function allowedRepo(path: unknown, roots: readonly string[] | undefined): boolean {
  if (typeof path !== "string" || !isAbsolute(path) || /[\x00-\x1f\x7f]/u.test(path)) return false;
  const resolved = roots === undefined ? path : realPathWithin(path, roots);
  return resolved !== null && Boolean(statSync(resolved, { throwIfNoEntry: false })?.isDirectory());
}

function record(value: unknown): ToolArgs | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as ToolArgs : null;
}

function permitsTarget(scope: ToolScope, tool: string, args: ToolArgs): boolean {
  const roots = scope.allowedRepos ?? (scope.botId === "main" ? undefined : []);
  if (tool === "worker_dispatch") return allowedRepo(args.repo_path, roots);
  if (tool === "bot_delegate") {
    return typeof args.target_bot_id === "string" && scope.canDelegateTo.includes(args.target_bot_id)
      && (args.repo_path === undefined || allowedRepo(args.repo_path, roots));
  }
  if (tool === "run_dispatch") {
    return Array.isArray(args.dispatches) && args.dispatches.length > 0 && args.dispatches.every((value) => {
      const dispatch = record(value);
      if (!dispatch) return false;
      return dispatch.target_kind === "bot" ? permitsTarget(scope, "bot_delegate", dispatch) : allowedRepo(dispatch.repo_path, roots);
    });
  }
  return args.repo_path === undefined || allowedRepo(args.repo_path, roots);
}

function ownsToolResource(db: Database, chatId: string, tool: string, args: ToolArgs): boolean {
  if (tool === "board_upsert_item" && typeof args.item_id === "string") {
    const item = db.query<{ chat_id: string | null; kind: string }>("SELECT chat_id, kind FROM bot_items WHERE item_id = ?").get(args.item_id);
    return !item || (item.chat_id === chatId && item.kind !== "skill_proposal");
  }
  if (tool === "worker_stop" && typeof args.work_id === "string") {
    return Boolean(db.query(
      "SELECT 1 FROM bot_work w LEFT JOIN bot_worker_attempts a USING(work_id) LEFT JOIN bot_items i ON i.item_id = w.work_id "
      + "WHERE w.work_id = ? AND COALESCE(a.chat_id, i.chat_id) = ?",
    ).get(args.work_id, chatId));
  }
  return true;
}

export function createToolAuthorizer(db: Database | undefined, scope: ToolScope): ToolAuthorizer {
  return Object.freeze({
    authorize(context: BotContext, tool: string, args: ToolArgs): boolean {
      if (context.botId !== scope.botId) return false;
      if (tool === "board_upsert_item" && args.kind === "skill_proposal") return false;
      if (scope.allowedTools ? !scope.allowedTools.includes(tool) : scope.botId !== "main") return false;
      try {
        const persisted = db ? readBotContext(db, context.botId, context.chatId, context.turnId) : context;
        if (!persisted) return false;
        if (dispatchTools.has(tool) && (context.turnKind === "run_summary" || persisted.turnKind === "run_summary"
          || db?.query("SELECT 1 FROM chat_turns WHERE chat_id = ? AND turn_kind = 'run_summary' AND status = 'running' LIMIT 1")
            .get(context.chatId))) return false;
        return permitsTarget(scope, tool, args) && (!db || ownsToolResource(db, context.chatId, tool, args));
      } catch { return false; }
    },
  });
}

const tokenId = z.string().min(1).max(512).regex(/^[^\p{Cc}]+$/u);
const ScopedClaimsSchema = z.object({
  botId: BotIdSchema, chatId: tokenId, turnId: tokenId.optional(), turnKind: TurnKindSchema,
  expiresAt: z.number().int().positive(),
}).strict();
const MAX_TOKEN_TTL_MS = 3_600_000;

export class ScopedBotTokens {
  private readonly secret = randomBytes(32);
  constructor(private readonly clock = Date.now) {}

  issue(context: Omit<BotContext, "principal">, ttlMs = MAX_TOKEN_TTL_MS): string {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_TOKEN_TTL_MS) throw new Error("Invalid Bot token lifetime");
    const { botId, chatId, turnId, turnKind } = context;
    const claims = ScopedClaimsSchema.parse({ botId, chatId, turnId, turnKind, expiresAt: this.clock() + ttlMs });
    const payload = "sb1." + Buffer.from(JSON.stringify(claims)).toString("base64url");
    return payload + "." + this.sign(payload).toString("base64url");
  }

  verify(token: string | null | undefined): Extract<EndpointPrincipal, { kind: "bot" }> | null {
    if (!token || token.length > 8192) return null;
    const parts = /^sb1.([A-Za-z0-9_-]+).([A-Za-z0-9_-]{43})$/u.exec(token);
    if (!parts) return null;
    const encoded = parts[1]!;
    const signature = this.sign("sb1." + encoded);
    if (!timingSafeEqual(signature, Buffer.from(parts[2]!, "base64url"))
      || signature.toString("base64url") !== parts[2]) return null;
    try {
      const { expiresAt, ...claims } = ScopedClaimsSchema.parse(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
      return expiresAt > this.clock() ? { kind: "bot", ...claims } : null;
    } catch { return null; }
  }

  private sign(payload: string): Buffer {
    return createHmac("sha256", this.secret).update(payload).digest();
  }
}
