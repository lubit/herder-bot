import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ToolAuthorizer } from "../core/bot-context.ts";
import type { TurnKind } from "../core/bot-context.ts";
import type { BotDescriptor } from "../core/bot-registry.ts";
import {
  botCliEnvironment, collectRuntimeSecrets, mergeModelSelectionPatch, modelConfigSchema, ModelProviderIdSchema,
  ModelSelectionPatchSchema, normalizeProviderId, parseBotSettings, readBotFileBytes, resolveGatewayConfig, resolveModelConfig,
  type BotConfig, type ModelConfig, type ModelProviderId, type ModelSelection, type ModelSelectionPatchInput, type ResolvedGatewayConfig,
  type PermissionMode, type PermissionSettings,
} from "../core/config.ts";
import {
  BUILTIN_CLI_AGENT_IDS, BUILTIN_CLI_PROTOCOLS, computeLaunchSignature, discoverHerdrAgents, isBuiltinCliAgentId,
  type BuiltinCliAgentId, type DiscoverHerdrAgentsOptions, type HerdrAgentDiscoveryResult, type HerdrExternalAgent, type ResolvedCliLaunch,
} from "../core/herdr-agents.ts";
import { PROVIDER_EFFORT_CAPABILITIES, resolveEffectiveEffort, type EffectiveEffort, type ModelEffort } from "../core/model-effort.ts";
import { redactText } from "../core/redact.ts";
import type { MemoryMcpService } from "../memory/mcp-server.ts";
import type { ControlPlane } from "../worker/control-plane.ts";
import {
  AGY_FALLBACK, AgyStreamJsonModelProvider, agyJsonParser, agyStreamArgs, agyStreamJsonInput, buildClaudePromptBody,
  buildFollowUpPromptBody, ClaudeStreamJsonModelProvider, claudeStreamArgs, CodexExecJsonModelProvider, streamJsonInput, streamJsonParser,
  type ClaudeStreamJsonOptions,
} from "./cli-adapters.ts";
import { errorMessage, PersistentCliPool, type CliProcessOptions, type PersistentSessionSpec, type PersistentStreamRequest } from "./cli-session-pool.ts";
import type { ModelProvider, ModelStreamChunk, ModelStreamRequest, SendChatRequest } from "./contracts.ts";
import { GatewayStreamModelProvider, type GatewayToolContext } from "./gateway-provider.ts";
import { GeminiStreamJsonModelProvider } from "./gemini-provider.ts";

export {
  AgyStreamJsonModelProvider, buildClaudePromptBody, buildFollowUpPromptBody,
  ClaudeStreamJsonModelProvider, CodexExecJsonModelProvider, type ClaudeStreamJsonOptions,
} from "./cli-adapters.ts";
export { GeminiStreamJsonModelProvider, type GeminiStreamJsonOptions } from "./gemini-provider.ts";

export interface DeterministicModelOptions {
  readonly chunkDelayMs?: number;
  readonly responseBuilder?: (request: ModelStreamRequest) => readonly string[];
  readonly extraCardsBuilder?: (request: ModelStreamRequest) => readonly ModelStreamChunk[];
}

export class DeterministicStreamModelProvider implements ModelProvider {
  readonly id = "deterministic";
  private readonly chunkDelayMs: number;
  private readonly responseBuilder: (request: ModelStreamRequest) => readonly string[];
  private readonly extraCardsBuilder?: (request: ModelStreamRequest) => readonly ModelStreamChunk[];
  private readonly captured: ModelStreamRequest[] = [];

  constructor(options?: DeterministicModelOptions) {
    this.chunkDelayMs = options?.chunkDelayMs ?? 0;
    this.responseBuilder = options?.responseBuilder ?? ((req) => [
      `Understood: ${req.userText}`,
      req.contextRefs.length > 0 ? ` [context: ${req.contextRefs.map((r) => `${r.kind}:${r.id}`).join(", ")}]` : "",
    ].filter((part) => part.length > 0));
    this.extraCardsBuilder = options?.extraCardsBuilder;
  }

