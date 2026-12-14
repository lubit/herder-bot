import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { ChatStore } from "../chat/contracts.ts";
import { BotIdSchema } from "../core/bot-registry.ts";
import { ensurePrivateDirectory, ModelNameSchema } from "../core/config.ts";
import { HcCommandError, type HcClient, type HcCoreSession, type HcTerminal } from "../core/hc-client.ts";
import { ModelEffortSchema, type ModelEffort } from "../core/model-effort.ts";
import { redactText } from "../core/redact.ts";

const threadId = z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/u);
const botId = BotIdSchema;
const providerSchema = z.enum(["auto", "gateway", "claude", "claude-carbon", "codex", "agy", "gemini"]);
const modelName = ModelNameSchema.regex(/^(?!-)[^\x00-\x1f\x7f]*$/u);
export const ThreadStopSchema = z.object({ chat_id: threadId });
export const ThreadCloseSchema = ThreadStopSchema.extend({
  archive: z.union([z.boolean(), z.enum(["always", "if_empty", "never"])]).default("always"),
});
export const ThreadOpenSchema = ThreadStopSchema.extend({
  bot_id: botId.optional(),
  provider: providerSchema.optional(),
  model: modelName.optional(),
  effort: ModelEffortSchema.optional(),
  title: z.string().max(512).optional(),
  scope_repo: z.string().max(512).optional(),
  resume: z.boolean().default(true),
});
export const ProjectsSyncSchema = z.object({ projects: z.array(z.object({
  name: z.string().trim().min(1).max(512),
  path: z.string().max(4096).regex(/^[^\x00-\x1f\x7f]+$/u).refine(isAbsolute),
  branch: z.string().max(512).nullish(),
  space_id: z.string().max(512).nullish(),
})).max(1000) });

type Provider = z.infer<typeof providerSchema>;
type ArchiveMode = Exclude<z.output<typeof ThreadCloseSchema>["archive"], boolean>;
type ThreadStatus = "starting" | "running" | "stopped" | "failed";
type ThreadModel = Readonly<{ provider: Provider; model: string; effort: ModelEffort }>;
type ThreadModelChange = Pick<ThreadModel, "provider" | "model"> & Partial<Pick<ThreadModel, "effort">>;

interface ThreadSession extends ThreadModel {
  readonly chat_id: string;
  readonly bot_id: string;
  readonly native_session_id: string;
  readonly terminal_id: string | null;
  readonly terminal_name: string | null;
  readonly instance_id: string | null;
  readonly host_id: string | null;
  readonly core_session_id: string | null;
  readonly status: ThreadStatus;
}

export interface ThreadManagerOptions {
  readonly botDir: string;
  readonly stateDir: string;
  readonly defaultModel: (chatId: string, botId: string) => { readonly provider: string; readonly model: string; readonly effort?: ModelEffort };
  readonly secrets?: readonly string[];
  readonly onSelectModel?: (selection: ThreadModelChange, chatId: string) => void;
  readonly publishNotice?: (chatId: string, message: string, meta?: ThreadModelChange) => void;
  readonly onOpenSession?: (info: ThreadModelChange & { readonly chatId: string; readonly reset: boolean }) => void;
  readonly onBeforeStopSession?: (chatId: string, options?: Readonly<{ readonly turnKind: "user" }>) => Promise<void> | void;
  readonly onStopSession?: (chatId: string) => void;
}

export function isHomeChatId(chatId: string): boolean {
  return chatId === "default" || chatId === "main" || /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,127}:home$/u.test(chatId);
}

export class CannotArchiveHomeChatError extends Error {
  constructor() {
    super("Home Chat cannot be archived");
    this.name = "CannotArchiveHomeChatError";
  }
}

