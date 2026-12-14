import { div, svg } from "gpui-kit";
import { Button, h_flex } from "gpui-base";
import { layout, panes, run, settings, shared, terminals, window } from "herdr";
import { connectionDotColor, threadDotColor } from "./cards.js";
import {
  CONNECTION_STATE_KEY, bumpThreadOpSeq, clearChatTombstone, clearThreadMetaModelCache,
  closeChatInWorkspace, closeThreadOnDaemon, findLayoutNode, indexBoardChats, isBotModeActive,
  isChatTombstoned, isHomeChatId, markChatTombstone, patchThreadMeta, readSharedModelConfig,
  readThreadMetaMap, readThreadOpSeq, readWorkspaceState, resolveThreadRuntime,
  showBotLauncher, switchToSpaceMode,
} from "./workspace-state.js";

const TAB_HEIGHT = 35;

export function renderBotTabsView(view, ws, activeSpace, t, handlers) {
  const conn = typeof shared(CONNECTION_STATE_KEY) === "string" ? shared(CONNECTION_STATE_KEY) : view.connectionState;
  const liveTerms = terminals();
  const metaMap = readThreadMetaMap();
  const boardChats = indexBoardChats(view.boardData);
  const sharedModel = readSharedModelConfig();
  const runtimes = {};
  for (const chat of ws.openChats) {
    runtimes[chat.chatId] = resolveThreadRuntime(chat.chatId, liveTerms, metaMap, boardChats, sharedModel);
  }
  const activeRuntime = runtimes[ws.activeChatId] ?? resolveThreadRuntime(ws.activeChatId, liveTerms, metaMap, boardChats, sharedModel);

  return renderBotTabsBar(
    {
      openChats: ws.openChats,
      activeChatId: ws.activeChatId,
      connectionState: conn,
      runtimes,
      activeRuntime,
      inspectorOpen: isInspectorOpen(),
      activeSpaceName: activeSpace?.name ?? "",
    },
    view.tabScroll,
    t,
    handlers,
  );
}

export function reconcileBotTabsMount(view, cx) {
  if (window()?.visible === false) return;
  if (!isBotModeActive()) {
    view.lastTabsBotMode = false;
    return;
  }
  if (!view.lastTabsBotMode) {
    view.lastTabsBotMode = true;
    view.refreshBoard(cx);
    view.refreshModels(cx);
  }
  const ws = readWorkspaceState();
  const rt = resolveThreadRuntime(ws.activeChatId, terminals(), readThreadMetaMap(), indexBoardChats(view.boardData), readSharedModelConfig());
  const curLayout = layout();
  const mainStack = findLayoutNode(curLayout, "main-stack");
  const botTerm = findLayoutNode(curLayout, "bot-term");
  if (rt.isLive && rt.terminalId) {
    if (mainStack?.active !== "bot-term" || botTerm?.content?.terminal !== rt.terminalId) {
      view.mountAndFocus(ws.activeChatId, rt.terminalId, cx, mainStack?.active !== "bot-term");
      cx.notify();
    }
  } else if (mainStack?.active === "bot-term") {
    showBotLauncher();
    cx.notify();
  }
}

export function performThreadClose(view, chatId, mode, cx) {
  if (!chatId || (mode === "archive" && isHomeChatId(chatId))) return;
  const archivePolicy = isHomeChatId(chatId) ? "never" : (mode === "archive" ? "always" : "if_empty");
  const myOpSeq = bumpThreadOpSeq(chatId, { starting: false, stopped: true, terminalId: null, status: "stopped", error: null });
  if (archivePolicy === "always") markChatTombstone(chatId);
  if (view.hoveredChatId === chatId) view.hoveredChatId = null;
  const prev = readWorkspaceState();
  if (prev.openChats.some((c) => c.chatId === chatId)) {
    const next = closeChatInWorkspace(chatId);
    if (next.emptied) {
      if (isBotModeActive()) switchToSpaceMode();
    } else if (prev.activeChatId === chatId && isBotModeActive()) {
      view.activateThread(view.activeChatEntry(next), { autoLaunch: false }, cx);
    }
  }
  cx.notify();
  cx.spawn(async (taskCx) => {
    const res = await closeThreadOnDaemon(view.endpoint, chatId, archivePolicy);
    if (res.ep) view.endpoint = res.ep;
    if (res.ok) {
      if (res.data?.archived && readThreadOpSeq(chatId) === myOpSeq) markChatTombstone(chatId);
    } else if (readThreadOpSeq(chatId) === myOpSeq) {
      if (archivePolicy === "always") clearChatTombstone(chatId);
      patchThreadMeta(chatId, { stopped: false, status: "failed", error: res.error || "关闭对话失败" });
    }
    run("bot-chat.refresh_board");
    taskCx.notify();
  });
}