  get capturedRequests(): readonly ModelStreamRequest[] { return this.captured; }

  async *stream(request: ModelStreamRequest, signal?: AbortSignal): AsyncIterable<ModelStreamChunk> {
    this.captured.push(request);
    for (const part of this.responseBuilder(request)) {
      if (signal?.aborted) return;
      if (this.chunkDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.chunkDelayMs));
      if (signal?.aborted) return;
      yield { kind: "delta", text: part };
    }
    if (this.extraCardsBuilder) {
      for (const card of this.extraCardsBuilder(request)) {
        if (signal?.aborted) return;
        yield card;
      }
    }
  }
}

const PROVIDER_DESCRIPTIONS = {
  auto: { label: "Auto (网关优先)", models: [] },
  gateway: { label: "Gateway API", models: [] },
  claude: { label: "Claude Code", models: ["sonnet", "opus", "haiku"] },
  "claude-carbon": { label: "Claude Carbon", models: ["sonnet", "opus", "haiku"] },
  codex: { label: "Codex", models: ["gpt-5.4", "o3"] },
  agy: { label: "Antigravity", models: ["gemini-4-neon-high", "claude-sonnet-5-5-medium", "claude-opus-5-5-high"] },
  gemini: { label: "Gemini CLI", models: ["gemini-2.5-pro", "gemini-2.5-flash"] },
  deterministic: { label: "Deterministic", models: [] },
} as const;

const CLI_PROVIDERS = BUILTIN_CLI_AGENT_IDS;
const CLI_FALLBACKS: Readonly<Partial<Record<BuiltinCliAgentId, string>>> = {
  "claude-carbon": join(homedir(), ".local", "share", "claude-carbon", "outputs", "claude-carbon"), agy: AGY_FALLBACK,
};

type CliTarget = Readonly<{ id: BuiltinCliAgentId; launch?: ResolvedCliLaunch }>;
function cliEngine({ id, launch }: CliTarget): BuiltinCliAgentId {
  return id === "claude-carbon" && launch?.protocol === "claude" ? id : launch?.protocol ?? id;
}

function carbonEnv(env?: NodeJS.ProcessEnv, botId = "main"): NodeJS.ProcessEnv {
  const { NO_PROXY = "", no_proxy = "" } = botId === "main" ? { ...process.env, ...env } : (env ?? {});
  const exceptions = [...NO_PROXY.split(","), ...no_proxy.split(","), "localhost", "127.0.0.1", "::1"];
  const noProxy = [...new Set(exceptions.map((entry) => entry.trim()).filter(Boolean))].join(",");
  return { ...env, NO_PROXY: noProxy, no_proxy: noProxy, LITELLM_LOCAL_MODEL_COST_MAP: "True" };
}

function hashSha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

type CliPermissions = Required<Pick<ClaudeStreamJsonOptions, "strictMcp" | "extraAllowedTools" | "permissionMode">>;

export function effectivePermissionMode(botId: string, turnKind: TurnKind | undefined, provider: string, configured: PermissionMode): PermissionMode {
  return botId === "main" && turnKind === "user" && (provider === "claude" || provider === "claude-carbon") ? configured : "none";
}

function computePermissionScopeHash({ strictMcp, extraAllowedTools, permissionMode }: CliPermissions, descriptor?: BotDescriptor): string {
  if (!descriptor && strictMcp && extraAllowedTools.length === 0 && permissionMode === "none") return "";
  return hashSha256(JSON.stringify({
    allowedRepos: descriptor?.allowedRepos ?? null,
    allowedTools: descriptor?.allowedTools ?? null,
    botId: descriptor?.botId,
    canDelegateTo: descriptor?.canDelegateTo,
    extraAllowedTools,
    home: descriptor?.home,
    permissionMode,
    strictMcp,
  }));
}

