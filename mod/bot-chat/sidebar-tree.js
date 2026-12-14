import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { keys, layout, run, terminals, window } from "herdr";
import { connectionDotColor, formatPaletteShortcut, formatRelativeTime, threadDotColor } from "./cards.js";
import {
  findLayoutNode, indexBoardChats, isHomeChatId, isLiveTerminal, readClosedChatsMap,
  readSharedModelConfig, readThreadMetaMap, resolveThreadRuntime,
} from "./workspace-state.js";
import { isInspectorOpen, openWorkerTerminal, toggleInspector } from "./bot-tabs.js";

export function renderSidebarView(view, ws, botMode, t, handlers) {
  const win = window();
  const mac = win?.platform === "macos";
  const sidebarWidth = findLayoutNode(layout(), "sidebar")?.size?.px ?? view.size?.width ?? 276;
  if ((view.size?.width > 0 && view.size.width < 160) || sidebarWidth < 160) {
    return renderSidebarNarrowRail(
      { connectionState: view.connectionState, boardData: view.boardData, inspectorOpen: isInspectorOpen() },
      t,
      {
        onExpandSidebar: () => run("layout.resize", { id: "sidebar", px: 276 }),
        onNewThreadTab: (cx) => handlers.onNewThreadTab(cx),
      },
    );
  }
  const paletteKeys = keys().find((k) => k.section === "global" && k.action === "app.palette")?.keys;
  return renderSidebarTree(
    {
      connectionState: view.connectionState,
      boardData: view.boardData,
      boardChats: indexBoardChats(view.boardData),
      threadMeta: readThreadMetaMap(),
      closedChats: readClosedChatsMap(),
      sharedModel: readSharedModelConfig(),
      expandedBots: view.expandedBots,
      hoveredChatId: view.hoveredChatId,
      activeChatId: ws.activeChatId,
      workMode: botMode ? "bot" : "space",
      terminals: terminals(),
      inspectorOpen: isInspectorOpen(),
      showTopSearch: mac && !win?.fullscreen,
      sidebarWidth,
      searchHint: formatPaletteShortcut(paletteKeys, mac),
    },
    t,
    {
      onOpenPalette: handlers.onOpenPalette,
      onToggleInspector: () => toggleInspector(),
      onToggleBotExpand: (botId, eCx) => {
        view.expandedBots = { ...view.expandedBots, [botId]: view.expandedBots[botId] === false };
        eCx.notify();
      },
      onHoverThread: (over, chatId, eCx) => {
        const next = over ? chatId : (view.hoveredChatId === chatId ? null : view.hoveredChatId);
        if (view.hoveredChatId !== next) { view.hoveredChatId = next; eCx.notify(); }
      },
      onNewThreadTab: (eCx) => handlers.onNewThreadTab(eCx),
      onOpenThread: (entry, eCx) => handlers.onOpenThread(entry, eCx),
      onArchiveThread: (chatId, eCx) => handlers.onArchiveThread(chatId, eCx),
      onOpenMenu: (menuProps) => handlers.onOpenMenu(menuProps),
      onOpenWorker: (term) => openWorkerTerminal(term),
    },
  );
}

function isLiveWorkerTerminal(term, botId) {
  if (!isLiveTerminal(term)) return false;
  if (term.labels?.["herdr.bot_chat"]) return false;
  const ownerBot = term.labels?.["herdr.bot"];
  if (ownerBot) return ownerBot === botId;
  if (botId !== "main") return false;
  if (term.labels?.["bot_attempt"] || term.labels?.["herdr.bot_attempt"]) return true;
  const argv = Array.isArray(term.argv) ? term.argv.map((x) => String(x)) : [];
  return argv.some((a) => a.includes("hc-bot-wrap"));
}

function mergeWorkers(botWorkers, liveTerms, botId) {
  const out = [];
  const seen = new Set();
  for (const w of botWorkers ?? []) {
    const addr = w.terminal_id ? String(w.terminal_id) : "";
    if (addr) seen.add(addr);
    out.push({
      id: String(w.work_id ?? addr),
      terminal: addr,
      branch: w.branch ? String(w.branch) : "",
      title: String(w.title || (addr ? `worker-${addr}` : "worker")),
      ts: w.created_at,
      status: String(w.status ?? "working"),
    });
  }
  for (const term of liveTerms ?? []) {
    if (!isLiveWorkerTerminal(term, botId)) continue;
    const addr = String(term.address ?? "");
    if (!addr || seen.has(addr)) continue;
    seen.add(addr);
    out.push({
      id: `live-${addr}`,
      terminal: addr,
      branch: term.branch ? String(term.branch) : "",
      title: String(term.name || `worker · ${addr}`),
      ts: term.since ?? null,
      status: typeof term.status === "string" ? term.status : String(term.status?.state ?? "idle"),
    });
  }
  return out.slice(0, 6);
}