export class ThreadBotMismatchError extends Error {
  readonly chatId: string;
  readonly expectedBotId: string;
  readonly requestedBotId: string;
  constructor(chatId: string, expectedBotId: string, requestedBotId: string) {
    super(`Chat ${chatId} belongs to bot ${expectedBotId}, cannot open as ${requestedBotId}`);
    this.name = "ThreadBotMismatchError";
    this.chatId = chatId;
    this.expectedBotId = expectedBotId;
    this.requestedBotId = requestedBotId;
  }
}

const botLabel = "herdr.bot";
const chatLabel = "herdr.bot_chat";
const cliPath = fileURLToPath(new URL("../../bin/hc-bot.ts", import.meta.url));
const instructions = [
  "# Herdr Bot",
  "Read SOUL.md and MEMORY.md if present, and projects.md for the user's open projects.",
  "Use the herdr-bot MCP server to recall memories, record lessons, and update the Board.",
  "For delegated project work, use worker_dispatch with the project path and this thread's chat_id.",
  "This terminal's herdr.bot_chat label is the chat_id. Inspect it with hc get and HC_TERMINAL_ID.",
  "Use worker_status to inspect results and worker_stop to stop a worker that the user has not kept.",
  "The equivalent CLI commands are hc-bot board upsert and hc-bot worker dispatch, status, or stop.",
].join("\n\n") + "\n";

function writeAtomic(path: string, text: string): void {
  const temporary = path + ".tmp." + randomUUID();
  writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
  try { renameSync(temporary, path); }
  finally { rmSync(temporary, { force: true }); }
}

function instanceKey(terminal: HcTerminal): string | null {
  if (terminal.instance_id) return terminal.instance_id;
  return Number.isSafeInteger(terminal.created_ms) ? "created:" + terminal.created_ms : null;
}

function sameCore(row: ThreadSession, core: HcCoreSession): boolean {
  return row.host_id === core.hostId && row.core_session_id === core.coreSessionId;
}

function ownsTerminal(row: ThreadSession, terminal: HcTerminal): boolean {
  return terminal.name === row.terminal_name
    && terminal.labels?.[botLabel] === row.bot_id && terminal.labels?.[chatLabel] === row.chat_id
    && terminal.labels?.["herdr.space"] === undefined;
}

export class ThreadManager {
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly stopping = new Set<string>();
  private readonly secrets: readonly string[];

  constructor(private readonly db: Database,
    private readonly store: Pick<ChatStore, "ensureChat"> & Partial<Pick<ChatStore, "rotateFrozenMemoryEpoch">>,
    private readonly hc: Pick<HcClient, "get" | "ls" | "coreSession" | "runTerminal" | "kill" | "send">,
    private readonly options: ThreadManagerOptions) {
    this.secrets = options.secrets ?? [];
  }

  openThread(input: z.input<typeof ThreadOpenSchema>) {
    const request = ThreadOpenSchema.parse(input);
    return this.serial(request.chat_id, () => this.open(request));
  }

  private defaultSelection(chatId: string, botId: string): ThreadModel {
    const { provider, model, effort = "" } = this.options.defaultModel(chatId, botId);
    const configured = providerSchema.safeParse(provider);
    return configured.success ? { provider: configured.data, model, effort } : { provider: "auto", model: "", effort };
  }

  private resolveVerifiedBot(chatId: string, requestedBotId: string | undefined, previous: ThreadSession | null): string {
    const existingChat = this.db.query<{ bot_id: string }>("SELECT bot_id FROM chats WHERE chat_id = ?").get(chatId);
    if (existingChat) {
      if (previous && previous.bot_id !== existingChat.bot_id) {
        throw new ThreadBotMismatchError(chatId, existingChat.bot_id, previous.bot_id);
      }
      if (requestedBotId !== undefined && requestedBotId !== existingChat.bot_id) {
        throw new ThreadBotMismatchError(chatId, existingChat.bot_id, requestedBotId);
      }
      return existingChat.bot_id;
    }
    if (previous && requestedBotId !== undefined && requestedBotId !== previous.bot_id) {
      throw new ThreadBotMismatchError(chatId, previous.bot_id, requestedBotId);
    }
    return requestedBotId ?? previous?.bot_id ?? "main";
  }