function computeMcpConfigHash(mcpConfigPath?: string): string {
  if (!mcpConfigPath || !existsSync(mcpConfigPath)) return "";
  try { return hashSha256(mcpConfigPath + "\0" + readFileSync(mcpConfigPath, "utf8")); }
  catch { return hashSha256(mcpConfigPath); }
}

export interface ProviderRegistryOptions extends CliProcessOptions {
  readonly botDescriptor?: BotDescriptor;
  readonly toolAuthorizer?: ToolAuthorizer;
  readonly db?: Database;
  readonly modelProvider?: ModelProvider;
  readonly modelConfigPath?: string;
  readonly gateway?: ResolvedGatewayConfig | null;
  readonly mcpConfigPath?: string;
  readonly toolContext?: GatewayToolContext;
  readonly fetchImpl?: typeof fetch;
  readonly detectExecutable?: DiscoverHerdrAgentsOptions["detectExecutable"];
  readonly botAgents?: DiscoverHerdrAgentsOptions["botAgents"];
  readonly allowShellLauncher?: boolean;
  readonly persistent?: boolean;
  readonly sessionIdleMs?: number;
  readonly maxSessions?: number;
}

type TurnSelectionInput = Readonly<Pick<SendChatRequest, "provider" | "model" | "effort">>;
type TurnSelection = Readonly<{ provider: string; model: string; effort: ModelEffort }>;
export interface WarmSessionInput extends TurnSelectionInput {
  readonly chatId: string;
  readonly frozenPrefix: string;
  readonly prefixHash: string;
  readonly contextEpoch?: number;
  readonly scopeRepo?: string | null;
}

export interface ModelCatalogProvider {
  readonly id: ModelProviderId;
  readonly label: string;
  readonly installed: boolean;
  readonly models: readonly string[];
  readonly supported_efforts: readonly string[];
  readonly launch_source?: string;
  readonly display_target?: string;
}
export interface ModelCatalog {
  readonly active: ModelSelection;
  readonly effective_effort: EffectiveEffort;
  readonly providers: readonly ModelCatalogProvider[];
  readonly herdr_unintegrated?: readonly HerdrExternalAgent[];
}
export type TurnModel = TurnSelection & {
  readonly adapter?: ModelProvider;
  readonly timeoutMs: number | null;
  readonly effectiveEffort: EffectiveEffort;
};

const modelFileSelectionSchema = modelConfigSchema.pick({ provider: true, model: true, effort: true, by_agent: true }).strip();

export class ProviderRegistry {
  private active: ModelSelection;
  private turnTimeoutMs: number;
  private customDefaultProvider?: string;
  private readonly botId: string;
  private cliPermissions: CliPermissions;
  private approvalTimeoutMs: number;
  private readonly cliEnv?: NodeJS.ProcessEnv;
  private readonly envModelOverride: boolean;
  private readonly modelConfigPath?: string;
  private rememberedModels: ModelConfig["by_agent"];
  private diskSelection: ReturnType<typeof modelFileSelectionSchema.parse>;
  private modelFileVersion?: string;
  private modelConfigError?: Error;
  private readonly deterministic = new DeterministicStreamModelProvider();
  private readonly gateway: ModelProvider;
  private readonly pool?: PersistentCliPool;
  private approvalDowngrade?: (mode: PermissionMode) => void;

