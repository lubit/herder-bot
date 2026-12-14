import { View } from "gpui-kit";
import { v_flex, ScrollHandle } from "gpui-base";
import {
  checking, closeOverlay, nextCommand, panes, props, run, setShared, shared, spaces, terminals, theme, window,
} from "herdr";
import {
  renderBotTabsView, isInspectorOpen, performThreadClose, reconcileBotTabsMount,
  restartThreadView, stopThreadView, toggleInspector,
} from "./bot-tabs.js";
import { renderThreadContextMenu } from "./cards.js";
import { renderInspectorBoard } from "./inspector-board.js";
import { renderLauncherPanel } from "./launcher-view.js";
import { renderSidebarView } from "./sidebar-tree.js";
import {
  CONNECTION_STATE_KEY, MENU_ACTION_KEY, beginModelSelectMutation, bumpThreadOpSeq,
  clearChatTombstone, closeThreadOnDaemon, collectSpaceProjects, createNewChatEntry,
  dispatchThreadMenuAction, fetchModels, fetchOrcaBoard, indexBoardChats, isBotModeActive,
  isChatTombstoned, isHomeChatId, mountBotTerminal, openThreadMenuOverlay,
  openThreadTerminal, patchThreadMeta, postOrcaItemAction, postSelectModel, postWorkerKeep,
  readModelSelectSeq, readProviderModelsMap, readSharedModelConfig, readThreadMetaMap,
  readThreadOpSeq, readWorkspaceState, resolveThreadRuntime, showBotLauncher,
  switchToSpaceMode, syncProjectsToDaemon, syncWorkspaceTitlesFromBoard,
  upsertChatInWorkspace, writeSharedModelConfig,
} from "./workspace-state.js";