  private async open(request: z.output<typeof ThreadOpenSchema>) {
    const chatId = request.chat_id;
    const previous = this.session(chatId);
    const bot = this.resolveVerifiedBot(chatId, request.bot_id, previous);
    const resume = request.resume && previous?.bot_id === bot;
    const starting: ThreadSession = {
      chat_id: chatId, bot_id: bot, ...this.defaultSelection(chatId, bot),
      native_session_id: (resume && previous.native_session_id) || randomUUID(),
      terminal_id: null, terminal_name: "bot-" + randomUUID().replaceAll("-", "").slice(0, 28),
      instance_id: null, host_id: null, core_session_id: null, status: "starting",
    };

    let current = previous ?? starting;
    let reused = false;
    try {
      this.db.transaction(() => {
        const ensured = this.store.ensureChat({ chat_id: chatId, bot_id: bot, scope_repo: request.scope_repo });
        if (ensured.bot_id !== bot) throw new ThreadBotMismatchError(chatId, ensured.bot_id, bot);
        this.db.run("UPDATE chats SET archived_at = NULL WHERE chat_id = ? AND archived_at IS NOT NULL", chatId);
        const title = request.title?.replace(/[\s\x00-\x1f\x7f-\x9f]+/gu, " ").trim();
        if (title) this.db.run("UPDATE chats SET title = ? WHERE chat_id = ?", redactText(title, this.secrets), chatId);
      }).immediate();
      const directory = this.prepareBot(bot);
      const oldTerminal = previous ? await this.findTerminal(previous) : null;
      if (resume && oldTerminal?.state === "live") {
        current = this.bind(previous, oldTerminal);
        reused = true;
      } else {
        if (oldTerminal?.state === "live") await this.kill(oldTerminal);
        current = starting;
        if (!request.resume) this.store.rotateFrozenMemoryEpoch?.(chatId);
        const core = await this.hc.coreSession();
        current = { ...current, ...this.defaultSelection(chatId, bot), host_id: core.hostId, core_session_id: core.coreSessionId };
        this.save(current);
        const terminal = await this.hc.runTerminal([
          "--bg", "--outlive-parent", "--no-parent", "--no-notify", "--name", current.terminal_name!, "--cwd", directory,
          "--label", botLabel + "=" + bot, "--label", chatLabel + "=" + chatId, "--", ...this.command(chatId, directory),
        ]);
        if (!sameCore(current, await this.hc.coreSession()) || !ownsTerminal(current, terminal)) {
          throw new Error("Core returned a different Bot terminal");
        }
        current = this.bind(current, terminal);
        if (terminal.state !== "live") throw new Error("Bot terminal exited during startup");
      }
    } catch (error) {
      const message = this.errorMessage(error);
      this.save({ ...current, ...this.defaultSelection(chatId, bot), status: "failed" }, message);
      throw new Error(message, { cause: error });
    }

    // Core calls can yield while another terminal saves a new global selection.
    const defaults = this.defaultSelection(chatId, bot);
    const saved = this.session(chatId);
    const provider = request.provider ?? defaults.provider;
    const model = request.model ?? (provider === defaults.provider ? defaults.model : "");
    const effort = request.effort ?? defaults.effort;
    const selection = { provider, model, ...(effort || request.effort !== undefined ? { effort } : {}) };
    const modelChanged = saved?.provider !== provider || saved.model !== model;
    const explicit = request.provider !== undefined || request.model !== undefined || request.effort !== undefined;
    if (explicit) {
      try {
        this.options.onSelectModel?.(selection, chatId);
      } catch (error) {
        this.save({ ...current, ...this.defaultSelection(chatId, bot) });
        throw new Error(this.errorMessage(error), { cause: error });
      }
    }
    const running = { ...current, provider, model, effort };
    this.save(running);
    if ((reused && modelChanged) || (explicit && (defaults.provider !== provider || defaults.model !== model))) {
      const notice = this.cleanNotice("已切换引擎为 " + provider + (model ? " · " + model : ""));
      this.options.publishNotice?.(chatId, notice, selection);
    }
    if (!reused || modelChanged || saved?.effort !== effort) {
      this.options.onOpenSession?.({ chatId, ...selection, reset: !request.resume });
    }
    return this.openResult(running, reused);
  }