function formatWorkerLabel(w) {
  if (w.branch) return w.terminal ? `${w.branch} · ${w.terminal}` : w.branch;
  return w.title;
}

function headerActionBtn(t, id, glyph, tip, active, onClick) {
  return h_flex()
    .id(id).size(24).flex_none().items_center().justify_center().rounded(7)
    .bg(active ? t.selected : t.chrome)
    .text_size(12.5).text_color(active ? t.accent : t.dim)
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .cursor_pointer().tooltip(tip)
    .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
    .on_click((_ev, cx) => onClick(cx))
    .child(glyph);
}

function botDotColor(bot, connectionState, t) {
  if (bot.needs_you_count > 0) return t.blocked;
  if (bot.working_count > 0) return t.working;
  return connectionDotColor(connectionState, t);
}

export function renderSidebarNarrowRail(state, t, handlers) {
  const bots = Array.isArray(state.boardData?.bots) && state.boardData.bots.length > 0
    ? state.boardData.bots
    : [{ needs_you_count: 0, working_count: 0, badge_count: 0 }];
  const totalNeedsYou = bots.reduce((sum, b) => sum + (b.needs_you_count ?? 0), 0);
  const totalWorking = bots.reduce((sum, b) => sum + (b.working_count ?? 0), 0);
  const totalBadge = totalNeedsYou > 0 ? totalNeedsYou : bots.reduce((sum, b) => sum + (b.badge_count ?? 0), 0);
  const dot = totalNeedsYou > 0 ? t.blocked : totalWorking > 0 ? t.working : connectionDotColor(state.connectionState, t);

  return v_flex()
    .size_full().bg(t.chrome).items_center().justify_center().gap(6).py(6)
    .child(
      h_flex()
        .id("bots-rail-btn").size(30).relative().flex_none().items_center().justify_center().rounded(8)
        .bg(state.inspectorOpen ? t.selected : t.hover)
        .hover((s) => s.bg(t.selected)).cursor_pointer()
        .tooltip(totalNeedsYou > 0 ? `Herdr Bot · ${totalNeedsYou} needs you` : "Herdr Bot · Expand sidebar")
        .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
        .on_click((_ev, cx) => handlers.onExpandSidebar(cx))
        .child(div().w(8).h(8).rounded_full().bg(dot))
        .when(totalBadge > 0, (el) =>
          el.child(
            div().absolute().top(2).right(2).px(3).rounded_full().bg(t.blocked)
              .text_size(9).font_semibold().text_color(t.solid_foreground).child(String(totalBadge)),
          ),
        ),
    )
    .child(
      h_flex()
        .id("bots-rail-new").size(26).flex_none().items_center().justify_center().rounded(7)
        .text_size(14).text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .cursor_pointer().tooltip("New Bot Thread")
        .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
        .on_click((_ev, cx) => handlers.onNewThreadTab(cx))
        .child("+"),
    );
}