export default class BotChatView extends View {
  init(_props, cx) {
    const opts = props() ?? {};
    this.role = opts.role === "menu" ? "menu"
      : opts.role === "sidebar" || opts.sidebar === true ? "sidebar"
      : opts.role === "inspector" || opts.role === "detail" ? "inspector"
      : opts.role === "tabs" ? "tabs" : "launcher";
    this.overlayId = typeof opts.overlay === "string" && opts.overlay ? opts.overlay : null;
    if (this.role === "menu") {
      Object.assign(this, { menuProps: opts, menuAt: 0, focusHandle: cx.focus_handle() });
      this.focusHandle.focus();
      return;
    }

    this.size = this.role === "sidebar" ? { width: 276, height: 260 } : { width: 420, height: 640 };
    const prevMenuSeq = shared(MENU_ACTION_KEY)?.seq;
    Object.assign(this, {
      connectionState: "disconnected", endpoint: null, boardData: null, pendingSelect: null,
      expandedBots: {}, hoveredChatId: null, inspectorTab: "home", closedLimit: 5, actionNote: "",
      lastSyncedProjectsJson: "", lastObservedSpaceId: null, lastObservedBotMode: false,
      lastTabsBotMode: false, lastMenuSeq: typeof prevMenuSeq === "number" ? prevMenuSeq : 0,
      focusHandle: cx.focus_handle(),
    });

    if (this.role === "tabs") this.tabScroll = ScrollHandle.new();
    if (checking()) { this.connectionState = "checking"; return; }

    cx.spawn(async (taskCx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "focus" && this.role === "sidebar") {
          this.refreshBoard(taskCx);
          this.activateThread(this.activeChatEntry(readWorkspaceState()), { autoLaunch: true, resume: true }, taskCx);
        } else if (cmd === "new_thread" && this.role === "sidebar") {
          this.handleCreateNewThread(taskCx);
        } else if (cmd === "close_thread" && this.role === "sidebar") {
          if (isBotModeActive()) this.handleCloseTab(readWorkspaceState().activeChatId, taskCx);
        } else if (cmd === "menu_action" && this.role === "sidebar") {
          this.handleMenuAction(taskCx);
        } else if (cmd === "refresh_board") {
          this.refreshBoard(taskCx);
        }
        taskCx.notify();
      }
    });

    this.refreshBoard(cx);
    if (this.role === "launcher") this.refreshModels(cx);

    if (this.role === "sidebar") {
      cx.timer.every(500, (tCx) => this.observeSpaceSwitch(tCx));
      cx.timer.every(5000, (tCx) => {
        if (window()?.visible === false) return;
        this.refreshBoard(tCx);
        this.maybeSyncProjects(tCx);
      });
    } else if (this.role === "tabs") {
      cx.timer.after(100, (tCx) => reconcileBotTabsMount(this, tCx));
      cx.timer.every(1200, (tCx) => reconcileBotTabsMount(this, tCx));
      cx.timer.every(6000, (tCx) => { if (window()?.visible !== false && isBotModeActive()) this.refreshBoard(tCx); });
    } else {
      cx.timer.every(5000, (tCx) => { if (window()?.visible !== false) this.refreshBoard(tCx); });
    }
  }

  async close() {
    this.tabScroll?.release();
    this.focusHandle?.release();
  }

  setConnectionState(next) {
    this.connectionState = next;
    if (this.role === "sidebar" && shared(CONNECTION_STATE_KEY) !== next) setShared(CONNECTION_STATE_KEY, next);
  }

  handleSizeChange(next, sizeCx) {
    if (this.size && Math.abs(this.size.width - next.width) < 2 && Math.abs(this.size.height - next.height) < 2) return;
    this.size = { width: next.width, height: next.height };
    sizeCx.notify();
  }

  observeSpaceSwitch(cx) {
    const botMode = isBotModeActive();
    const activeSpace = (spaces() ?? []).find((s) => s.active) ?? null;
    if (this.lastObservedBotMode && botMode && activeSpace?.id && this.lastObservedSpaceId && activeSpace.id !== this.lastObservedSpaceId) {
      switchToSpaceMode();
      cx.notify();
    }
    this.lastObservedSpaceId = activeSpace?.id ?? null;
    this.lastObservedBotMode = isBotModeActive();
  }

  mountAndFocus(chatId, termId, cx, focus = true) {
    mountBotTerminal(termId, { focus });
    if (!focus) return;
    cx.timer.after(80, () => {
      if (isBotModeActive() && readWorkspaceState().activeChatId === chatId) run("pane.focus", { terminal: termId });
    });
  }

  maybeSyncProjects(cx) {
    const projects = collectSpaceProjects(spaces(), panes());
    const serialized = JSON.stringify(projects);
    if (serialized === this.lastSyncedProjectsJson) return;
    cx.spawn(async () => {
      const res = await syncProjectsToDaemon(this.endpoint, projects);
      if (res.ep) this.endpoint = res.ep;
      if (res.ok) this.lastSyncedProjectsJson = serialized;
    });
  }

  refreshBoard(cx) {
    const expectedSeq = readModelSelectSeq();
    cx.spawn(async (taskCx) => {
      const { ep, ok, data } = await fetchOrcaBoard(this.endpoint, this.closedLimit);
      if (ep) this.endpoint = ep;
      if (ok && data?.ok) {
        this.boardData = data;
        if (data.model_config) writeSharedModelConfig(data.model_config, { source: "fetch", expectedSeq });
        if (this.role === "sidebar") {
          syncWorkspaceTitlesFromBoard(data);
          this.maybeSyncProjects(taskCx);
        }
        this.setConnectionState("connected");
      } else {
        this.setConnectionState("disconnected");
      }
      taskCx.notify();
    });
  }

  refreshModels(cx) {
    const expectedSeq = readModelSelectSeq();
    cx.spawn(async (taskCx) => {
      const { ep, ok, data } = await fetchModels(this.endpoint);
      if (ep) this.endpoint = ep;
      if (ok && data?.ok) writeSharedModelConfig(data, { source: "fetch", expectedSeq });
      taskCx.notify();
    });
  }

  selectProviderModel(provider, model, cx) {
    const selectSeq = beginModelSelectMutation();
    writeSharedModelConfig({ ...readSharedModelConfig().config, active: { provider, model } }, { source: "select", selectSeq });
    cx.notify();
    const task = (async () => {
      const res = await postSelectModel(this.endpoint, provider, model);
      if (res.ep) this.endpoint = res.ep;
      if (res.ok && res.data?.active) {
        writeSharedModelConfig({ ...readSharedModelConfig().config, active: res.data.active }, { source: "select", selectSeq });
        run("bot-chat.refresh_board");
        return true;
      }
      return false;
    })();
    this.pendingSelect = task;
    cx.spawn(async (taskCx) => {
      try {
        if (!(await task) && selectSeq === readModelSelectSeq()) this.refreshModels(taskCx);
      } finally {
        if (this.pendingSelect === task) this.pendingSelect = null;
        taskCx.notify();
      }
    });
  }

  activeChatEntry(ws) {
    return ws.openChats.find((c) => c.chatId === ws.activeChatId) ?? { chatId: ws.activeChatId, title: "Home Chat", botId: "main" };
  }

  handleMenuAction(cx) {
    const act = shared(MENU_ACTION_KEY);
    if (!act || typeof act.seq !== "number" || act.seq <= this.lastMenuSeq) return;
    this.lastMenuSeq = act.seq;
    const chatId = act.chatId || "default";
    const entry = {
      chatId,
      title: act.title || (isHomeChatId(chatId, act.botId) ? "Home Chat" : chatId),
      botId: act.botId || "main",
      ...(act.scopeRepo ? { scopeRepo: act.scopeRepo } : {}),
    };
    if (act.action === "open") this.activateThread(entry, { autoLaunch: true, resume: true }, cx);
    else if (act.action === "stop") this.handleStopChat(chatId, cx);
    else if (act.action === "restart") this.handleRestartChat(chatId, cx, entry);
    else if (act.action === "close_tab") this.handleCloseTab(chatId, cx);
    else if (act.action === "archive") this.handleArchiveThread(chatId, cx);
  }

  activateThread(entry, opts, cx) {
    const chatId = entry?.chatId || "default";
    clearChatTombstone(chatId);
    const ws = upsertChatInWorkspace(entry);
    if (this.overlayId) closeOverlay(this.overlayId);
    const metaMap = readThreadMetaMap();
    const rt = resolveThreadRuntime(chatId, terminals(), metaMap, indexBoardChats(this.boardData), readSharedModelConfig());

    if (!opts?.forceOpen && rt.isLive && rt.terminalId) {
      this.mountAndFocus(chatId, rt.terminalId, cx, true);
      this.refreshBoard(cx);
      cx.notify();
      return;
    }

    showBotLauncher();
    if (opts?.autoLaunch === false) { cx.notify(); return; }
    const existingMeta = metaMap[chatId];
    if (existingMeta?.starting && Date.now() - (existingMeta.updatedAt || 0) < 12000) { cx.notify(); return; }

    const activeSpace = (spaces() ?? []).find((s) => s.active && !s.machine) ?? null;
    const chatEntry = ws.openChats.find((c) => c.chatId === chatId);
    const scopeRepo = entry?.scopeRepo || chatEntry?.scopeRepo || activeSpace?.name || undefined;

    this.maybeSyncProjects(cx);
    const myOpSeq = bumpThreadOpSeq(chatId, { starting: true, stopped: false, error: null });
    cx.notify();

    const stillValid = () => readThreadOpSeq(chatId) === myOpSeq
      && !isChatTombstoned(chatId)
      && readWorkspaceState().openChats.some((c) => c.chatId === chatId);

    cx.spawn(async (taskCx) => {
      if (this.pendingSelect) await this.pendingSelect.catch(() => undefined);
      if (!stillValid()) return;
      const sm = readSharedModelConfig();
      const explicitPayload = opts?.explicitModel && sm.loaded
        ? { provider: sm.config.active.provider, ...(sm.config.active.model ? { model: sm.config.active.model } : {}) }
        : {};
      const res = await openThreadTerminal(this.endpoint, {
        chat_id: chatId, bot_id: entry?.botId || chatEntry?.botId || "main", ...explicitPayload,
        title: entry?.title || chatEntry?.title || (chatId === "default" ? "Home Chat" : chatId),
        ...(scopeRepo ? { scope_repo: scopeRepo } : {}), resume: opts?.resume !== false,
      });
      if (res.ep) this.endpoint = res.ep;
      if (!stillValid()) {
        const inOpen = readWorkspaceState().openChats.some((c) => c.chatId === chatId);
        const tomb = isChatTombstoned(chatId);
        if ((tomb || !inOpen || readThreadMetaMap()[chatId]?.stopped) && res.ok && res.data?.terminal_id) {
          const policy = isHomeChatId(chatId) ? "never" : (tomb ? "always" : (inOpen ? "never" : "if_empty"));
          await closeThreadOnDaemon(res.ep ?? this.endpoint, chatId, policy);
          run("bot-chat.refresh_board");
        }
        taskCx.notify();
        return;
      }
      if (res.ok && res.data?.terminal_id) {
        const termId = String(res.data.terminal_id);
        patchThreadMeta(chatId, {
          starting: false, stopped: false, error: null, terminalId: termId,
          ...(res.data.provider ? { provider: res.data.provider, model: res.data.model ?? "" } : {}),
          sessionId: res.data.session_id || null, status: "running", mountedAt: Date.now(),
        });
        this.setConnectionState("connected");
        const latest = readWorkspaceState();
        if (latest.mode === "bot" && latest.activeChatId === chatId) this.mountAndFocus(chatId, termId, taskCx, true);
        run("bot-chat.refresh_board");
      } else {
        patchThreadMeta(chatId, { starting: false, status: "failed", error: res.error || "无法启动 Bot CLI 终端" });
        if (!res.ep) this.setConnectionState("disconnected");
        const latest = readWorkspaceState();
        if (latest.mode === "bot" && latest.activeChatId === chatId) showBotLauncher();
      }
      taskCx.notify();
    });
  }

  handleCreateNewThread(cx) {
    const activeSpace = (spaces() ?? []).find((s) => s.active && !s.machine) ?? null;
    const ws = createNewChatEntry("main", activeSpace?.name ?? null);
    this.activateThread(this.activeChatEntry(ws), { autoLaunch: true, resume: false }, cx);
  }

  handleCloseTab(chatId, cx) { performThreadClose(this, chatId, "tab", cx); }
  handleArchiveThread(chatId, cx) { performThreadClose(this, chatId, "archive", cx); }
  handleStopChat(chatId, cx) { stopThreadView(this, chatId, cx); }
  handleRestartChat(chatId, cx, fallbackEntry) { restartThreadView(this, chatId, cx, fallbackEntry); }

  handleBoardItemAction(itemId, action, cx, choice) {
    cx.spawn(async (taskCx) => {
      const { ok, ep, error } = await postOrcaItemAction(this.endpoint, itemId, action, choice);
      if (ep) this.endpoint = ep;
      this.actionNote = ok ? `已执行: ${action}` : (error || "操作失败");
      if (ok) this.refreshBoard(taskCx);
      taskCx.notify();
    });
  }

  handleWorkerKeep(card, cx) {
    const termId = String(card.terminal_id ?? card.terminal ?? "");
    if (!termId) return;
    cx.spawn(async (taskCx) => {
      const { ok, ep } = await postWorkerKeep(this.endpoint, termId, card.id);
      if (ep) this.endpoint = ep;
      this.actionNote = ok ? `已保留终端 ${termId}` : "Keep 同步失败";
      this.refreshBoard(taskCx);
      taskCx.notify();
    });
  }

  render() {
    const t = theme();
    if (this.role === "menu") {
      return renderThreadContextMenu(this, t, {
        onCancel: () => { if (this.overlayId) closeOverlay(this.overlayId); },
        onMove: (idx, mCx) => { this.menuAt = idx; mCx.notify(); },
        onPick: (action) => { dispatchThreadMenuAction(action, this.menuProps); if (this.overlayId) closeOverlay(this.overlayId); },
      });
    }
    const root = v_flex().id("bot-chat-root").size_full().min_h(0).track_focus(this.focusHandle)
      .on_size_change((next, sizeCx) => this.handleSizeChange(next, sizeCx));
    const ws = readWorkspaceState();
    const botMode = isBotModeActive();
    const activeSpace = (spaces() ?? []).find((s) => s.active) ?? null;

    if (this.role === "tabs") {
      return root.bg(t.chrome).child(renderBotTabsView(this, ws, activeSpace, t, {
        onSelectChat: (chat, eCx) => this.activateThread(chat, { autoLaunch: true, resume: true }, eCx),
        onCloseChat: (chatId, eCx) => this.handleCloseTab(chatId, eCx),
        onOpenTabMenu: (menuProps) => openThreadMenuOverlay(menuProps),
        onNewChat: (eCx) => this.handleCreateNewThread(eCx),
        onStartActive: (eCx) => this.activateThread(this.activeChatEntry(ws), { autoLaunch: true, forceOpen: true, resume: true }, eCx),
        onStopActive: (eCx) => this.handleStopChat(ws.activeChatId, eCx),
        onRestartActive: (eCx) => this.handleRestartChat(ws.activeChatId, eCx),
        onBackToSpace: () => switchToSpaceMode(),
        onToggleInspector: () => toggleInspector(),
      }));
    }

    if (this.role === "sidebar") {
      return root.bg(t.chrome).child(renderSidebarView(this, ws, botMode, t, {
        onOpenPalette: () => run("app.palette"),
        onNewThreadTab: (eCx) => this.handleCreateNewThread(eCx),
        onOpenThread: (entry, eCx) => this.activateThread(entry, { autoLaunch: true, resume: true }, eCx),
        onArchiveThread: (chatId, eCx) => this.handleArchiveThread(chatId, eCx),
        onOpenMenu: (menuProps) => openThreadMenuOverlay(menuProps),
      }));
    }

    if (this.role === "inspector") {
      return root.bg(t.background).child(renderInspectorBoard(
        { connectionState: this.connectionState, boardData: this.boardData, inspectorTab: this.inspectorTab, actionNote: this.actionNote },
        t,
        {
          onSelectTab: (tab, eCx) => { this.inspectorTab = tab; this.actionNote = ""; eCx.notify(); },
          onClose: () => run("layout.hide", { id: "panel" }),
          onRefresh: (eCx) => { this.actionNote = ""; this.refreshBoard(eCx); },
          onItemAction: (itemId, action, eCx, choice) => this.handleBoardItemAction(itemId, action, eCx, choice),
          onWorkerKeep: (card, eCx) => this.handleWorkerKeep(card, eCx),
          onShowMoreClosed: (eCx) => { this.closedLimit += 25; this.refreshBoard(eCx); },
        },
      ));
    }

    const activeChat = this.activeChatEntry(ws);
    const sharedModel = readSharedModelConfig();
    const runtime = resolveThreadRuntime(ws.activeChatId, terminals(), readThreadMetaMap(), indexBoardChats(this.boardData), sharedModel);
    const conn = typeof shared(CONNECTION_STATE_KEY) === "string" ? shared(CONNECTION_STATE_KEY) : this.connectionState;
    return root.bg(t.surface).child(renderLauncherPanel(
      {
        connectionState: conn, threadTitle: activeChat.title, activeSpace, inspectorOpen: isInspectorOpen(),
        boardData: this.boardData, modelConfigState: sharedModel, providerModels: readProviderModelsMap(), runtime,
      },
      t,
      {
        onToggleBoard: () => toggleInspector(),
        onNewThread: (eCx) => this.handleCreateNewThread(eCx),
        onRefresh: (eCx) => { this.refreshBoard(eCx); this.refreshModels(eCx); },
        onSelectProviderModel: (prov, mod, eCx) => this.selectProviderModel(prov, mod, eCx),
        onLaunch: ({ resume, explicitModel }, eCx) =>
          this.activateThread(activeChat, { autoLaunch: true, forceOpen: true, resume, explicitModel }, eCx),
      },
    ));
  }
}
