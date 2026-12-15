import type { Database } from "bun:sqlite";
import {
  ModelProviderIdSchema, ModelSelectionPatchSchema, ModelSelectionSchema, normalizeProviderId,
  type ModelSelection, type ModelSelectionPatch,
} from "../core/config.ts";
import {
  ModelEffortSchema, normalizeEffortInput, resolveEffectiveEffort, type EffectiveEffort, type ModelEffort,
} from "../core/model-effort.ts";
import type { ChatEventRecord, EndpointFile } from "./contracts.ts";
import type { ModelCatalog, ModelCatalogProvider, ProviderRegistry } from "./model-providers.ts";
import { applyModelSelection } from "./routes/model-routes.ts";

type DisplaySelection = Omit<ModelSelection, "provider"> & { readonly provider: string };
type TurnOverride = Readonly<{ provider: string; model?: string; effort?: ModelEffort }>;

export const TUI_MODEL_HELP = [
  "  /model             Show the current agent, model and effort",
  "  /agent <id>        Switch agents and restore its saved model",
  "  /effort <level>    Set reasoning effort (or default)",
].join("\n");

const MODEL_USAGE = [
  "/model agent <id>  或  /agent <id>",
  "/model model <name|default>  或  /model set <name|default>",
  "/model effort <low|medium|high|xhigh|max|default>  或  /effort <level|default>",
  "/model reset",
  "/model <agent> [model] [effort]",
] as const;

export function parseActiveModel(raw: unknown, defaultEffort: ModelEffort = ""): ModelSelection | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { provider, model, effort } = raw as Record<string, unknown>;
  const parsed = ModelSelectionSchema.safeParse({
    provider: typeof provider === "string" ? normalizeProviderId(provider.trim()) : provider,
    model: typeof model === "string" ? model.trim() : undefined,
    effort: effort === undefined ? defaultEffort : effort,
  });
  return parsed.success ? parsed.data : null;
}

export function connectTuiEvents(
  endpoint: EndpointFile, Socket: typeof WebSocket, chatId: string, cursor: number,
  onEvent: (event: ChatEventRecord) => void, onModelSync: (active: ModelSelection, chatId: string) => void,
) {
  const { promise: ready, resolve: settle } = Promise.withResolvers<boolean>();
  const { promise: closed, resolve: disconnected } = Promise.withResolvers<void>();
  let socket: WebSocket | undefined;
  let authenticated = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const isOpen = () => authenticated && socket?.readyState === 1;
  const close = () => {
    clearTimeout(timer);
    clearInterval(heartbeat);
    settle(false);
    disconnected();
    const previous = socket;
    socket = undefined;
    authenticated = false;
    previous?.close();
  };
  const timer = setTimeout(close, 1_500);
  const send = (frame: Readonly<Record<string, unknown>>) => {
    if (socket?.readyState !== 1) return false;
    try { socket.send(JSON.stringify(frame)); return true; } catch { close(); return false; }
  };
  try {
    socket = new Socket("ws://127.0.0.1:" + endpoint.port + "/v1/ws");
    socket.addEventListener("open", () => send({ type: "auth", token: endpoint.token, chat_id: chatId, after_seq: cursor }));
    socket.addEventListener("message", ({ data }) => {
      if (!socket || typeof data !== "string") return;
      let frame: (ChatEventRecord & { type?: string; active_model?: unknown }) | null;
      try { frame = JSON.parse(data); } catch { return; }
      if (frame?.type === "auth_ok" || (frame?.type === "subscribed" && authenticated)) {
        const synced = parseActiveModel(frame.active_model);
        if (synced) onModelSync(synced, frame.chat_id);
        if (frame.type === "auth_ok" && !authenticated) {
          authenticated = true;
          clearTimeout(timer);
          heartbeat = setInterval(() => send({ type: "ping" }), 30_000);
          heartbeat.unref?.();
          settle(true);
        }
      } else if (frame?.type === "event" && authenticated) onEvent(frame);
      else if (frame?.type === "error" && !authenticated) close();
    });
    socket.addEventListener("error", close);
    socket.addEventListener("close", close);
  } catch { close(); }
  return { ready, closed, isOpen, send, close };
}