  constructor(
    config: ModelConfig = modelConfigSchema.parse({}),
    private readonly options: ProviderRegistryOptions = {},
  ) {
    this.botId = options.botId ?? options.botDescriptor?.botId ?? "main";
    this.turnTimeoutMs = config.timeout_ms;
    this.cliPermissions = {
      strictMcp: config.strict_mcp,
      extraAllowedTools: this.botId === "main" ? config.extra_allowed_tools : [],
      permissionMode: this.botId === "main" ? config.permission_mode : "none",
    };
    this.approvalTimeoutMs = config.approval_timeout_ms;
    this.cliEnv = this.botId === "main" ? options.env : botCliEnvironment({
      botId: this.botId, home: options.botDescriptor?.home ?? options.cwd, bot: { model: config },
    }, options.env ?? {});
    const injected = options.modelProvider?.id;
    const builtin = ModelProviderIdSchema.safeParse(injected);
    this.customDefaultProvider = builtin.success ? undefined : injected;
    const { provider, model, effort, by_agent } = this.diskSelection = modelFileSelectionSchema.parse(config);
    this.active = { provider: builtin.success ? builtin.data : provider, model: !injected || injected === provider ? model : "", effort };
    this.rememberedModels = by_agent;
    this.envModelOverride = this.botId === "main" && Boolean((options.env ?? process.env).HERDR_BOT_MODEL?.trim());
    if (!options.modelProvider) this.modelConfigPath = options.modelConfigPath;
    if (options.persistent) {
      this.pool = new PersistentCliPool({ idleTtlMs: options.sessionIdleMs ?? config.session_idle_ms, maxSessions: options.maxSessions });
    }
    const toolContext: GatewayToolContext = {
      ...options.toolContext,
      botId: options.toolContext?.botId ?? this.botId,
      botDescriptor: options.toolContext?.botDescriptor ?? options.botDescriptor,
      toolAuthorizer: options.toolContext?.toolAuthorizer ?? options.toolAuthorizer,
      db: options.toolContext?.db ?? options.db,
    };
    this.gateway = options.gateway ? new GatewayStreamModelProvider({
      config: options.gateway, toolContext, fetchImpl: options.fetchImpl, secrets: options.secrets,
    }) : {
      id: "gateway",
      async *stream() {
        throw new Error("gateway: not configured. Set [gateway] in bot.toml or HERDR_BOT_GATEWAY_URL / ANTHROPIC_BASE_URL / OPENAI_BASE_URL.");
      },
    };
  }

  activeSelection(): ModelSelection {
    this.refreshModelSettings();
    return this.active;
  }

  permissionSettings(): PermissionSettings {
    this.refreshModelSettings();
    if (this.modelConfigError) throw this.modelConfigError;
    return {
      permission_mode: this.cliPermissions.permissionMode,
      approval_timeout_ms: this.approvalTimeoutMs,
      extra_allowed_tools: this.cliPermissions.extraAllowedTools,
    };
  }

  reloadPermissionSettings(model: ModelConfig): void {
    if (this.modelConfigPath) {
      this.refreshModelSettings();
    } else {
      const previous = this.cliPermissions.permissionMode;
      this.applyCliPermissions(model);
      this.applyApprovalDowngrade(previous);
    }
  }

  onApprovalDowngrade(listener: (mode: PermissionMode) => void): void { this.approvalDowngrade = listener; }

  allowsInteractiveApproval(mode: Exclude<PermissionMode, "none">): boolean {
    this.refreshModelSettings();
    const current = this.cliPermissions.permissionMode;
    return !this.modelConfigError && current !== "none" && (mode === "ask" || current === "auto");
  }

  private applyCliPermissions(model: ModelConfig): void {
    this.cliPermissions = {
      strictMcp: model.strict_mcp, extraAllowedTools: this.botId === "main" ? model.extra_allowed_tools : [],
      permissionMode: this.botId === "main" ? model.permission_mode : "none",
    };
    this.approvalTimeoutMs = model.approval_timeout_ms;
  }

  private applyApprovalDowngrade(previous: PermissionMode): void {
    const current = this.modelConfigError ? "none" : this.cliPermissions.permissionMode;
    if (previous === current || (current !== "none" && previous !== "auto")) return;
    try {
      this.approvalDowngrade?.(current);
    } finally {
      this.pool?.invalidateApprovalSessions(current);
    }
  }