export function stopThreadView(view, chatId, cx) {
  const target = chatId || readWorkspaceState().activeChatId;
  const stopSeq = bumpThreadOpSeq(target, { starting: false, stopped: true, terminalId: null, status: "stopped", error: null });
  if (isBotModeActive() && readWorkspaceState().activeChatId === target) showBotLauncher();
  cx.notify();
  cx.spawn(async (taskCx) => {
    const res = await closeThreadOnDaemon(view.endpoint, target, "never");
    if (res.ep) view.endpoint = res.ep;
    if (!res.ok && readThreadOpSeq(target) === stopSeq) {
      patchThreadMeta(target, { stopped: false, error: res.error || "停止终端失败" });
    }
    run("bot-chat.refresh_board");
    taskCx.notify();
  });
}

export function restartThreadView(view, chatId, cx, fallbackEntry) {
  const ws = readWorkspaceState();
  const target = chatId || ws.activeChatId;
  const entry = ws.openChats.find((c) => c.chatId === target) ?? fallbackEntry
    ?? { chatId: target, title: isHomeChatId(target) ? "Home Chat" : target, botId: "main" };
  clearThreadMetaModelCache();
  const restartSeq = bumpThreadOpSeq(target, { starting: true, stopped: false, terminalId: null, error: null });
  if (isBotModeActive() && ws.activeChatId === target) showBotLauncher();
  cx.notify();
  cx.spawn(async (taskCx) => {
    const stopRes = await closeThreadOnDaemon(view.endpoint, target, "never");
    if (stopRes.ep) view.endpoint = stopRes.ep;
    if (readThreadOpSeq(target) !== restartSeq || isChatTombstoned(target)) return;
    patchThreadMeta(target, { starting: false, terminalId: null });
    view.activateThread(entry, { autoLaunch: true, forceOpen: true, resume: true }, taskCx);
  });
}

export function isInspectorOpen() {
  const root = layout();
  const panel = findLayoutNode(root, "panel");
  const body = findLayoutNode(root, "panel-body");
  return Boolean(panel && !panel.hidden && body?.active === "bot-inspector");
}

export function toggleInspector() {
  if (isInspectorOpen()) {
    run("layout.hide", { id: "panel" });
    return;
  }
  run("layout.select", { stack: "panel-body", child: "bot-inspector" });
  run("layout.show", { id: "panel" });
}

export function openWorkerTerminal(terminal) {
  if (!terminal) return;
  const hit = (panes() ?? []).find((p) => p.terminal === terminal);
  if (hit?.pane) {
    switchToSpaceMode();
    if (hit.tab) run("tab.select", { id: hit.tab });
    run("pane.focus", { terminal });
  } else {
    run("terminal.peek", { terminal });
  }
}

function tabButton(id, glyph, tip, active, t, onClick) {
  return h_flex()
    .id(id).h(28).px(9).gap(5).flex_none().items_center().justify_center().rounded(7)
    .bg(active ? t.selected : t.chrome)
    .text_size(12).font_medium()
    .text_color(active ? t.foreground : t.muted)
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .cursor_pointer().tooltip(tip)
    .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
    .on_click((_ev, cx) => onClick(cx))
    .child(glyph);
}

function showSidebarFromTopBar() {
  run("layout.show", { id: "sidebar" });
  run("layout.hide", { id: "sheet-left-margin" });
}