  stopThread(input: z.input<typeof ThreadStopSchema>) {
    const { chat_id: chatId } = ThreadStopSchema.parse(input);
    return this.serial(chatId, async () => {
      await this.stop(chatId, "never");
      return { ok: true, chat_id: chatId, stopped: true };
    });
  }

  async closeThread(input: z.input<typeof ThreadCloseSchema>) {
    const { chat_id: chatId, archive } = ThreadCloseSchema.parse(input);
    const mode = archive === true ? "always" : archive === false ? "never" : archive;
    if (mode === "always" && isHomeChatId(chatId)) throw new CannotArchiveHomeChatError();
    return this.serial(chatId, async () => {
      const archived = await this.stop(chatId, mode);
      return { ok: true, chat_id: chatId, stopped: true, archived };
    });
  }

  isStopping(chatId: string): boolean {
    return this.stopping.has(chatId);
  }

  private interruptUserTurnsInTx(chatId: string, now: number): void {
    const turns = this.db.query<{ turn_id: string }>(
      "UPDATE chat_turns SET status = 'interrupted', completed_at = ? "
        + "WHERE chat_id = ? AND turn_kind = 'user' AND status IN ('queued', 'running', 'needs_you') RETURNING turn_id",
    ).all(now, chatId);
    for (const { turn_id } of turns) {
      this.db.run(
        "INSERT INTO chat_events(chat_id, turn_id, kind, payload_json, created_at) VALUES (?, ?, 'turn_done', ?, ?)",
        chatId, turn_id, JSON.stringify({ status: "interrupted", turn_kind: "user" }), now,
      );
    }
  }

  private async stop(chatId: string, archive: ArchiveMode): Promise<boolean> {
    this.stopping.add(chatId);
    try {
      const hasActiveUserTurn = Boolean(this.db.query(
        "SELECT 1 FROM chat_turns WHERE chat_id = ? AND turn_kind = 'user' AND status IN ('queued', 'running', 'needs_you') LIMIT 1",
      ).get(chatId));
      const hasActiveInternalTurn = Boolean(this.db.query(
        "SELECT 1 FROM chat_turns WHERE chat_id = ? AND turn_kind <> 'user' AND status IN ('queued', 'running', 'needs_you') LIMIT 1",
      ).get(chatId));
      if (!hasActiveInternalTurn || hasActiveUserTurn) {
        await this.options.onBeforeStopSession?.(chatId, { turnKind: "user" });
      }
      const row = this.session(chatId);
      if (row) {
        const terminal = await this.findTerminal(row);
        if (terminal?.state === "live") await this.kill(terminal);
      }
      this.options.onStopSession?.(chatId);

      return this.db.transaction(() => {
        const now = Date.now();
        this.interruptUserTurnsInTx(chatId, now);
        const current = this.session(chatId);
        if (current) this.save({ ...current, status: "stopped", terminal_id: null, terminal_name: null, instance_id: null });

        const shouldArchive = archive === "always" || (archive === "if_empty" && !isHomeChatId(chatId)
          && !this.db.query("SELECT 1 FROM chat_turns WHERE chat_id = ? AND turn_kind = 'user' LIMIT 1").get(chatId));
        if (shouldArchive) this.db.run("UPDATE chats SET archived_at = COALESCE(archived_at, ?) WHERE chat_id = ?", now, chatId);
        return shouldArchive;
      }).immediate();
    } catch (error) {
      const message = this.errorMessage(error);
      const row = this.session(chatId);
      if (row) this.save(row, message);
      throw new Error(message, { cause: error });
    } finally {
      this.stopping.delete(chatId);
    }
  }