  catalog(): ModelCatalog {
    const active = this.activeSelection();
    const discovery = this.discoverCli();
    const launches = new Map(CLI_PROVIDERS.map((id) => [id, this.detectCli(id, discovery)]));
    const injected = this.options.modelProvider?.id;
    const hasGateway = Boolean(this.options.gateway);
    const firstCli = CLI_PROVIDERS.find((id) => id === injected || launches.get(id));
    const engineFor = (id: ModelProviderId): ModelProviderId =>
      isBuiltinCliAgentId(id) && id !== injected ? cliEngine({ id, launch: launches.get(id) }) : id;
    const autoEngine = injected === "auto" ? "auto" : hasGateway ? "gateway" : firstCli ? engineFor(firstCli) : "auto";
    const { provider, effort } = active;
    return {
      active,
      effective_effort: this.effectiveEffort(provider === "auto" ? autoEngine : engineFor(provider), effort),
      providers: ModelProviderIdSchema.options.map((id) => {
        const launch = isBuiltinCliAgentId(id) ? launches.get(id) : undefined;
        const defaults = PROVIDER_DESCRIPTIONS[id];
        const engine = engineFor(id);
        return {
          id, label: launch?.label ?? discovery?.menuMeta[id]?.name ?? defaults.label,
          installed: id === injected || id === "deterministic" || Boolean(launch)
            || (id === "gateway" && hasGateway) || (id === "auto" && (hasGateway || firstCli !== undefined)),
          models: id === "gateway" ? this.options.gateway?.models ?? [] : launch?.models ?? defaults.models,
          supported_efforts: this.effectiveEffort(engine, "").supported ? PROVIDER_EFFORT_CAPABILITIES[engine].levels : [],
          ...(launch ? { launch_source: launch.source, display_target: redactText(launch.displayTarget, this.options.secrets) } : {}),
        };
      }),
      herdr_unintegrated: discovery?.herdrExtras ?? [],
    };
  }

  select(input: ModelSelectionPatchInput): ModelSelection {
    this.refreshModelSettings();
    const patch = ModelSelectionPatchSchema.parse(input);
    const { by_agent, ...active } = mergeModelSelectionPatch({ ...this.active, by_agent: this.rememberedModels }, patch);
    if (patch.provider !== undefined) this.customDefaultProvider = undefined;
    this.rememberedModels = by_agent;
    this.active = active;
    return active;
  }

  forTurn(input: TurnSelectionInput): TurnModel {
    const selection = this.turnSelection(input);
    const { adapter, engine } = this.turnAdapter(selection.provider);
    const timeoutMs = isBuiltinCliAgentId(engine) || this.turnTimeoutMs === 0 ? null : this.turnTimeoutMs;
    return { ...selection, adapter, timeoutMs, effectiveEffort: this.effectiveEffort(engine, selection.effort) };
  }

  private turnSelection(input: TurnSelectionInput): TurnSelection {
    this.refreshModelSettings();
    const defaultProvider = this.customDefaultProvider ?? this.active.provider;
    const provider = input.provider === undefined ? defaultProvider : normalizeProviderId(input.provider);
    return { provider, model: input.model ?? (provider === defaultProvider ? this.active.model : ""), effort: input.effort ?? this.active.effort };
  }

  private effectiveEffort(engine: string, requested: ModelEffort): EffectiveEffort {
    if (engine === "gateway" && this.options.gateway?.effortMode === "off") {
      return { requested, applied: "", supported: false, note: "网关已关闭推理强度设置，使用引擎默认值" };
    }
    const parsed = ModelProviderIdSchema.safeParse(engine);
    return parsed.success ? resolveEffectiveEffort(parsed.data, requested) : { requested, applied: "", supported: false, note: null };
  }

