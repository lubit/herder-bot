import { UnknownBotError } from "../../daemon/bot-runtime-manager.ts";
import type { BrainEngine } from "../brain.ts";
import { ChatBotMismatchError, ChatClearRequestSchema, ChatThreadsQuerySchema, ChatTurnsQuerySchema, type ChatStore } from "../contracts.ts";
import type { ChatServer } from "../server.ts";

function query(url: URL, fields: readonly string[]): Record<string, string> | null {
  return fields.some((field) => url.searchParams.getAll(field).length > 1) ? null : Object.fromEntries(url.searchParams);
}

// JSON.parse validates the syntax. Inspect the original key tokens before using its result.
function hasDuplicateChatId(body: string): boolean {
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/gu;
  const colon = /[ \t\r\n]*:/yu;
  let depth = 0;
  let seen = false;
  for (const token of body.matchAll(tokens)) {
    const [value] = token;
    if (value === "{" || value === "[") depth++;
    else if (value === "}" || value === "]") depth--;
    else if (depth === 1) {
      colon.lastIndex = token.index + value.length;
      if (!colon.test(body) || JSON.parse(value) !== "chat_id") continue;
      if (seen) return true;
      seen = true;
    }
  }
  return false;
}

export function registerChatContextRoutes(server: Pick<ChatServer, "registerRoute">, store: ChatStore,
  resolveBrain: (botId: string) => BrainEngine, json: (body: Record<string, unknown>, status?: number) => Response): void {
  server.registerRoute({ method: "POST", path: "/v1/chat/clear", auth: "human", rawBody: true, handler: ({ body }) => {
    const invalid = () => json({ ok: false, error: "invalid_payload" }, 400);
    if (typeof body !== "string") return invalid();
    let payload: unknown = {};
    try { if (!/^[ \t\n\r\v\f]*$/u.test(body)) payload = JSON.parse(body); } catch { return invalid(); }
    const parsed = ChatClearRequestSchema.safeParse(payload);
    if (!parsed.success || hasDuplicateChatId(body)) return invalid();
    const chatId = parsed.data.chat_id ?? "default";
    try {
      const cleared = resolveBrain(store.getChat(chatId)?.bot_id ?? "main").clearChatContext(chatId);
      return cleared ? json({ ...cleared }) : json({ ok: false, error: "turn_in_progress" }, 409);
    } catch (error) {
      if (error instanceof UnknownBotError) return json({ ok: false, error: "bot_not_found" }, 404);
      if (error instanceof ChatBotMismatchError) return json({ ok: false, error: "bot_mismatch" }, 409);
      throw error;
    }
  } });
  server.registerRoute({ method: "GET", path: "/v1/chat/threads", auth: "human", handler: ({ url }) => {
    const parsed = ChatThreadsQuerySchema.safeParse(query(url, ["bot_id", "include_archived", "chat_id"]));
    if (!parsed.success) return json({ ok: false, error: "invalid_query" }, 400);
    const { bot_id, include_archived } = parsed.data;
    return json({ ok: true, bot_id, threads: store.listChats(bot_id, include_archived) });
  } });
  server.registerRoute({ method: "GET", path: "/v1/chat/turns", auth: "human", handler: ({ url }) => {
    const parsed = ChatTurnsQuerySchema.safeParse(query(url, ["chat_id", "limit"]));
    if (!parsed.success) return json({ ok: false, error: "invalid_query" }, 400);
    const { chat_id, limit } = parsed.data;
    const { bot_id, last_seq, turns } = store.readTurnSnapshot(chat_id, limit);
    return json({ ok: true, chat_id, bot_id, last_seq, turns: turns.map(({ client_msg_id: _id, ...turn }) => turn) });
  } });
}
