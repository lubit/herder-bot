import type { Database } from "bun:sqlite";
import { basename, join } from "node:path";
import {
  BrainEngine,
  createProviderRegistry,
  FileSystemPromptFilesProvider,
  FtsMemoryRecallProvider,
  type CreateProviderRegistryOptions,
  type ProviderRegistry,
} from "../chat/brain.ts";
import type { InboundHub } from "../chat/channel.ts";
import type { ChatStore, ChatTurnRecord, ModelProvider } from "../chat/contracts.ts";
import { createToolAuthorizer, type ToolAuthorizer } from "../core/bot-context.ts";
import {
  BotIdSchema,
  findBotDirectory,
  getBot,
  listBots,
  type BotDescriptor,
  type BotId,
} from "../core/bot-registry.ts";
import {
  botCliEnvironment,
  collectRuntimeSecrets,
  loadConfig,
  type BotConfig,
} from "../core/config.ts";
import { MemoryMcpService } from "../memory/mcp-server.ts";
import type { ControlPlane } from "../worker/control-plane.ts";

export class UnknownBotError extends Error {
  readonly botId: string;
  constructor(botId: string) {
    super(`Unknown or unsafe Bot: ${botId}`);
    this.name = "UnknownBotError";
    this.botId = botId;
  }
}

export interface BotRuntime {
  readonly botId: BotId;
  readonly descriptor: BotDescriptor;
  readonly config: BotConfig;
  readonly secrets: readonly string[];
  readonly brain: BrainEngine;
  readonly providers: ProviderRegistry;
  readonly memoryService: MemoryMcpService;
  readonly toolAuthorizer: ToolAuthorizer;
  adoptQueuedTurn(turnId: string): Promise<ChatTurnRecord | null>;
  cancelTurn(chatId: string, turnId?: string): string | null;
  closeAll(): Promise<void>;
}

export interface BotRuntimeManagerOptions {
  readonly db: Database;
  readonly store: ChatStore;
  readonly hub: InboundHub;
  readonly env?: NodeJS.ProcessEnv;
  readonly baseConfig?: BotConfig;
  readonly controlPlane?: ControlPlane;
  readonly fetchImpl?: typeof fetch;
  readonly modelProvider?: ModelProvider;
  readonly createModelProvider?: (botId: BotId, config: BotConfig, descriptor: BotDescriptor) => ModelProvider | undefined;
  readonly persistent?: boolean;
  readonly sessionIdleMs?: number;
  readonly maxSessions?: number;
}

type ExtendedProviderRegistryOptions = CreateProviderRegistryOptions & {
  readonly botId?: BotId;
  readonly botDescriptor?: BotDescriptor;
  readonly toolAuthorizer?: ToolAuthorizer;
  readonly db?: Database;
};

export function resolveBotIdForChat(db: Database | undefined, chatId: string | undefined): BotId {
  if (!db || !chatId) return "main";
  const row = db.query<{ bot_id: string }>("SELECT bot_id FROM chats WHERE chat_id = ?").get(chatId);
  if (!row) return "main";
  const parsed = BotIdSchema.safeParse(row.bot_id);
  return parsed.success ? parsed.data : "main";
}

function deriveScopedRepoSlugs(allowedRepos: readonly string[] | undefined): ReadonlySet<string> | undefined {
  if (allowedRepos === undefined) return undefined;
  const slugs = new Set<string>();
  for (const repoPath of allowedRepos) {
    const slug = basename(repoPath).trim();
    if (slug) slugs.add(slug);
  }
  return slugs;
}

function buildConfigEnv(baseEnv: NodeJS.ProcessEnv, baseConfig?: BotConfig): NodeJS.ProcessEnv {
  if (!baseConfig) return baseEnv;
  return {
    ...baseEnv,
    HERDR_BOT_CONFIG_DIR: baseConfig.configDir,
    HERDR_BOT_STATE_DIR: baseConfig.stateDir,
  };
}

function buildIsolatedBotEnv(botConfig: BotConfig, rawEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (botConfig.botId === "main") {
    return { ...rawEnv, ...botConfig.bot.model.env };
  }
  return botCliEnvironment(botConfig, rawEnv);
}

export class BotRuntimeManager {
  private readonly options: BotRuntimeManagerOptions;
  private readonly rawEnv: NodeJS.ProcessEnv;
  private readonly configEnv: NodeJS.ProcessEnv;
  readonly configDir: string;
  readonly stateDir: string;
  readonly memoryDir: string;

  private readonly runtimes = new Map<BotId, BotRuntime>();
  private closing = false;

  constructor(options: BotRuntimeManagerOptions) {
    this.options = options;
    this.rawEnv = options.env ?? process.env;
    const mainConfig = options.baseConfig ?? loadConfig(this.rawEnv, "main");
    this.configEnv = buildConfigEnv(this.rawEnv, mainConfig);
    this.configDir = mainConfig.configDir;
    this.stateDir = mainConfig.stateDir;
    this.memoryDir = mainConfig.memoryDir;
  }