  private refreshModelSettings(): void {
    if (!this.modelConfigPath) return;
    const previous = this.modelConfigError ? "none" : this.cliPermissions.permissionMode;
    let readVersion: string | undefined;
    try {
      const stat = lstatSync(this.modelConfigPath, { bigint: true, throwIfNoEntry: false });
      const version = stat ? [stat.dev, stat.ino, stat.size, stat.mode, stat.mtimeNs, stat.ctimeNs].join(":") : "missing";
      if (version === this.modelFileVersion) return;
      const source = readBotFileBytes(this.modelConfigPath);
      readVersion = version;
      const { model } = parseBotSettings(source, this.botId);
      const selection = { provider: model.provider, model: model.model, effort: model.effort };
      const { by_agent } = model;
      if (!this.envModelOverride) {
        const { by_agent: previousModels, ...previous } = this.diskSelection;
        if (!isDeepStrictEqual(previous, selection)) this.active = selection;
        if (!isDeepStrictEqual(previousModels, by_agent)) this.rememberedModels = by_agent;
      }
      this.diskSelection = { ...selection, by_agent };
      this.turnTimeoutMs = model.timeout_ms;
      this.applyCliPermissions(model);
      this.modelConfigError = undefined;
    } catch (error) {
      // Keep the current selection visible, but never launch or reuse Claude with stale permissions.
      const detail = redactText(errorMessage(error), this.options.secrets);
      this.modelConfigError = new Error("Invalid bot.toml for bot=" + this.botId + ": " + detail);
    }
    this.modelFileVersion = readVersion;
    this.applyApprovalDowngrade(previous);
  }

  private discoverCli(): HerdrAgentDiscoveryResult | undefined {
    if (this.options.detectExecutable) return undefined;
    const main = this.botId === "main";
    return discoverHerdrAgents({
      botId: this.botId, botAgents: this.options.botAgents, allowShellLauncher: this.options.allowShellLauncher ?? main,
      homeDir: this.cliEnv?.HOME, pathEnv: this.cliEnv?.PATH,
      herdrAppHome: main ? (this.options.env ?? process.env).HERDR_APP_HOME?.trim() || undefined : undefined,
    });
  }

  private detectCli(id: BuiltinCliAgentId, discovery: HerdrAgentDiscoveryResult | undefined): ResolvedCliLaunch | undefined {
    if (discovery) return discovery.launches[id];
    const fallback = this.botId === "main" ? CLI_FALLBACKS[id] : undefined;
    const command = this.options.detectExecutable?.(id, fallback);
    if (!command) return undefined;
    const target = { command, argvPrefix: [], source: command === fallback ? "fallback" : "path" } as const;
    return { ...target, id, protocol: BUILTIN_CLI_PROTOCOLS[id], displayTarget: command, launchSignature: computeLaunchSignature(target) };
  }

  private firstAvailableCli(): CliTarget | undefined {
    const discovery = this.discoverCli();
    for (const id of CLI_PROVIDERS) {
      if (this.options.modelProvider?.id === id) return { id };
      const launch = this.detectCli(id, discovery);
      if (launch) return { id, launch };
    }
  }

  private turnAdapter(provider: string): { readonly adapter?: ModelProvider; readonly engine: string } {
    const injected = this.options.modelProvider;
    if (injected?.id === provider) return { adapter: injected, engine: provider };
    if (provider === "gateway") return { adapter: this.gateway, engine: provider };
    if (provider === "deterministic") return { adapter: this.deterministic, engine: provider };
    if (provider === "auto") {
      const cli = this.options.gateway ? undefined : this.firstAvailableCli();
      const target = this.options.gateway ? this.gateway : cli?.launch ? this.cliAdapter(cli.id, cli.launch) : cli && injected;
      const gatewayModel = this.options.gateway?.model ?? "";
      const adapter: ModelProvider = { id: "auto", persistentSession: target?.persistentSession, async *stream(request, signal) {
        signal?.throwIfAborted();
        if (!target) throw new Error("auto: no available model provider. Configure a gateway or install Claude Code, Claude Carbon, Codex, Antigravity or Gemini CLI.");
        yield { kind: "meta", provider: target.id, model: request.model || (target.id === "gateway" ? gatewayModel : "") };
        yield* target.stream(request, signal);
      } };
      return { adapter, engine: target?.id ?? "auto" };
    }
    if (!isBuiltinCliAgentId(provider)) return { engine: provider };
    const launch = this.detectCli(provider, this.discoverCli());
    const registry = this;
    const adapter = launch ? this.cliAdapter(provider, launch) : {
      id: provider, async *stream() {
        registry.checkCliConfig(provider);
        throw new Error(provider + ": no available CLI launcher");
      },
    };
    return { adapter, engine: adapter.id };
  }