export function engineLabel({ provider, model, effort }: DisplaySelection): string {
  return [provider, model, effort].filter(Boolean).join(" · ");
}

function formatLaunch(entry: ModelCatalogProvider | undefined): string {
  return [entry?.launch_source, entry?.display_target].filter(Boolean).join(" → ");
}

function formatEffortNote(effective: EffectiveEffort | undefined): string {
  return effective?.note ? "（" + effective.note + "）" : "";
}

export function formatModelCatalog(catalog: ModelCatalog, active: DisplaySelection = catalog.active): string {
  const matchesCatalog = active.provider === catalog.active.provider && active.model === catalog.active.model
    && active.effort === catalog.active.effort;
  const provider = ModelProviderIdSchema.safeParse(active.provider);
  const effective = matchesCatalog && catalog.effective_effort ? catalog.effective_effort
    : provider.success ? resolveEffectiveEffort(provider.data, active.effort) : undefined;
  const launch = formatLaunch(catalog.providers.find(({ id }) => id === active.provider));
  const extras = catalog.herdr_unintegrated ?? [];
  const agents = catalog.providers.map((entry) => {
    const status = entry.installed ? "ready" : entry.id === "gateway" ? "未配置" : "未安装";
    return "  " + [
      entry.id + " [" + status + "] " + entry.label, formatLaunch(entry), entry.models.join(", "),
      "推理强度 " + (entry.supported_efforts?.join(", ") || "仅默认"),
    ].filter(Boolean).join(" · ");
  });
  return [
    "Agent " + active.provider + (launch ? " · " + launch : ""),
    "Model " + (active.model || "引擎默认"),
    "Effort " + (active.effort || "引擎默认") + (effective ? " · 生效 " + (effective.applied || "引擎默认") : "")
      + formatEffortNote(effective),
    "可用智能体", ...agents,
    ...(extras.length ? ["Herdr 已配置，暂未接入", ...extras.map(({ key, name, source, installed }) =>
      "  " + key + " [" + (installed ? "ready" : "未安装") + "] " + name + " · " + source)] : []),
    "用法", ...MODEL_USAGE.map((line) => "  " + line),
  ].join("\n");
}

function agentPatch(arg: string): Required<Pick<ModelSelectionPatch, "provider">> {
  const provider = ModelProviderIdSchema.safeParse(normalizeProviderId(arg));
  if (!provider.success) throw new Error("Usage: " + MODEL_USAGE[0] + ". Run /model for available agents.");
  return { provider: provider.data };
}

function effortPatch(arg: string): ModelSelectionPatch {
  const effort = arg ? normalizeEffortInput(arg) : null;
  if (effort === null) throw new Error("Usage: " + MODEL_USAGE[2]);
  return { effort };
}

function modelPatch(arg: string): ModelSelectionPatch {
  const [, command = "", value = ""] = /^(\S+)(?:\s+(.+))?$/su.exec(arg) ?? [];
  switch (command) {
    case "agent": return agentPatch(value);
    case "effort": return effortPatch(value);
    case "model":
    case "set":
      if (!value) throw new Error("Usage: " + MODEL_USAGE[1]);
      return { model: value === "default" || value === "-" ? "" : value };
    case "reset":
      if (value) throw new Error("Usage: " + MODEL_USAGE[3]);
      return { provider: "auto", model: "", effort: "" };
    default: {
      const { provider } = agentPatch(command);
      const [model, effort, rest] = value.split(/\s+/u, 3);
      const level = rest === undefined ? ModelEffortSchema.safeParse(effort) : undefined;
      return level?.success ? { provider, model, effort: level.data } : { provider, model: value };
    }
  }
}