  has(botId: BotId): boolean {
    return this.runtimes.has(botId);
  }

  get(botId: string): BotRuntime {
    if (this.closing) throw new Error("BotRuntimeManager is closing");
    const parsed = BotIdSchema.safeParse(botId);
    if (!parsed.success) throw new UnknownBotError(botId);
    const id = parsed.data;
    const cached = this.runtimes.get(id);
    if (cached) return cached;

    const runtime = this.createRuntime(id);
    this.runtimes.set(id, runtime);
    return runtime;
  }

  forChat(chatId: string): BotRuntime {
    return this.get(resolveBotIdForChat(this.options.db, chatId));
  }

  listBots(): readonly BotDescriptor[] {
    return listBots(this.configDir);
  }

  listLoaded(): readonly BotRuntime[] {
    return Object.freeze([...this.runtimes.values()]);
  }

  adoptQueuedTurn(botId: string, turnId: string): Promise<ChatTurnRecord | null> {
    if (this.closing) return Promise.resolve(null);
    return this.get(botId).adoptQueuedTurn(turnId);
  }

  cancelTurn(chatId: string, turnId?: string): string | null {
    const botId = resolveBotIdForChat(this.options.db, chatId);
    const loaded = this.runtimes.get(botId);
    return loaded ? loaded.cancelTurn(chatId, turnId) : null;
  }

  recoverInterruptedTurns(): number {
    const rows = this.options.db.query<{ bot_id: string }>(
      "SELECT DISTINCT c.bot_id FROM chat_turns t JOIN chats c USING(chat_id)"
      + " WHERE t.status IN ('queued', 'running') AND t.turn_kind = 'user'",
    ).all();
    let recovered = 0;
    for (const { bot_id } of rows) {
      if (!findBotDirectory(this.configDir, bot_id)) continue;
      recovered += this.get(bot_id).brain.recoverInterruptedTurns();
    }
    return recovered;
  }

  async closeAll(): Promise<void> {
    this.closing = true;
    const active = [...this.runtimes.values()];
    this.runtimes.clear();
    await Promise.allSettled(active.map((runtime) => runtime.closeAll()));
  }

  private createRuntime(botId: BotId): BotRuntime {
    if (botId !== "main" && !findBotDirectory(this.configDir, botId)) {
      throw new UnknownBotError(botId);
    }
    let botConfig: BotConfig;
    try {
      botConfig = loadConfig(this.configEnv, botId);
    } catch {
      throw new UnknownBotError(botId);
    }
    const descriptor = getBot(botConfig.configDir, botId);
    if (!descriptor) throw new UnknownBotError(botId);

    const secrets = collectRuntimeSecrets(botConfig, this.rawEnv);
    const isolatedEnv = buildIsolatedBotEnv(botConfig, this.rawEnv);
    const repoSlugs = deriveScopedRepoSlugs(descriptor.allowedRepos);
    const toolAuthorizer = createToolAuthorizer(this.options.db, descriptor);
    const memoryService = new MemoryMcpService({
      db: this.options.db,
      memoryDir: botConfig.memoryDir,
      secrets,
      allowedRepoSlugs: repoSlugs,
    });
    const modelProvider = this.options.createModelProvider?.(botId, botConfig, descriptor)
      ?? this.options.modelProvider;

    const registryOptions: ExtendedProviderRegistryOptions = {
      cwd: botConfig.home,
      env: isolatedEnv,
      memoryService,
      controlPlane: this.options.controlPlane,
      fetchImpl: this.options.fetchImpl,
      modelProvider,
      persistent: this.options.persistent,
      sessionIdleMs: this.options.sessionIdleMs,
      maxSessions: this.options.maxSessions,
      botId,
      botDescriptor: descriptor,
      toolAuthorizer,
      db: this.options.db,
    };
    const providers = createProviderRegistry(botConfig, registryOptions);

    const brain = new BrainEngine({
      store: this.options.store,
      hub: this.options.hub,
      db: this.options.db,
      botId,
      secrets,
      providerRegistry: providers,
      promptFiles: new FileSystemPromptFilesProvider({
        soulPath: join(botConfig.botDir, "SOUL.md"),
        memoryPath: join(botConfig.botDir, "MEMORY.md"),
        userPath: join(botConfig.memoryDir, "USER.md"),
      }),
      memoryRecall: new FtsMemoryRecallProvider(this.options.db, repoSlugs),
    });

    return Object.freeze({
      botId,
      descriptor,
      config: botConfig,
      secrets,
      brain,
      providers,
      memoryService,
      toolAuthorizer,
      adoptQueuedTurn: (turnId: string) => brain.adoptQueuedTurn(turnId),
      cancelTurn: (chatId: string, turnId?: string) => brain.cancelTurn(chatId, turnId),
      closeAll: () => brain.closeAll(),
    });
  }
}