  notify(chatId: string, message: string): Promise<boolean> {
    return this.serial(chatId, async () => {
      const row = this.session(chatId);
      if (!row) return false;
      const terminal = await this.findTerminal(row);
      if (terminal?.state !== "live") return false;
      const clean = this.cleanNotice(message);
      if (this.options.publishNotice) {
        this.options.publishNotice(chatId, clean);
        return true;
      }
      return (await this.hc.send(terminal.name!, clean)).exitCode === 0;
    });
  }

  async drain(): Promise<void> {
    await Promise.allSettled(this.pending.values());
  }

  syncProjects(input: z.input<typeof ProjectsSyncSchema>) {
    const { projects } = ProjectsSyncSchema.parse(input);
    const clean = (text: string) => redactText(text, this.secrets).replace(/[\x00-\x1f\x7f-\x9f]/gu, " ");
    const escapeMarkdown = (text: string) => clean(text).replace(/[\\\x60<>\[\]*_]/gu, "\\$&");
    const lines = projects.map(({ name, path, branch, space_id }) =>
      "- " + escapeMarkdown(name) + " — `" + clean(path).replaceAll("`", " ") + "`"
      + (branch ? " · branch " + escapeMarkdown(branch) : "")
      + (space_id ? " · Space " + escapeMarkdown(space_id) : ""));
    const body = ["# Open Herdr projects", "", ...lines, ""].join("\n");
    const root = dirname(this.options.botDir);
    ensurePrivateDirectory(root);
    ensurePrivateDirectory(this.options.botDir);
    const path = join(this.options.botDir, "projects.md");
    writeAtomic(path, body);
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === "main" || !botId.safeParse(entry.name).success) continue;
      const directory = join(root, entry.name);
      ensurePrivateDirectory(directory);
      writeAtomic(join(directory, "projects.md"), body);
    }
    return { ok: true, count: projects.length, path };
  }

  private prepareBot(bot: string): string {
    const validBot = botId.parse(bot);
    const root = dirname(this.options.botDir);
    ensurePrivateDirectory(root);
    const directory = join(root, validBot);
    ensurePrivateDirectory(directory);
    writeAtomic(join(directory, "CLAUDE.md"), instructions);
    writeAtomic(join(directory, "AGENTS.md"), instructions);
    writeAtomic(join(directory, ".mcp.json"), JSON.stringify({ mcpServers: { "herdr-bot": {
      command: process.execPath, args: [cliPath, "mcp"],
      env: {
        HERDR_BOT_ID: validBot,
        HERDR_BOT_DIR: directory,
        HERDR_BOT_CONFIG_DIR: dirname(root),
        HERDR_BOT_STATE_DIR: this.options.stateDir,
      },
    } } }, null, 2) + "\n");
    const projects = join(directory, "projects.md");
    const index = lstatSync(projects, { throwIfNoEntry: false });
    if (index && !index.isFile()) throw new Error("Expected a regular projects.md");
    if (!index) {
      const main = join(this.options.botDir, "projects.md");
      const content = lstatSync(main, { throwIfNoEntry: false })?.isFile() ? readFileSync(main, "utf8") : "# Open Herdr projects\n";
      writeFileSync(projects, content, { flag: "wx", mode: 0o600 });
    }
    return directory;
  }

  private command(chatId: string, directory: string): string[] {
    const configDir = dirname(dirname(directory));
    return [
      "/usr/bin/env", "HERDR_BOT_CONFIG_DIR=" + configDir, "HERDR_BOT_STATE_DIR=" + this.options.stateDir,
      process.execPath, "run", cliPath, "tui", "--chat=" + chatId,
    ];
  }

  private async findTerminal(row: ThreadSession): Promise<HcTerminal | null> {
    if (!row.terminal_name || !row.host_id || !row.core_session_id || row.status === "stopped") return null;
    if (!sameCore(row, await this.hc.coreSession())) return null;
    let terminal: HcTerminal | undefined;
    try {
      // A unique launch name also allows recovery when Core started the process before its reply was persisted.
      terminal = row.terminal_id ? await this.hc.get(row.terminal_id)
        : (await this.hc.ls()).find((candidate) => ownsTerminal(row, candidate) && candidate.state === "live");
    } catch (error) {
      if (error instanceof HcCommandError && error.kind === "not_found") return null;
      throw error;
    }
    if (!terminal || !ownsTerminal(row, terminal) || !instanceKey(terminal)) return null;
    if (row.terminal_id && (terminal.address !== row.terminal_id || !row.instance_id || instanceKey(terminal) !== row.instance_id)) return null;
    return sameCore(row, await this.hc.coreSession()) ? terminal : null;
  }

  private bind(row: ThreadSession, terminal: HcTerminal): ThreadSession {
    const instance = instanceKey(terminal);
    if (!instance) throw new Error("Core did not identify the Bot terminal instance");
    return { ...row, terminal_id: terminal.address, instance_id: instance, status: "running" };
  }

  private async kill(terminal: HcTerminal): Promise<void> {
    const result = await this.hc.kill(terminal.name!);
    if (result.exitCode !== 0 && new HcCommandError("kill", result).kind !== "not_found") {
      throw new Error("Could not stop Bot terminal " + terminal.address);
    }
  }

  private session(chatId: string): ThreadSession | null {
    return this.db.query<ThreadSession>("SELECT * FROM bot_thread_sessions WHERE chat_id = ?").get(chatId);
  }

  private save(row: ThreadSession, error: string | null = null): void {
    const now = Date.now();
    this.db.run("INSERT INTO bot_thread_sessions(chat_id, bot_id, provider, model, effort, native_session_id, "
      + "terminal_id, terminal_name, instance_id, host_id, core_session_id, status, last_error, created_at, updated_at) "
      + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
      + "ON CONFLICT(chat_id) DO UPDATE SET bot_id=excluded.bot_id, provider=excluded.provider, model=excluded.model, "
      + "effort=excluded.effort, native_session_id=excluded.native_session_id, terminal_id=excluded.terminal_id, terminal_name=excluded.terminal_name, "
      + "instance_id=excluded.instance_id, host_id=excluded.host_id, core_session_id=excluded.core_session_id, "
      + "status=excluded.status, last_error=excluded.last_error, updated_at=excluded.updated_at",
    row.chat_id, row.bot_id, row.provider, row.model, row.effort, row.native_session_id, row.terminal_id, row.terminal_name,
    row.instance_id, row.host_id, row.core_session_id, row.status, error, now, now);
  }

  private openResult(row: ThreadSession, reused: boolean) {
    const { chat_id, bot_id, provider, model, effort, terminal_id, terminal_name, native_session_id } = row;
    return { ok: true, chat_id, bot_id, provider, model, effort, terminal_id, terminal_name,
      session_id: native_session_id, status: "running", reused };
  }

  private serial<T>(chatId: string, work: () => Promise<T>): Promise<T> {
    const next = (this.pending.get(chatId) ?? Promise.resolve()).then(work, work);
    this.pending.set(chatId, next);
    return next.finally(() => {
      if (this.pending.get(chatId) === next) this.pending.delete(chatId);
    });
  }

  private errorMessage(error: unknown): string {
    return redactText(error instanceof Error ? error.message : String(error), this.secrets);
  }

  private cleanNotice(message: string): string {
    return redactText(message, this.secrets).replace(/[\x00-\x1f\x7f-\x9f]/gu, " ");
  }
}