export function createTuiModelState(initial: ModelSelection, options: { readonly provider?: string; readonly model?: string }) {
  const provider = options.provider?.trim();
  let explicit: TurnOverride | undefined = provider
    ? { provider: normalizeProviderId(provider), model: options.model?.trim() || undefined } : undefined;
  let active = initial;
  let notice: ModelSelection | undefined;
  const sync = (next: ModelSelection) => { active = next; notice = undefined; };
  return {
    current: (): DisplaySelection => explicit
      ? { provider: explicit.provider, model: explicit.model ?? "", effort: explicit.effort ?? active.effort } : active,
    sync,
    selected(next: ModelSelection) { explicit = undefined; sync(next); },
    receiveNotice(payload: unknown) {
      const selection = parseActiveModel(payload, active.effort);
      if (!selection) return;
      active = selection;
      if (explicit) explicit = selection;
      else notice = selection;
    },
    turnOverride: () => explicit ?? notice,
    consumeNotice(used: TurnOverride | undefined) { if (notice === used) notice = undefined; },
  };
}

interface TuiModelCommandDeps {
  readonly db: Database;
  readonly botId: string;
  readonly botDir: string;
  readonly registry: Pick<ProviderRegistry, "catalog" | "select">;
  readonly state: ReturnType<typeof createTuiModelState>;
  readonly getChatId: () => string;
  readonly getDaemon: () => Promise<{ api<T>(path: string, timeoutMs: number, body?: unknown): Promise<T> } | undefined>;
  readonly onUsedDaemon: () => void;
}

export function createTuiModelCommands(deps: TuiModelCommandDeps) {
  const { db, botId, botDir, registry, state } = deps;
  const scope = botId === "main" ? {} : { bot_id: botId };
  const apply = async (input: ModelSelectionPatch): Promise<string> => {
    const patch = ModelSelectionPatchSchema.parse(input);
    const daemon = await deps.getDaemon();
    const chatId = deps.getChatId();
    if (daemon) {
      const result = await daemon.api<{ ok?: boolean; active?: unknown; effective_effort?: EffectiveEffort }>(
        "/v1/models/select", 5_000, { patch, source_chat_id: chatId, ...scope },
      );
      const active = parseActiveModel(result?.active);
      if (result?.ok !== true || !active) throw new Error("Invalid botd model selection response");
      deps.onUsedDaemon();
      registry.select(active);
      state.selected(active);
      return "已切换引擎为 " + engineLabel(active) + formatEffortNote(result.effective_effort);
    }
    const { active } = applyModelSelection(db, botDir, registry, patch, ({ provider, model, effort }) => {
      if (provider !== "deterministic") {
        db.run("UPDATE bot_thread_sessions SET provider = ?, model = ?, effort = ?, updated_at = ? WHERE chat_id = ? AND bot_id = ?",
          provider, model, effort, Date.now(), chatId, botId);
      }
    });
    state.selected(active);
    return "已切换引擎为 " + engineLabel(active) + formatEffortNote(registry.catalog().effective_effort);
  };
  return {
    "/model": async (arg: string) => {
      if (arg) return apply(modelPatch(arg));
      const daemon = await deps.getDaemon();
      const path = botId === "main" ? "/v1/models" : "/v1/models?bot_id=" + encodeURIComponent(botId);
      const catalog = daemon ? await daemon.api<ModelCatalog>(path, 5_000) : registry.catalog();
      const active = parseActiveModel(catalog?.active);
      if (!active || !Array.isArray(catalog.providers)) throw new Error("Invalid model catalog response");
      if (daemon) deps.onUsedDaemon();
      state.sync(active);
      return formatModelCatalog({ ...catalog, active }, state.current());
    },
    "/agent": (arg: string) => apply(agentPatch(arg)),
    "/effort": (arg: string) => apply(effortPatch(arg)),
  } as const;
}