function renderBotBranch(bot, state, t, handlers) {
  const botId = String(bot.id ?? "main");
  const dot = botDotColor(bot, state.connectionState, t);
  const expanded = state.expandedBots?.[botId] !== false;
  const homeChatId = String(bot.home_chat?.chat_id || "default");
  const inBotMode = state.workMode === "bot";
  const isHomeActive = inBotMode && state.activeChatId === homeChatId;
  const homeRt = resolveThreadRuntime(homeChatId, state.terminals, state.threadMeta, state.boardChats, state.sharedModel);
  const homeDot = homeRt.isLive || homeRt.status === "starting" || homeRt.status === "failed"
    ? threadDotColor(homeRt.status, homeRt.isLive, t)
    : connectionDotColor(state.connectionState, t);
  const workers = mergeWorkers(bot.home_chat?.workers, state.terminals, botId);
  const closedChats = state.closedChats ?? {};
  const threads = (Array.isArray(bot.threads) ? bot.threads : [])
    .filter((th) => th?.chat_id && !closedChats[th.chat_id])
    .slice(0, 8);
  const homeTime = formatRelativeTime(bot.home_chat?.updated_at);

  const statusText = bot.needs_you_count > 0
    ? `${bot.needs_you_count} needs you`
    : bot.working_count > 0
      ? `${bot.working_count} working`
      : String(bot.summary_line ?? "");
  const statusTextColor = bot.needs_you_count > 0 ? t.blocked : bot.working_count > 0 ? t.working : t.dim;

  return v_flex()
    .w_full().gap(2)
    .child(
      h_flex()
        .id(`bot-node-${botId}`).h(28).flex_none().px(6).gap(6).items_center().justify_between().rounded(7)
        .hover((s) => s.bg(t.hover)).cursor_pointer()
        .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
        .on_click((_ev, cx) => handlers.onToggleBotExpand(botId, cx))
        .child(
          h_flex().items_center().gap(5).min_w(0)
            .child(div().w(12).flex_none().text_size(11).text_color(t.dim).child(expanded ? "▾" : "▸"))
            .child(div().w(7).h(7).rounded_full().flex_none().bg(dot))
            .child(div().min_w(0).truncate().text_size(12.5).font_medium().text_color(t.foreground).child(String(bot.name ?? botId))),
        )
        .child(
          h_flex().items_center().gap(5).flex_none()
            .when(statusText.length > 0, (el) => el.child(div().text_size(10.5).text_color(statusTextColor).child(statusText)))
            .when((bot.badge_count ?? 0) > 0, (el) =>
              el.child(
                div().px(5).py(1).rounded(5)
                  .bg(bot.needs_you_count > 0 ? t.selected : t.hover)
                  .text_size(10).font_semibold()
                  .text_color(bot.needs_you_count > 0 ? t.blocked : t.muted)
                  .child(String(bot.badge_count)),
              ),
            ),
        ),
    )
    .when(expanded, (el) =>
      el.child(
        v_flex()
          .w_full().pl(12).ml(8).gap(2).border_l(1).border_color(t.border)
          .child(
            h_flex()
              .id(`bot-tree-home-${botId}`).h(28).flex_none().px(6).gap(6).items_center().justify_between().rounded(7)
              .bg(isHomeActive ? t.selected : t.chrome)
              .text_color(t.foreground).hover((s) => s.bg(isHomeActive ? t.selected : t.hover)).cursor_pointer()
              .tooltip(homeRt.terminalId ? `${bot.name} · Home Chat (${homeRt.terminalId})` : `Open ${bot.name} · Home Chat`)
              .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
              .on_mouse_down("right", (_ev, cx) => {
                cx.stop_propagation();
                handlers.onOpenMenu({ source: "sidebar", chatId: homeChatId, title: "Home Chat", botId, scopeRepo: null, isHome: true, isLive: homeRt.isLive });
              })
              .on_click((_ev, cx) => handlers.onOpenThread({ chatId: homeChatId, title: "Home Chat", botId, scopeRepo: null }, cx))
              .child(
                h_flex().items_center().gap(6).min_w(0)
                  .child(div().w(6).h(6).rounded_full().flex_none().bg(homeDot))
                  .child(div().min_w(0).truncate().text_size(12.5).child("Home Chat")),
              )
              .child(
                h_flex().items_center().gap(4).flex_none()
                  .when(Boolean(homeRt.provider), (pEl) =>
                    pEl.child(div().px(4).py(1).rounded(4).bg(t.hover).text_size(9.5).text_color(t.dim).child(String(homeRt.provider))),
                  )
                  .when(homeTime.length > 0, (tEl) => tEl.child(div().text_size(10).text_color(t.dim).child(homeTime))),
              ),
          )
          .when(workers.length > 0, (wEl) =>
            wEl.child(
              v_flex()
                .w_full().pl(10).ml(6).gap(1).border_l(1).border_color(t.border)
                .children(
                  workers.map((w) => {
                    const rel = formatRelativeTime(w.ts);
                    const label = formatWorkerLabel(w);
                    return h_flex()
                      .id(`bot-worker-${botId}-${w.id}`).h(24).flex_none().px(6).gap(5).items_center().justify_between().rounded(6)
                      .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
                      .cursor_pointer().tooltip(w.terminal ? `Focus/Peek live worker ${w.terminal}` : label)
                      .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                      .on_click((_ev, cx) => handlers.onOpenWorker(w.terminal, cx))
                      .child(
                        h_flex().items_center().gap(5).min_w(0)
                          .child(div().w(5).h(5).rounded_full().flex_none().bg(w.status === "blocked" ? t.blocked : w.status === "working" ? t.working : t.done))
                          .child(div().min_w(0).truncate().text_size(11.5).child(label)),
                      )
                      .when(rel.length > 0, (rEl) => rEl.child(div().flex_none().text_size(9.5).text_color(t.dim).child(rel)));
                  }),
                ),
            ),
          )
          .children(
            threads.map((th) => {
              const rel = formatRelativeTime(th.updated_at);
              const label = th.scope_repo ? `#${th.scope_repo} · ${th.title}` : th.title;
              const isActive = inBotMode && state.activeChatId === th.chat_id;
              const rt = resolveThreadRuntime(th.chat_id, state.terminals, state.threadMeta, state.boardChats, state.sharedModel);
              const showDot = rt.isLive || rt.status === "starting" || rt.status === "failed"
                || (th.last_turn_status === "running" && !state.threadMeta?.[th.chat_id]?.stopped);
              const dotCol = showDot ? threadDotColor(rt.status === "stopped" ? "working" : rt.status, rt.isLive, t) : t.dim;
              const isHome = isHomeChatId(th.chat_id, botId);
              const isHovered = !isHome && state.hoveredChatId === th.chat_id;
              return h_flex()
                .id(`bot-thread-${botId}-${th.chat_id}`).h(26).flex_none().px(6).gap(6).items_center().justify_between().rounded(7)
                .bg(isActive ? t.selected : t.chrome)
                .text_color(isActive ? t.foreground : t.muted)
                .hover((s) => s.bg(isActive ? t.selected : t.hover).text_color(t.foreground))
                .cursor_pointer().tooltip(rt.terminalId ? `${label} (${rt.terminalId})` : `Open thread: ${label}`)
                .on_hover((over, cx) => handlers.onHoverThread(over, th.chat_id, cx))
                .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                .on_mouse_down("right", (_ev, cx) => {
                  cx.stop_propagation();
                  handlers.onOpenMenu({ source: "sidebar", chatId: th.chat_id, title: th.title, botId, scopeRepo: th.scope_repo ?? null, isHome, isLive: rt.isLive });
                })
                .on_click((_ev, cx) => handlers.onOpenThread({ chatId: th.chat_id, title: th.title, botId, scopeRepo: th.scope_repo ?? null }, cx))
                .child(
                  h_flex().items_center().gap(5).min_w(0)
                    .child(div().w(5).h(5).rounded_full().flex_none().bg(dotCol))
                    .child(div().min_w(0).truncate().text_size(12).child(label)),
                )
                .when(isHovered, (rEl) =>
                  rEl.child(
                    h_flex()
                      .id(`bot-thread-close-${botId}-${th.chat_id}`)
                      .size(18).flex_none().items_center().justify_center().rounded(4)
                      .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
                      .cursor_pointer().tooltip("关闭对话")
                      .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                      .on_click((_ev, cx) => { cx.stop_propagation(); handlers.onArchiveThread(th.chat_id, cx); })
                      .child(svg("mods/pane/close.svg").size(11)),
                  ),
                )
                .when(!isHovered && rel.length > 0, (rEl) => rEl.child(div().flex_none().text_size(10).text_color(t.dim).child(rel)));
            }),
          ),
      ),
    );
}

