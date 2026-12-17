import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ChatClearRequestSchema, type ChatClearResult, type ChatStore, type ChatThreadSummary, type ChatTurnRecord } from "./contracts.ts";

export type HistoryTurn = Omit<ChatTurnRecord, "client_msg_id"> & { readonly client_msg_id?: string };
type ContextClient = { api<T>(path: string, timeout: number, body?: unknown): Promise<T> };
const seq = z.number().int().safe().nonnegative();
const snapshotSchema = z.object({ ok: z.literal(true), chat_id: z.string(), bot_id: z.string(), last_seq: seq,
  turns: z.array(z.object({ turn_id: z.string(), chat_id: z.string(), user_text: z.string(),
    turn_kind: z.enum(["user", "run_summary", "bot_delegate"]),
    status: z.enum(["queued", "running", "needs_you", "succeeded", "failed", "interrupted"]),
    reply_md: z.string().nullable(), started_at: seq.nullable(), completed_at: seq.nullable(), client_msg_id: z.string().optional() })) });
const threadsSchema = z.object({ ok: z.literal(true), bot_id: z.string(), threads: z.array(z.object({
  chat_id: z.string(), title: z.string().nullable(), scope_repo: z.string().nullable(), is_home: z.boolean(),
  context_epoch: seq, updated_at: seq, archived_at: seq.nullable(), last_turn_preview: z.string().nullable(),
})) });
const clearedSchema = z.object({ ok: z.literal(true), chat_id: z.string(), context_epoch: seq,
  frozen_memory_epoch: seq, cleared_after_rowid: seq, last_seq: seq });

export async function readTuiHistory(store: ChatStore, chatId: string, daemon?: ContextClient) {
  if (!daemon) return store.readTurnSnapshot(chatId, 6);
  const query = new URLSearchParams({ chat_id: chatId, limit: "6" });
  const response = snapshotSchema.parse(await daemon.api("/v1/chat/turns?" + query, 5_000));
  if (response.chat_id !== chatId || response.turns.some((turn) => turn.chat_id !== chatId)) throw new Error("Invalid thread snapshot");
  return response;
}

export const TUI_CONTEXT_HELP = [
  "  /new [thread]      Open a new thread",
  "  /clear             Reset this thread's context",
  "  /home              Return to the Bot's Home Chat",
  "  /threads [all]     List this Bot's threads",
  "  /switch <id|#N>    Open a thread and replay recent turns",
].join("\n");

interface ContextOptions {
  readonly store: ChatStore;
  readonly botId: string;
  readonly homeId: string;
  readonly repoSlug: string;
  readonly currentChat: () => string;
  readonly getDaemon: () => Promise<ContextClient | undefined>;
  readonly onUsedDaemon: () => void;
  readonly clearLocal: (chatId: string) => ChatClearResult | null;
  readonly select: (chatId: string, scope: string | null, seq: number, turns: readonly HistoryTurn[]) => Promise<void>;
}

export function createTuiContextCommands(options: ContextOptions) {
  const { store, botId, homeId } = options;
  let listed: readonly ChatThreadSummary[] | undefined;
  const list = async (all: boolean) => {
    const daemon = await options.getDaemon();
    if (!daemon) return store.listChats(botId, all);
    const query = new URLSearchParams({ bot_id: botId, include_archived: all ? "1" : "0" });
    const response = threadsSchema.parse(await daemon.api("/v1/chat/threads?" + query, 5_000));
    if (response.bot_id !== botId) throw new Error("Invalid thread owner");
    options.onUsedDaemon();
    return response.threads;
  };
  const ensure = (id: string, repo?: string) => {
    const existing = store.getChat(id);
    if (existing && existing.bot_id !== botId) throw new Error("Thread does not belong to this Bot");
    return existing ?? store.ensureChat({ chat_id: id, bot_id: botId, scope_repo: repo });
  };
  const select = async (id: string, scope: string | null) => {
    const daemon = await options.getDaemon();
    const snapshot = await readTuiHistory(store, id, daemon);
    if (snapshot.bot_id !== botId) throw new Error("Thread does not belong to this Bot");
    if (daemon) options.onUsedDaemon();
    await options.select(id, scope, snapshot.last_seq, snapshot.turns);
  };
  const noArgs = (command: string, arg: string) => { if (arg) throw new Error("Usage: " + command); };
  return {
    "/new": async (name: string) => {
      const thread = name || "chat-" + Date.now() + "-" + randomUUID().slice(0, 8);
      const id = name || botId !== "main" ? botId + ":" + thread : thread;
      if (id === homeId || !ChatClearRequestSchema.safeParse({ chat_id: id }).success) throw new Error("Invalid thread name");
      await select(id, ensure(id, options.repoSlug).scope_repo);
      return "Switched to new thread: " + id;
    },
    "/home": async (arg: string) => {
      noArgs("/home", arg);
      await select(homeId, ensure(homeId).scope_repo);
      return "Home Chat: " + homeId;
    },
    "/threads": async (arg: string) => {
      if (arg && arg !== "all") throw new Error("Usage: /threads [all]");
      listed = await list(arg === "all");
      return listed.map((thread, index) => ["#" + (index + 1), thread.chat_id, thread.title,
        thread.is_home ? "Home" : null, thread.scope_repo, thread.archived_at !== null ? "archived" : null,
        thread.last_turn_preview].filter(Boolean).join(" · ")).join("\n") || "No threads.";
    },
    "/switch": async (arg: string) => {
      if (!arg) throw new Error("Usage: /switch <chat_id|#N>");
      const short = /^#([1-9]\d*)$/u.exec(arg);
      const thread = short ? (listed ?? await list(false))[Number(short[1]) - 1]
        : (await list(true)).find(({ chat_id }) => chat_id === arg);
      if (!thread) throw new Error("Thread not found for this Bot: " + arg);
      await select(thread.chat_id, thread.scope_repo);
      return "Switched to thread: " + thread.chat_id;
    },
    "/clear": async (arg: string) => {
      noArgs("/clear", arg);
      const id = options.currentChat();
      const chat = ensure(id);
      const daemon = await options.getDaemon();
      const result = daemon ? clearedSchema.parse(await daemon.api("/v1/chat/clear", 5_000, { chat_id: id })) : options.clearLocal(id);
      if (!result) throw new Error("turn_in_progress. Use /stop before /clear.");
      if (result.chat_id !== id) throw new Error("Invalid clear response");
      if (daemon) options.onUsedDaemon();
      await options.select(id, chat.scope_repo, result.last_seq, []);
      return "Context cleared: " + id;
    },
  };
}