  warm(input: WarmSessionInput, onlyIfMissing = false): void {
    if (!this.pool) return;
    const { provider, model, effort } = this.turnSelection(input);
    if (provider === this.options.modelProvider?.id || provider === "gemini") return;
    const cli = provider === "auto" && !this.options.gateway ? this.firstAvailableCli()
      : isBuiltinCliAgentId(provider) ? { id: provider, launch: this.detectCli(provider, this.discoverCli()) } : undefined;
    if (!cli?.launch) return;
    const engine = cliEngine(cli);
    if (engine === "gemini" || this.currentCliConfigError(engine)) return;
    this.pool.warm(input.chatId, this.sessionSpec(cli.id, cli.launch, model, effort, input, "user"), onlyIfMissing);
  }

  closeChat(chatId: string): void { this.pool?.closeChat(chatId, this.botId); }
  closeAll(): void { this.pool?.closeAll(); }

  private currentCliConfigError(engine: BuiltinCliAgentId): Error | undefined {
    this.refreshModelSettings();
    return engine === "claude" || engine === "claude-carbon" ? this.modelConfigError : undefined;
  }

  private checkCliConfig(engine: BuiltinCliAgentId): void {
    const error = this.currentCliConfigError(engine);
    if (error) throw error;
  }

  private cliOptions(engine: BuiltinCliAgentId, launch: ResolvedCliLaunch, turnKind?: TurnKind): ClaudeStreamJsonOptions & CliPermissions {
    const env = launch.envOverrides ? { ...this.cliEnv, ...launch.envOverrides } : this.cliEnv;
    return {
      botId: this.botId, cwd: this.options.cwd, secrets: this.options.secrets, providerId: engine,
      mcpConfigPath: this.options.mcpConfigPath, ...this.cliPermissions,
      permissionMode: effectivePermissionMode(this.botId, turnKind, engine, this.cliPermissions.permissionMode),
      env: engine === "claude-carbon" ? carbonEnv(env, this.botId) : env,
    };
  }

  private sessionSpec(id: BuiltinCliAgentId, launch: ResolvedCliLaunch, model: string, effort: ModelEffort,
    { frozenPrefix, prefixHash, contextEpoch, scopeRepo }: Pick<WarmSessionInput, "frozenPrefix" | "prefixHash" | "contextEpoch" | "scopeRepo">,
    turnKind?: TurnKind): PersistentSessionSpec {
    const engine = cliEngine({ id, launch });
    const options = this.cliOptions(engine, launch, turnKind);
    const base = {
      ...options, binary: launch.command, argvPrefix: launch.argvPrefix, launchSignature: launch.launchSignature,
      key: JSON.stringify([id, contextEpoch ?? 1, scopeRepo ?? null]), model, effort, prefixHash,
      permissionScopeHash: computePermissionScopeHash(options, this.options.botDescriptor),
      mcpConfigHash: computeMcpConfigHash(this.options.mcpConfigPath),
    };
    const formatInput = (req: ModelStreamRequest, first: boolean) => first ? buildClaudePromptBody(req) : buildFollowUpPromptBody(req);
    if (engine === "codex") return { kind: "codex-app-server", provider: engine, ...base, frozenPrefix, formatInput };
    if (engine === "agy") return {
      kind: "ndjson", provider: engine, ...base,
      args: ["--input-format", "stream-json", ...agyStreamArgs(model, effort)], createParser: () => agyJsonParser(options.secrets),
      formatInput: (req, first) => agyStreamJsonInput((first ? req.frozenPrefix + "\n\n" : "") + formatInput(req, first)),
    };
    const mode = options.permissionMode;
    return { kind: "ndjson", provider: engine, ...base,
      ...(mode !== "none" ? { approval: {
        mode, timeoutMs: this.approvalTimeoutMs, enabled: () => this.allowsInteractiveApproval(mode),
      } } : {}),
      args: claudeStreamArgs(model, frozenPrefix, options, effort), createParser: () => streamJsonParser(engine, options.secrets),
      formatInput: (req, first) => streamJsonInput(formatInput(req, first)) };
  }

