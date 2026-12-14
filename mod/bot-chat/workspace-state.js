import { home, layout, openOverlay, readTextFile, run, setShared, shared } from "herdr";
import {
  DEFAULT_CHAT, DEFAULT_MODEL_PROVIDERS, buildThreadMenuItems, collectSpaceProjects as collectProjects,
  findLayoutNode, findLiveBotTerminal, formatProviderModel, indexBoardChats,
  isHomeChatId, isLiveTerminal, normalizeModelConfig, normalizeWorkspaceState, pickDefaultModelForProvider,
} from "./cards.js";

export {
  DEFAULT_CHAT, DEFAULT_MODEL_PROVIDERS, buildThreadMenuItems, findLayoutNode, findLiveBotTerminal,
  formatProviderModel, indexBoardChats, isHomeChatId, isLiveTerminal,
  normalizeModelConfig, normalizeWorkspaceState, pickDefaultModelForProvider,
};
export const collectSpaceProjects = (spaceList, paneList) => collectProjects(spaceList, paneList, home());
export const WORKSPACE_KEY = "bot.workspace";
export const ACTIVE_CHAT_KEY = "bot.active_chat";
export const CONNECTION_STATE_KEY = "bot.connection_state";
export const THREAD_META_KEY = "bot.thread_meta";
export const MODEL_CONFIG_KEY = "bot.model_config";
export const PROVIDER_MODELS_KEY = "bot.provider_models";
export const CLOSED_CHATS_KEY = "bot.closed_chats";
export const MENU_ACTION_KEY = "bot.menu_action";
export const CLOSED_TOMBSTONE_TTL_MS = 10 * 60 * 1000;
export const BOT_STACK_NODES = new Set(["bot-term", "bot-launcher", "bot-main"]);

export const readWorkspaceState = () => normalizeWorkspaceState(shared(WORKSPACE_KEY), shared(ACTIVE_CHAT_KEY));

export function writeWorkspaceState(state) {
  const norm = normalizeWorkspaceState(state);
  setShared(WORKSPACE_KEY, norm);
  setShared(ACTIVE_CHAT_KEY, norm.activeChatId);
  return norm;
}