export function renderSidebarTree(state, t, handlers) {
  const bots = Array.isArray(state.boardData?.bots) && state.boardData.bots.length > 0
    ? state.boardData.bots
    : [{
        id: "main", name: "Herdr Bot", status: "idle", needs_you_count: 0, working_count: 0, badge_count: 0,
        summary_line: state.connectionState === "connected" ? "0 记忆 · 0 技能" : "offline",
        home_chat: { chat_id: "default", title: "Home Chat", updated_at: null, workers: [] },
        threads: [],
      }];

  return v_flex()
    .size_full().min_h(0).bg(t.chrome).text_size(13)
    .when(Boolean(state.showTopSearch), (el) =>
      el.child(
        h_flex().flex_none().px(8).child(
          h_flex()
            .id("sheet-search").h(28).flex_1().min_w(0).items_center().px(9).gap(8).rounded(7)
            .bg(t.hover).text_color(t.dim).hover((s) => s.bg(t.selected).text_color(t.foreground)).cursor_pointer()
            .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
            .on_click(() => handlers.onOpenPalette())
            .child(image("frame/welcome/herdr.png").size(16).rounded(4).flex_none())
            .child(div().flex_1().min_w(0).truncate().text_size(12.5).child("Search or run"))
            .when(Boolean(state.searchHint) && (state.sidebarWidth ?? 276) >= 210, (hEl) =>
              hEl.child(div().flex_none().text_size(11).child(state.searchHint)),
            ),
        ),
      ),
    )
    .child(
      h_flex()
        .h(30).mt(1).flex_none().mx(8).px(8).items_center().justify_between()
        .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Bots"))
        .child(
          h_flex().items_center().gap(2).flex_none()
            .child(headerActionBtn(t, "bots-toggle-board", "◫", "Toggle Bot Inspector board", state.inspectorOpen, handlers.onToggleInspector))
            .child(headerActionBtn(t, "bots-new-thread", "+", "New Bot Thread", false, handlers.onNewThreadTab)),
        ),
    )
    .child(
      v_flex()
        .id("bots-tree-scroll").flex_1().min_h(0).px(8).gap(4)
        .overflow_y_scrollbar().mode("hover")
        .children(bots.map((bot) => renderBotBranch(bot, state, t, handlers))),
    );
}