  private cliAdapter(id: BuiltinCliAgentId, launch: ResolvedCliLaunch): ModelProvider {
    const engine = cliEngine({ id, launch });
    const options = (turnKind?: TurnKind) => {
      this.checkCliConfig(engine);
      return { ...this.cliOptions(engine, launch, turnKind), launch: { ...launch, envOverrides: undefined } };
    };
    if (engine === "gemini") return new GeminiStreamJsonModelProvider(options());
    const pool = this.pool;
    const registry = this;
    if (pool && id !== "gemini") return {
      id: engine, persistentSession: true, async *stream(request: PersistentStreamRequest, signal) {
        signal?.throwIfAborted();
        registry.checkCliConfig(engine);
        const turnKind = request.botContext?.botId === registry.botId ? request.botContext.turnKind : undefined;
        const spec = registry.sessionSpec(id, launch, request.model ?? "", request.effort ?? "", request, turnKind);
        yield* pool.stream(request.chatId, spec, request, signal);
      },
    };
    if (engine === "codex") return new CodexExecJsonModelProvider(options());
    if (engine === "agy") return new AgyStreamJsonModelProvider(options());
    return {
      id: engine, async *stream(request: PersistentStreamRequest, signal) {
        signal?.throwIfAborted();
        // A selected adapter can sit in the queue while its authorization changes.
        const turnKind = request.botContext?.botId === registry.botId ? request.botContext.turnKind : undefined;
        yield* new ClaudeStreamJsonModelProvider(options(turnKind)).stream(request, signal);
      },
    };
  }
}

export interface CreateProviderRegistryOptions {
  readonly botId?: string;
  readonly botDescriptor?: BotDescriptor;
  readonly toolAuthorizer?: ToolAuthorizer;
  readonly db?: Database;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly mcpConfigPath?: string;
  readonly memoryService?: MemoryMcpService;
  readonly controlPlane?: ControlPlane;
  readonly fetchImpl?: typeof fetch;
  readonly modelProvider?: ModelProvider;
  readonly persistent?: boolean;
  readonly sessionIdleMs?: number;
  readonly maxSessions?: number;
}

export function createProviderRegistry(config: BotConfig, options?: CreateProviderRegistryOptions): ProviderRegistry {
  const rawEnv = options?.env ?? process.env;
  const botId = options?.botId ?? options?.botDescriptor?.botId ?? config.botId;
  const secrets = collectRuntimeSecrets(config, rawEnv);
  const env = botId === "main"
    ? (config.bot.model.env ? { ...rawEnv, ...config.bot.model.env } : rawEnv)
    : botCliEnvironment(config, rawEnv);
  const cwd = options?.cwd ?? config.home ?? config.botDir;
  return new ProviderRegistry(resolveModelConfig(config.bot.model, rawEnv, botId), {
    ...options, botId, env, cwd, secrets, gateway: resolveGatewayConfig(config.bot.gateway, rawEnv, botId),
    botAgents: config.bot.agents, allowShellLauncher: config.bot.allow_shell_launcher ?? (botId === "main"),
    modelConfigPath: join(config.botDir, "bot.toml"),
    mcpConfigPath: options?.mcpConfigPath ?? join(config.botDir, ".mcp.json"),
    toolContext: {
      botId, botDir: config.botDir, cwd, secrets,
      memoryService: options?.memoryService, controlPlane: options?.controlPlane,
      botDescriptor: options?.botDescriptor, toolAuthorizer: options?.toolAuthorizer, db: options?.db,
    },
  });
}