export function readThreadMetaMap() {
  const raw = shared(THREAD_META_KEY);
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

export function patchThreadMeta(chatId, patch) {
  if (!chatId) return readThreadMetaMap();
  const cur = readThreadMetaMap();
  const prev = cur[chatId] && typeof cur[chatId] === "object" ? cur[chatId] : {};
  const nextEntry = { ...prev, ...patch, updatedAt: Date.now() };
  const nextMap = { ...cur, [chatId]: nextEntry };
  setShared(THREAD_META_KEY, nextMap);
  return nextMap;
}

export function isBotModeActive(rootLayout) {
  const stack = findLayoutNode(rootLayout ?? layout(), "main-stack");
  return stack && typeof stack.active === "string"
    ? BOT_STACK_NODES.has(stack.active)
    : readWorkspaceState().mode === "bot";
}

export function showBotLauncher() {
  const cur = layout();
  const workTop = findLayoutNode(cur, "work-top");
  const mainStack = findLayoutNode(cur, "main-stack");
  if (workTop && workTop.active !== "bot-tabs") run("layout.select", { stack: "work-top", child: "bot-tabs" });
  if (mainStack && mainStack.active !== "bot-launcher") run("layout.select", { stack: "main-stack", child: "bot-launcher" });
}

export function mountBotTerminal(terminalId, options = {}) {
  const addr = typeof terminalId === "string" ? terminalId.trim() : "";
  if (!addr) {
    showBotLauncher();
    return false;
  }
  const cur = layout();
  if (!cur || typeof cur !== "object") return false;
  const existing = findLayoutNode(cur, "bot-term");
  if (!existing || existing.content?.terminal !== addr) {
    const cloned = JSON.parse(JSON.stringify(cur));
    const mainStack = findLayoutNode(cloned, "main-stack");
    const workTop = findLayoutNode(cloned, "work-top");
    if (!mainStack || !Array.isArray(mainStack.children)) return false;
    const block = { id: "bot-term", type: "block", content: { terminal: addr } };
    const idx = mainStack.children.findIndex((c) => c.id === "bot-term");
    mainStack.children = idx === -1
      ? [...mainStack.children, block]
      : mainStack.children.map((c, i) => (i === idx ? block : c));
    mainStack.active = "bot-term";
    if (workTop) workTop.active = "bot-tabs";
    run("layout.set", { layout: cloned });
  } else {
    const workTop = findLayoutNode(cur, "work-top");
    const mainStack = findLayoutNode(cur, "main-stack");
    if (workTop?.active !== "bot-tabs") run("layout.select", { stack: "work-top", child: "bot-tabs" });
    if (mainStack?.active !== "bot-term") run("layout.select", { stack: "main-stack", child: "bot-term" });
  }
  if (options.focus !== false) run("pane.focus", { terminal: addr });
  return true;
}

export function switchToSpaceMode() {
  const cur = readWorkspaceState();
  if (cur.mode !== "space") writeWorkspaceState({ ...cur, mode: "space" });
  const root = layout();
  const workTop = findLayoutNode(root, "work-top");
  const mainStack = findLayoutNode(root, "main-stack");
  if (!root || workTop?.active !== "tabs") run("layout.select", { stack: "work-top", child: "tabs" });
  if (!root || mainStack?.active !== "main") run("layout.select", { stack: "main-stack", child: "main" });
}

export function upsertChatInWorkspace(input) {
  const chatId = typeof input?.chatId === "string" && input.chatId.trim() ? input.chatId.trim() : "default";
  const incomingTitle = typeof input?.title === "string" ? input.title.trim() : "";
  const cur = readWorkspaceState();
  const idx = cur.openChats.findIndex((c) => c.chatId === chatId);
  const openChats = idx !== -1
    ? cur.openChats.map((c, i) => (i !== idx ? c : {
        ...c,
        title: incomingTitle && incomingTitle !== chatId ? incomingTitle : (c.title || incomingTitle || chatId),
        ...(input?.botId ? { botId: input.botId } : {}),
        ...(input?.scopeRepo ? { scopeRepo: input.scopeRepo } : {}),
      }))
    : [
        ...cur.openChats,
        {
          chatId,
          title: incomingTitle || (chatId === "default" ? "Home Chat" : chatId),
          botId: input?.botId || "main",
          ...(input?.scopeRepo ? { scopeRepo: input.scopeRepo } : {}),
        },
      ];
  const focusSeq = Math.max(Date.now(), (cur.focusSeq || 0) + 1);
  return writeWorkspaceState({ mode: "bot", activeChatId: chatId, openChats, focusSeq });
}

export function createNewChatEntry(botId = "main", scopeRepo = null) {
  const chatId = botId && botId !== "main" ? `${botId}:chat-${Date.now()}` : `chat-${Date.now()}`;
  return upsertChatInWorkspace({ chatId, title: "New Thread", botId, ...(scopeRepo ? { scopeRepo } : {}) });
}

export function closeChatInWorkspace(chatId) {
  const cur = readWorkspaceState();
  const idx = cur.openChats.findIndex((c) => c.chatId === chatId);
  if (idx === -1) return { ...cur, emptied: false };
  const remaining = cur.openChats.filter((c) => c.chatId !== chatId);
  const focusSeq = Math.max(Date.now(), (cur.focusSeq || 0) + 1);
  if (remaining.length === 0) {
    return { ...writeWorkspaceState({ mode: "space", activeChatId: DEFAULT_CHAT.chatId, openChats: [{ ...DEFAULT_CHAT }], focusSeq }), emptied: true };
  }
  const activeChatId = cur.activeChatId === chatId
    ? remaining[Math.max(0, Math.min(idx - 1, remaining.length - 1))].chatId
    : cur.activeChatId;
  return { ...writeWorkspaceState({ mode: cur.mode, activeChatId, openChats: remaining, focusSeq }), emptied: false };
}

export function readClosedChatsMap() {
  const raw = shared(CLOSED_CHATS_KEY);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const cutoff = Date.now() - CLOSED_TOMBSTONE_TTL_MS;
  const fresh = {};
  for (const [id, entry] of Object.entries(raw)) {
    const ts = typeof entry?.closedAt === "number" ? entry.closedAt : 0;
    if (ts > cutoff) fresh[id] = { closedAt: ts };
  }
  return fresh;
}

export const isChatTombstoned = (chatId) => Boolean(chatId && readClosedChatsMap()[chatId]);

export function markChatTombstone(chatId) {
  if (!chatId || isHomeChatId(chatId)) return;
  const next = { ...readClosedChatsMap(), [chatId]: { closedAt: Date.now() } };
  setShared(CLOSED_CHATS_KEY, next);
}

export function clearChatTombstone(chatId) {
  if (!chatId) return;
  const cur = readClosedChatsMap();
  if (!(chatId in cur)) return;
  const { [chatId]: _drop, ...rest } = cur;
  setShared(CLOSED_CHATS_KEY, rest);
}

export function readThreadOpSeq(chatId) {
  const raw = readThreadMetaMap()[chatId]?.opSeq;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
}

export function bumpThreadOpSeq(chatId, patch = {}) {
  const opSeq = readThreadOpSeq(chatId) + 1;
  patchThreadMeta(chatId, { ...patch, opSeq });
  return opSeq;
}

export function pruneExpiredClosedChats() {
  const raw = shared(CLOSED_CHATS_KEY);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const fresh = readClosedChatsMap();
  if (Object.keys(fresh).length !== Object.keys(raw).length) setShared(CLOSED_CHATS_KEY, fresh);
}

export function dispatchThreadMenuAction(action, menuProps) {
  const prev = shared(MENU_ACTION_KEY);
  const seq = Math.max(Date.now(), (typeof prev?.seq === "number" ? prev.seq : 0) + 1);
  setShared(MENU_ACTION_KEY, {
    seq,
    action,
    chatId: menuProps?.chatId || "default",
    title: menuProps?.title || "",
    botId: menuProps?.botId || "main",
    scopeRepo: menuProps?.scopeRepo ?? null,
  });
  run("bot-chat.menu_action");
}

export function openThreadMenuOverlay(menuProps) {
  const items = buildThreadMenuItems(menuProps);
  const sepCount = items.filter((item) => item.separated).length;
  const height = Math.max(44, items.length * 30 + sepCount * 9 + 12);
  openOverlay({ mod: "bot-chat", kind: "popup", width: 204, height, props: { role: "menu", ...menuProps } });
}

export function resolveThreadRuntime(chatId, liveTerminals, metaMap, boardChatsMap, sharedModelState) {
  const meta = metaMap?.[chatId] ?? null;
  const board = boardChatsMap instanceof Map ? (boardChatsMap.get(chatId) ?? null) : null;
  const stopHold = Boolean(meta?.stopped && !meta?.starting && Date.now() - (meta.updatedAt || 0) < 5000);
  const liveTerm = stopHold ? null : findLiveBotTerminal(chatId, liveTerminals, meta, board);
  const sharedModel = sharedModelState ?? readSharedModelConfig();
  let provider = null;
  let model = null;
  if (sharedModel.loaded && sharedModel.config?.active?.provider) {
    provider = sharedModel.config.active.provider;
    model = sharedModel.config.active.model || "";
  } else if (typeof board?.provider === "string" && board.provider.trim()) {
    provider = board.provider.trim();
    model = typeof board.model === "string" ? board.model.trim() : "";
  } else if (typeof meta?.provider === "string" && meta.provider.trim()) {
    provider = meta.provider.trim();
    model = typeof meta.model === "string" ? meta.model.trim() : "";
  }
  const graceActive = Boolean(!stopHold && meta?.terminalId && meta?.mountedAt && Date.now() - meta.mountedAt < 4000 && !meta?.stopped);
  const terminalId = liveTerm?.address || (graceActive ? meta.terminalId : null);
  const rawStatus = typeof liveTerm?.status === "string" ? liveTerm.status : (typeof liveTerm?.status?.state === "string" ? liveTerm.status.state : "");
  let status = "stopped";
  if (meta?.starting) status = "starting";
  else if (stopHold) status = "stopped";
  else if (liveTerm) status = rawStatus || "idle";
  else if (graceActive) status = "starting";
  else if (meta?.error || board?.term_status === "failed") status = "failed";
  return {
    chatId,
    terminalId,
    isLive: Boolean(liveTerm || graceActive),
    status,
    provider,
    model,
    sessionId: meta?.sessionId || null,
    error: meta?.error || null,
    hasHistory: Boolean(meta?.sessionId || board?.updated_at || board?.terminal_id || chatId === "default"),
  };
}

export function syncWorkspaceTitlesFromBoard(boardData) {
  pruneExpiredClosedChats();
  const byChat = indexBoardChats(boardData);
  if (byChat.size === 0) return;
  const cur = readWorkspaceState();
  let changed = false;
  const openChats = cur.openChats.map((c) => {
    const info = byChat.get(c.chatId);
    const fresh = info?.title;
    if (fresh && fresh !== c.title && fresh !== c.chatId) {
      changed = true;
      return { ...c, title: fresh };
    }
    return c;
  });
  if (changed) writeWorkspaceState({ ...cur, openChats });
}

export function readProviderModelsMap() {
  const raw = shared(PROVIDER_MODELS_KEY);
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

export function rememberProviderModel(provider, model) {
  const p = typeof provider === "string" ? provider.trim() : "";
  const m = typeof model === "string" ? model.trim() : "";
  if (!p || !m) return;
  const cur = readProviderModelsMap();
  if (cur[p] === m) return;
  setShared(PROVIDER_MODELS_KEY, { ...cur, [p]: m });
}

export function clearThreadMetaModelCache() {
  const cur = readThreadMetaMap();
  let changed = false;
  const next = {};
  for (const [id, entry] of Object.entries(cur)) {
    if (entry && typeof entry === "object" && ("provider" in entry || "model" in entry)) {
      const { provider: _p, model: _m, ...rest } = entry;
      next[id] = rest;
      changed = true;
    } else {
      next[id] = entry;
    }
  }
  if (changed) setShared(THREAD_META_KEY, next);
}

export function readSharedModelConfig() {
  const raw = shared(MODEL_CONFIG_KEY);
  const loaded = Boolean(raw && typeof raw === "object" && raw.loaded === true);
  const selectSeq = typeof raw?.selectSeq === "number" && Number.isFinite(raw.selectSeq) ? raw.selectSeq : 0;
  return { loaded, selectSeq, config: normalizeModelConfig(raw) };
}

export function readModelSelectSeq() {
  return readSharedModelConfig().selectSeq;
}

export function beginModelSelectMutation() {
  const cur = readSharedModelConfig();
  const nextSeq = cur.selectSeq + 1;
  setShared(MODEL_CONFIG_KEY, { ...cur.config, loaded: cur.loaded, selectSeq: nextSeq, updatedAt: Date.now() });
  return nextSeq;
}

export function writeSharedModelConfig(raw, opts = {}) {
  const cur = readSharedModelConfig();
  const norm = normalizeModelConfig(raw);
  const hasIncomingProviders = Array.isArray(raw?.providers) && raw.providers.length > 0;
  const providers = hasIncomingProviders ? norm.providers : cur.config.providers;
  if (opts.source === "select") {
    const seq = typeof opts.selectSeq === "number" ? opts.selectSeq : cur.selectSeq;
    if (seq < cur.selectSeq) return cur;
    const next = { active: norm.active, providers, loaded: true, selectSeq: seq, updatedAt: Date.now() };
    setShared(MODEL_CONFIG_KEY, next);
    rememberProviderModel(norm.active.provider, norm.active.model);
    clearThreadMetaModelCache();
    return { loaded: true, selectSeq: seq, config: { active: next.active, providers: next.providers } };
  }
  const expectedSeq = typeof opts.expectedSeq === "number" ? opts.expectedSeq : cur.selectSeq;
  const staleFetch = cur.selectSeq > expectedSeq;
  const active = staleFetch ? cur.config.active : norm.active;
  const activeChanged = !staleFetch && cur.loaded
    && (cur.config.active.provider !== active.provider || cur.config.active.model !== active.model);
  const next = { active, providers, loaded: true, selectSeq: cur.selectSeq, updatedAt: Date.now() };
  setShared(MODEL_CONFIG_KEY, next);
  if (!staleFetch) rememberProviderModel(active.provider, active.model);
  if (activeChanged) clearThreadMetaModelCache();
  return { loaded: true, selectSeq: cur.selectSeq, config: { active: next.active, providers: next.providers } };
}

export async function loadBotEndpoint() {
  const raw = await readTextFile(`${home()}/.local/state/herdr-bot/endpoint.json`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.port === "number" && typeof parsed.token === "string" ? parsed : null;
  } catch {
    return null;
  }
}

async function requestBotJson(endpoint, method, path, body) {
  const attempt = async (ep) => {
    const res = await fetch(`http://127.0.0.1:${ep.port}${path}`, {
      method,
      headers: { Authorization: `Bearer ${ep.token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, ok: res.ok, data: await res.json().catch(() => null), ep };
  };
  const ep = endpoint ?? (await loadBotEndpoint());
  if (!ep) return { ok: false, ep: null, data: null, error: "herdr-botd 未启动" };
  let firstErr = null;
  let firstRes = null;
  try {
    const first = await attempt(ep);
    if (first.ok || first.status === 400 || first.status === 409) {
      return { ok: first.ok, ep, data: first.data, error: first.ok ? null : (first.data?.message || first.data?.error || `HTTP ${first.status}`) };
    }
    firstRes = { ok: false, ep, data: first.data, error: first.data?.message || first.data?.error || `HTTP ${first.status}` };
  } catch {
    firstErr = "herdr-botd 离线或端口不可达";
  }
  const fresh = await loadBotEndpoint();
  if (!fresh) return firstRes ?? { ok: false, ep: null, data: null, error: "herdr-botd 连接失败" };
  if (firstRes && fresh.port === ep.port && fresh.token === ep.token) return firstRes;
  try {
    const second = await attempt(fresh);
    return { ok: second.ok, ep: fresh, data: second.data, error: second.ok ? null : (second.data?.message || second.data?.error || `HTTP ${second.status}`) };
  } catch {
    return firstRes ?? { ok: false, ep: null, data: null, error: firstErr || "herdr-botd 离线或端口不可达" };
  }
}

export const fetchOrcaBoard = (ep, limit = 5) => requestBotJson(ep, "GET", `/v1/orca/board?closed_limit=${limit}`);
export const postOrcaItemAction = (ep, itemId, action, choice) =>
  requestBotJson(ep, "POST", "/v1/orca/items/action", { item_id: itemId, action, ...(choice !== undefined ? { choice } : {}) });
export const postWorkerKeep = (ep, terminalId, workId) =>
  requestBotJson(ep, "POST", "/v1/worker/keep", { terminal_id: terminalId, ...(workId ? { work_id: workId } : {}) });
export const fetchModels = (ep) => requestBotJson(ep, "GET", "/v1/models");
export const postSelectModel = (ep, provider, model) => requestBotJson(ep, "POST", "/v1/models/select", { provider, model });
export const openThreadTerminal = (ep, payload) => requestBotJson(ep, "POST", "/v1/threads/open", payload);
export const stopThreadTerminal = (ep, chatId) => requestBotJson(ep, "POST", "/v1/threads/stop", { chat_id: chatId });
export const closeThreadOnDaemon = (ep, chatId, archive = "always") =>
  requestBotJson(ep, "POST", "/v1/threads/close", { chat_id: chatId, archive });
export const syncProjectsToDaemon = (ep, projects) => requestBotJson(ep, "POST", "/v1/projects/sync", { projects });