export function renderBotTabsBar(state, scrollHandle, t, handlers) {
  const root = layout();
  const sidebar = findLayoutNode(root, "sidebar");
  const w = window();
  const zoom = Number(settings()?.zoom) > 0 ? Number(settings().zoom) : 1;

  const leftMargin = findLayoutNode(root, "sheet-left-margin");
  if (leftMargin && Boolean(leftMargin.hidden) === Boolean(sidebar?.hidden)) {
    run(sidebar?.hidden ? "layout.show" : "layout.hide", { id: "sheet-left-margin" });
  }

  const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
    ? Math.max(0, (root.traffic_lights[0] + 64) / zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
    : 0;
  const leftPad = Math.max(11, lightsPadding);
  const openChats = Array.isArray(state.openChats) ? state.openChats : [];
  const activeChatId = state.activeChatId ?? "default";
  const runtimes = state.runtimes ?? {};
  const activeRuntime = state.activeRuntime ?? { isLive: false, status: "stopped" };
  const spaceLabel = state.activeSpaceName ? `返回 ${state.activeSpaceName}` : "返回 Worktree";
  const stop = (_ev, cx) => cx.stop_propagation();

  const renderTab = (chat) => {
    const active = chat.chatId === activeChatId;
    const rt = runtimes[chat.chatId] ?? { status: "stopped", isLive: false };
    const dotColor = rt.isLive || rt.status === "starting" || rt.status === "failed"
      ? threadDotColor(rt.status, rt.isLive, t)
      : active
        ? connectionDotColor(state.connectionState, t)
        : t.dim;
    const label = chat.title || (chat.chatId === "default" ? "Home Chat" : chat.chatId);
    const provBadge = rt.provider ? String(rt.provider) : "";

    return h_flex()
      .id(`bot-tab-slot-${chat.chatId}`)
      .h(TAB_HEIGHT).items_end().flex_none().mr(2)
      .child(
        h_flex()
          .id(`bot-tab-${chat.chatId}`)
          .h(TAB_HEIGHT).px(12).gap(6).rounded_t(9).items_center().flex_none()
          .text_size(12.5)
          .bg(active ? t.surface : t.chrome)
          .text_color(active ? t.foreground : t.muted)
          .when(active, (el) => el.font_medium())
          .when(!active, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .cursor_pointer().tooltip(rt.terminalId ? `${label} (${rt.terminalId} · ${rt.status})` : label)
          .on_mouse_down("left", stop)
          .on_mouse_down("middle", (_ev, cx) => {
            cx.stop_propagation();
            handlers.onCloseChat(chat.chatId, cx);
          })
          .on_mouse_down("right", (_ev, cx) => {
            cx.stop_propagation();
            handlers.onOpenTabMenu({
              source: "tab",
              chatId: chat.chatId,
              title: label,
              botId: chat.botId || "main",
              scopeRepo: chat.scopeRepo ?? null,
              isHome: isHomeChatId(chat.chatId, chat.botId),
              isLive: rt.isLive,
            });
          })
          .on_click((_ev, cx) => handlers.onSelectChat(chat, cx))
          .child(div().w(6).h(6).rounded_full().flex_none().bg(dotColor))
          .child(div().min_w(0).max_w(168).truncate().child(label))
          .when(Boolean(provBadge && active), (el) =>
            el.child(div().px(4).py(1).rounded(4).bg(t.raised).text_size(9.5).text_color(t.dim).child(provBadge)),
          )
          .child(
            h_flex()
              .id(`bot-tab-close-${chat.chatId}`)
              .size(18).flex_none().items_center().justify_center().rounded(4)
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .cursor_pointer().tooltip("关闭标签页")
              .on_mouse_down("left", stop)
              .on_click((_ev, cx) => {
                cx.stop_propagation();
                handlers.onCloseChat(chat.chatId, cx);
              })
              .child(svg("mods/pane/close.svg").size(11)),
          ),
      );
  };

  return h_flex()
    .id("bot-tab-row")
    .size_full().min_w(0).bg(t.chrome).pl(leftPad).pr(12)
    .when(Boolean(sidebar?.hidden), (el) =>
      el.child(
        h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center().mr(4).child(
          Button.new("bot-tabs-restore-sidebar")
            .size(28).flex_none().flex().items_center().justify_center().rounded(6)
            .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip("Show sidebar")
            .on_mouse_down("left", stop)
            .on_click(() => showSidebarFromTopBar())
            .child(svg("mods/workspace-chrome/sidebar.svg").size(15)),
        ),
      ),
    )
    .child(
      div().relative().flex_initial().min_w(0).h_full().child(
        h_flex()
          .id("bot-tab-scroll").h_full().items_end().overflow_x_scroll()
          .when(Boolean(scrollHandle), (el) => el.track_scroll(scrollHandle))
          .children(openChats.map(renderTab)),
      ),
    )
    .child(
      h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center().ml(2).child(
        h_flex()
          .id("bot-tab-new").size(26).flex_none().items_center().justify_center().rounded(6)
          .text_size(15).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .cursor_pointer().tooltip("New Bot Thread")
          .on_mouse_down("left", stop)
          .on_click((_ev, cx) => handlers.onNewChat(cx))
          .child("+"),
      ),
    )
    .child(div().flex_1())
    .child(
      h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center().gap(6)
        .when(Boolean(activeRuntime.isLive), (el) =>
          el.child(tabButton("bot-tabs-restart", "↻ 重启", "重启当前 Bot 终端会话", false, t, handlers.onRestartActive))
            .child(tabButton("bot-tabs-stop", "■ 停止", "停止当前 Bot 终端进程并切回启动页", false, t, handlers.onStopActive)),
        )
        .when(!activeRuntime.isLive && activeRuntime.status !== "starting", (el) =>
          el.child(tabButton("bot-tabs-start", "▶ 启动", "启动或续接当前线程真终端", false, t, handlers.onStartActive)),
        )
        .child(
          h_flex()
            .id("bot-tabs-back-space").h(26).px(10).gap(5).flex_none().items_center().rounded(7)
            .bg(t.raised).border(1).border_color(t.border)
            .text_size(11.5).font_medium().text_color(t.foreground)
            .hover((s) => s.bg(t.selected).border_color(t.accent).text_color(t.accent))
            .cursor_pointer().tooltip("切回 Worktree 终端视图")
            .on_mouse_down("left", stop)
            .on_click((_ev, cx) => handlers.onBackToSpace(cx))
            .child(div().text_color(t.accent).child("←"))
            .child(div().max_w(150).truncate().child(spaceLabel)),
        )
        .child(tabButton("bot-tabs-board", "◫ Board", "Toggle Bot Inspector board", state.inspectorOpen, t, handlers.onToggleInspector))
        .when(Boolean(w?.buttons), (el) =>
          el.child(
            h_flex().ml(8).gap(6).flex_none()
              .child(tabButton("bot-win-min", "–", "Minimize", false, t, () => run("window.minimize")))
              .child(tabButton("bot-win-max", "□", "Maximize", false, t, () => run("window.maximize")))
              .child(tabButton("bot-win-close", "×", "Close", false, t, () => run("window.close"))),
          ),
        ),
    );
}
