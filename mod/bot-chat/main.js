import { View } from "gpui-kit";
import { v_flex, TextareaState, VirtualListScrollHandle } from "gpui-base";
import { WebSocket } from "websocket";
import {
  checking, home, keys, layout, props, spaces, agents, panes, terminals,
  focused, shared, setShared, theme, window, run, nextCommand,
} from "herdr";
import {
  applyChatEventToState, buildMentionCandidates, detectMentionAtCursor, formatPaletteShortcut,
  fetchOrcaBoard, findLayoutNode, loadBotEndpoint, postOrcaItemAction, sendOrPostBot,
} from "./cards.js";
import { renderSidebarNarrowRail, renderSidebarTree } from "./sidebar-tree.js";
import { renderThreadView } from "./thread-view.js";
import { renderInspectorBoard } from "./inspector-board.js";

export default class BotChatView extends View {
  init(_props, cx) {
    const opts = props() ?? {};
    this.role = opts.role === "sidebar" || opts.sidebar === true
      ? "sidebar"
      : opts.role === "inspector" || opts.role === "detail"
        ? "inspector"
        : "thread";
    this.chatId = typeof opts.chatId === "string" && opts.chatId.length > 0 ? opts.chatId : "default";
    this.threadTitle = typeof opts.title === "string" && opts.title.length > 0
      ? opts.title
      : this.chatId === "default" ? "Home Chat" : this.chatId;
    this.size = this.role === "sidebar" ? { width: 276, height: 260 } : { width: 420, height: 640 };

    Object.assign(this, {
      lastSeq: 0, messages: [], cards: [], connectionState: "disconnected", endpoint: null, socket: null,
      connecting: false, selectedMsgId: null, selectionQuote: null, statusNote: "", mention: null,
      contextRefs: [], msgCounter: 0, boardData: null, expandedBots: {}, inspectorTab: "home", closedLimit: 5,
      focusHandle: cx.focus_handle(),
    });

    if (this.role === "thread") {
      this.scrollHandle = VirtualListScrollHandle.new();
      this.input = TextareaState.new({ placeholder: "Ask anything, @ to mention spaces or agents", rows: 2 });
      this.input.on("change", (_ev, eventCx) => this.handleInputChange(eventCx));
      this.input.on("submit", (ev, eventCx) => { if (!ev?.shift) this.sendCurrentInput(eventCx); });
    }
    if (checking()) { this.connectionState = "checking"; return; }

    cx.spawn(async (taskCx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "focus") {
          if (this.role === "thread") this.input?.focus();
          else if (this.role === "sidebar") this.openThreadTab("default", "Home Chat");
        } else if (cmd === "new_thread" && this.role === "thread") this.resetThread(taskCx);
        taskCx.notify();
      }
    });
    this.refreshBoard(cx);
    cx.timer.every(5000, (timerCx) => { if (window()?.visible !== false) this.refreshBoard(timerCx); });
    if (this.role === "thread") {
      cx.spawn((taskCx) => this.connectAndStream(taskCx));
      cx.timer.every(2500, (timerCx) => this.handleReconnectTick(timerCx));
    }
  }

  async close() {
    const sock = this.socket;
    this.socket = null;
    if (sock) {
      try { await sock.close(); } catch { /* ignore */ }
    }
    this.input?.release();
    this.scrollHandle?.release();
    this.focusHandle?.release();
  }

  isSidebarNarrow() {
    const node = findLayoutNode(layout(), "sidebar");
    const w = node?.size?.px ?? this.size?.width ?? 276;
    return (this.size?.width > 0 && this.size.width < 160) || w < 160;
  }

  isInspectorOpen() {
    const root = layout();
    const panel = findLayoutNode(root, "panel");
    const body = findLayoutNode(root, "panel-body");
    return Boolean(panel && !panel.hidden && body?.active === "bot-inspector");
  }

  toggleInspector() {
    if (this.isInspectorOpen()) { run("layout.hide", { id: "panel" }); return; }
    run("layout.select", { stack: "panel-body", child: "bot-inspector" });
    run("layout.show", { id: "panel" });
  }

  openThreadTab(chatId, title) {
    setShared("bot.active_chat", chatId);
    const targetName = chatId === "default" ? "Bot · Home" : `Bot · ${String(title || chatId).slice(0, 18)}`;
    const existing = (panes() ?? []).find((p) => p.mod === "bot-chat" && (p.name === targetName || (chatId === "default" && p.title === "bot-chat")));
    if (existing?.pane) {
      if (existing.tab) run("tab.select", { id: existing.tab });
      run("pane.focus", { pane: existing.pane });
      return;
    }
    run("tab.new", { name: targetName, mod: "bot-chat", props: { role: "thread", chatId, title: title || (chatId === "default" ? "Home Chat" : chatId) } });
  }

  openNewThreadTab() {
    const nextId = `chat-${Date.now()}`;
    setShared("bot.active_chat", nextId);
    run("tab.new", { name: "Bot · New", mod: "bot-chat", props: { role: "thread", chatId: nextId, title: "New Thread" } });
  }

  openInTerminal(chatId) {
    const argv = [`${home()}/.local/bin/hc-bot`, "tui", "--chat", chatId || this.chatId || "default"];
    if (focused()?.pane) run("pane.split", { direction: "right", argv });
    else run("tab.new", { name: "Bot CLI", argv });
  }

  openWorkerTerminal(terminal) {
    if (!terminal) return;
    const hit = (panes() ?? []).find((p) => p.terminal === terminal);
    if (hit?.pane) {
      if (hit.tab) run("tab.select", { id: hit.tab });
      run("pane.focus", { terminal });
    } else {
      run("terminal.peek", { terminal });
    }
  }

  handleSizeChange(next, sizeCx) {
    const changed = !this.size
      || Math.abs(this.size.width - next.width) >= 2
      || Math.abs(this.size.height - next.height) >= 2;
    if (!changed) return;
    this.size = { width: next.width, height: next.height };
    sizeCx.notify();
  }

  refreshBoard(cx) {
    cx.spawn(async (taskCx) => {
      const { ep, data } = await fetchOrcaBoard(this.endpoint, this.closedLimit);
      if (ep) this.endpoint = ep;
      if (data?.ok) {
        this.boardData = data;
        if (this.role !== "thread") this.connectionState = "connected";
      } else if (this.role !== "thread") {
        this.connectionState = "disconnected";
      }
      taskCx.notify();
    });
  }

  handleBoardItemAction(itemId, action, cx) {
    cx.spawn(async (taskCx) => {
      const { ok, ep } = await postOrcaItemAction(this.endpoint, itemId, action);
      if (ep) this.endpoint = ep;
      if (ok) this.refreshBoard(taskCx);
      taskCx.notify();
    });
  }

  resetThread(cx) {
    this.msgCounter += 1;
    this.chatId = `chat-${Date.now()}-${this.msgCounter}`;
    this.threadTitle = "New Thread";
    this.lastSeq = 0;
    this.messages = [];
    this.cards = [];
    this.selectedMsgId = null;
    this.selectionQuote = null;
    this.statusNote = "New thread";
    const sock = this.socket;
    this.socket = null;
    if (sock) cx.spawn(async () => { try { await sock.close(); } catch { /* ignore */ } });
    cx.notify();
  }

  handleReconnectTick(cx) {
    if (window()?.visible === false) return;
    if (!this.connecting && this.connectionState !== "connected" && this.connectionState !== "authenticating") {
      cx.spawn((taskCx) => this.connectAndStream(taskCx));
    }
  }

  async connectAndStream(cx) {
    if (this.connecting || window()?.visible === false) return;
    this.connecting = true;
    this.connectionState = "connecting";
    cx.notify();
    let sock = null;
    try {
      const ep = await loadBotEndpoint();
      if (!ep) {
        this.connectionState = "disconnected";
        this.connecting = false;
        cx.notify();
        return;
      }
      this.endpoint = ep;
      sock = await WebSocket.connect(`ws://127.0.0.1:${ep.port}/v1/ws`);
      this.socket = sock;
      this.connectionState = "authenticating";
      await sock.write(JSON.stringify({ type: "auth", token: ep.token, chat_id: this.chatId, after_seq: this.lastSeq }));
      this.connecting = false;
      cx.notify();
      for (;;) {
        const frame = await sock.read();
        const text = typeof frame === "string" ? frame : new TextDecoder().decode(frame);
        this.handleServerFrame(text, cx);
        cx.notify();
      }
    } catch {
      if (this.socket === sock) this.socket = null;
      this.connectionState = "disconnected";
      this.connecting = false;
      cx.notify();
    }
  }

  handleServerFrame(rawText, cx) {
    let frame;
    try { frame = JSON.parse(rawText); } catch { return; }
    if (!frame || typeof frame !== "object") return;
    if (frame.type === "auth_ok") {
      this.connectionState = "connected";
      this.statusNote = "";
    } else if (frame.type === "error") {
      this.statusNote = String(frame.message || frame.reason || frame.code || "error");
    } else if (frame.type === "event" && typeof frame.seq === "number") {
      if (frame.seq <= this.lastSeq) return;
      this.lastSeq = frame.seq;
      if (frame.kind === "board_item_updated") {
        this.refreshBoard(cx);
      } else {
        applyChatEventToState(this, frame);
        this.scrollHandle?.scroll_to_bottom();
      }
    } else if (frame.type === "worker_keep_ok" && frame.terminal_id) {
      this.cards = this.cards.map((c) => (c.terminal === frame.terminal_id ? { ...c, human_kept: 1 } : c));
      this.statusNote = `Kept ${frame.terminal_id}`;
    } else if (frame.type === "correction_ok") {
      this.selectionQuote = null;
      this.statusNote = "纠偏已入库";
    }
  }

  handleInputChange(cx) {
    if (!this.input) return;
    this.mention = detectMentionAtCursor(this.input.value(), this.input.selected_range().start);
    cx.notify();
  }

  insertMentionCandidate(cand, cx) {
    if (!this.mention || !this.input) return;
    this.input.replace_range_with_token(
      { start: this.mention.start, end: this.mention.end },
      { id: `${cand.kind}:${cand.id}`, text: `@${cand.kind}:${cand.id}`, label: `@${cand.label}` },
    );
    const key = `${cand.kind}:${cand.id}`;
    if (!this.contextRefs.some((r) => `${r.kind}:${r.id}` === key)) {
      this.contextRefs = [...this.contextRefs, { kind: cand.kind, id: cand.id, label: cand.label, cwd: cand.cwd, branch: cand.branch }];
    }
    this.mention = null;
    this.input.focus();
    cx.notify();
  }

  dispatchAction(cx, wsFrame, httpPath, httpBody, onDone) {
    cx.spawn(async (taskCx) => {
      const { ok, ep } = await sendOrPostBot(this.socket, this.endpoint, wsFrame, httpPath, httpBody);
      if (ep) this.endpoint = ep;
      onDone?.(ok, taskCx);
      taskCx.notify();
    });
  }

  sendCurrentInput(cx) {
    if (!this.input) return;
    const text = this.input.content().text.trim();
    if (!text) return;
    const refs = [...this.contextRefs];
    const focusInfo = focused();
    if (focusInfo?.space && !refs.some((r) => r.kind === "space" && r.id === focusInfo.space)) {
      refs.push({ kind: "space", id: focusInfo.space, cwd: focusInfo.cwd ?? undefined });
    }
    this.msgCounter += 1;
    const payload = {
      chat_id: this.chatId, client_msg_id: `local-${Date.now()}-${this.msgCounter}`,
      text, scope_space_id: focusInfo?.space ?? undefined, context_refs: refs,
    };
    this.input.set_value("");
    this.contextRefs = [];
    this.mention = null;
    cx.notify();
    this.dispatchAction(cx, { type: "chat_send", ...payload }, "/v1/chat/send", payload, (ok) => {
      if (!ok) this.statusNote = "botd offline";
    });
  }

  notifyWorkerKeep(card, cx) {
    const body = { terminal_id: String(card.terminal ?? ""), work_id: card.id };
    this.cards = this.cards.map((c) => (c.id === card.id ? { ...c, human_kept: 1 } : c));
    cx.notify();
    this.dispatchAction(cx, { type: "worker_keep", ...body }, "/v1/worker/keep", body, (ok) => {
      if (!ok) this.statusNote = "Keep sync failed";
    });
  }

  handleProposalAction(card, action, cx) {
    const body = { proposal_id: String(card.proposal_id ?? card.id), action };
    this.cards = this.cards.map((c) => (c.id === card.id ? { ...c, resolution: action } : c));
    this.statusNote = action === "adopt" ? "提案已采纳" : action === "edit" ? "提案编辑中" : "提案已忽略";
    cx.notify();
    this.dispatchAction(cx, { type: "proposal_action", ...body }, "/v1/proposals/action", body, (_ok, taskCx) => {
      this.refreshBoard(taskCx);
    });
  }

  submitQuotedCorrection(cx) {
    const quote = this.selectionQuote;
    if (!quote) return;
    this.selectionQuote = null;
    this.statusNote = "提交引用纠偏...";
    cx.notify();
    const body = {
      chat_id: this.chatId, turn_id: quote.turnId, message_id: quote.msgId,
      quoted_text: quote.text, source_range: quote.range ?? undefined,
    };
    this.dispatchAction(cx, { type: "correction", ...body }, "/v1/corrections", body, (ok) => {
      this.statusNote = ok ? "纠偏已入库" : "纠偏提交失败";
    });
  }

  render() {
    const t = theme();
    const root = v_flex()
      .id("bot-chat-root").size_full().track_focus(this.focusHandle)
      .on_size_change((next, sizeCx) => this.handleSizeChange(next, sizeCx));

    if (this.role === "sidebar") {
      const win = window();
      const mac = win?.platform === "macos";
      const sidebarWidth = findLayoutNode(layout(), "sidebar")?.size?.px ?? this.size?.width ?? 276;
      const paletteKeys = keys().find((k) => k.section === "global" && k.action === "app.palette")?.keys;
      const sideState = {
        connectionState: this.connectionState, boardData: this.boardData,
        expandedBots: this.expandedBots, activeChatId: shared("bot.active_chat") ?? null,
        terminals: terminals(), inspectorOpen: this.isInspectorOpen(),
        showTopSearch: mac && !win?.fullscreen, sidebarWidth, searchHint: formatPaletteShortcut(paletteKeys, mac),
      };
      const sideHandlers = {
        onExpandSidebar: () => run("layout.resize", { id: "sidebar", px: 276 }),
        onOpenPalette: () => run("app.palette"),
        onToggleInspector: () => this.toggleInspector(),
        onToggleBotExpand: (botId, cx) => {
          this.expandedBots = { ...this.expandedBots, [botId]: this.expandedBots[botId] === false };
          cx.notify();
        },
        onNewThreadTab: () => this.openNewThreadTab(),
        onOpenThread: (chatId, title) => this.openThreadTab(chatId, title),
        onOpenTerminal: (chatId) => this.openInTerminal(chatId),
        onOpenWorker: (term) => this.openWorkerTerminal(term),
      };
      return root.bg(t.chrome).child(this.isSidebarNarrow() ? renderSidebarNarrowRail(sideState, t, sideHandlers) : renderSidebarTree(sideState, t, sideHandlers));
    }

    if (this.role === "inspector") {
      return root.bg(t.background).child(renderInspectorBoard(
        { connectionState: this.connectionState, boardData: this.boardData, inspectorTab: this.inspectorTab },
        t,
        {
          onSelectTab: (tab, cx) => { this.inspectorTab = tab; cx.notify(); },
          onClose: () => run("layout.hide", { id: "panel" }),
          onRefresh: (cx) => this.refreshBoard(cx),
          onItemAction: (itemId, action, cx) => this.handleBoardItemAction(itemId, action, cx),
          onShowMoreClosed: (cx) => { this.closedLimit += 25; this.refreshBoard(cx); },
        },
      ));
    }

    const mentions = this.mention ? buildMentionCandidates(this.mention.query, spaces(), agents()) : [];
    const threadHandlers = {
      onOpenInTerminal: () => this.openInTerminal(this.chatId),
      onToggleBoard: () => this.toggleInspector(),
      onNewThread: (cx) => this.resetThread(cx),
      onSend: (cx) => this.sendCurrentInput(cx),
      onPickMention: (cand, cx) => this.insertMentionCandidate(cand, cx),
      onSubmitCorrection: (cx) => this.submitQuotedCorrection(cx),
      onCancelCorrection: (cx) => { this.selectionQuote = null; cx.notify(); },
      onSelectionChange: (msg, sel, cx) => {
        this.selectionQuote = sel?.text?.trim()
          ? { msgId: msg.id, turnId: msg.turnId, text: sel.text.trim(), range: sel.range ?? null }
          : null;
        cx.notify();
      },
      onSelectMessage: (key, cx) => {
        const hit = this.messages.find((m) => m.id === key);
        if (hit?.role === "assistant") { this.selectedMsgId = hit.id; cx.notify(); }
      },
      cardHandlers: {
        interactive: true,
        onKeep: (card, cx) => this.notifyWorkerKeep(card, cx),
        onDecision: (card, choice, cx) => { this.input?.set_value(`Decision on ${card.title}: ${choice}`); this.sendCurrentInput(cx); },
        onProposalAction: (card, action, cx) => this.handleProposalAction(card, action, cx),
      },
    };
    return root.bg(t.surface).child(
      renderThreadView(
        {
          size: this.size, connectionState: this.connectionState, threadTitle: this.threadTitle,
          statusNote: this.statusNote, inspectorOpen: this.isInspectorOpen(), lastSeq: this.lastSeq,
          messages: this.messages, cards: this.cards, selectedMsgId: this.selectedMsgId,
          selectionQuote: this.selectionQuote, mentions, boardData: this.boardData,
        },
        this.input, this.scrollHandle, t, threadHandlers,
      ),
    );
  }
}
