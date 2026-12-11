import { div } from "gpui-kit";
import { v_flex, h_flex, Button, TextView } from "gpui-base";
import { home, readTextFile, run } from "herdr";

export function pct(val) {
  return `${Math.round(Number(val || 0) * 100)}%`;
}

export function formatPaletteShortcut(rawKeys, mac) {
  const labels = mac
    ? { control: "⌃", alt: "⌥", shift: "⇧", platform: "⌘", function: "Fn" }
    : { control: "Ctrl", alt: "Alt", shift: "⇧", platform: "Super", function: "Fn" };
  const mods = {
    ctrl: "control", alt: "alt", shift: "shift", fn: "function",
    cmd: "platform", super: "platform", win: "platform",
    secondary: mac ? "platform" : "control",
  };
  return (rawKeys ?? "").split(/\s+/).filter(Boolean).map((stroke) => {
    const parts = stroke.split("-");
    const held = new Set();
    let key = "";
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      const lower = part.toLowerCase();
      if (mods[lower]) held.add(mods[lower]);
      else if (i === parts.length - 1) {
        if (/^[A-Z]$/.test(part)) held.add("shift");
        key = lower;
      }
    }
    if (!key) return stroke;
    const label = key === "escape" ? "Esc" : key.slice(0, 1).toUpperCase() + key.slice(1);
    return [...Object.keys(labels).filter((m) => held.has(m)).map((m) => labels[m]), label].join(mac ? "" : " ");
  }).join(", ");
}

export function formatRelativeTime(ts) {
  if (!ts || !Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86400)}d`;
}

export function connectionDotColor(connectionState, t) {
  if (connectionState === "connected") return t.done;
  if (connectionState === "connecting" || connectionState === "authenticating") return t.working;
  return t.idle;
}

export function statusColor(status, t) {
  if (status === "working") return t.working;
  if (status === "blocked" || status === "needs_you") return t.blocked;
  if (status === "done" || status === "succeeded") return t.done;
  return t.idle;
}

export function actionButton(id, label, t, primary, onClick) {
  const btn = Button.new(id)
    .px(8).py(3).rounded(5).text_size(11)
    .bg(primary ? t.solid : t.raised)
    .text_color(primary ? t.solid_foreground : t.foreground)
    .border(1).border_color(primary ? t.solid : t.border)
    .hover((s) => s.bg(primary ? t.accent : t.hover))
    .child(label);
  return onClick ? btn.on_click(onClick) : btn;
}

export function findLayoutNode(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findLayoutNode(child, id);
    if (found) return found;
  }
  return null;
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

export async function fetchOrcaBoard(_endpoint, closedLimit = 5) {
  const ep = await loadBotEndpoint();
  if (!ep) return { ep: null, data: null };
  try {
    const res = await fetch(`http://127.0.0.1:${ep.port}/v1/orca/board?closed_limit=${closedLimit}`, {
      headers: { Authorization: `Bearer ${ep.token}` },
    });
    if (!res.ok) return { ep, data: null };
    return { ep, data: await res.json() };
  } catch {
    return { ep: null, data: null };
  }
}

export async function postOrcaItemAction(_endpoint, itemId, action) {
  const ep = await loadBotEndpoint();
  if (!ep) return { ok: false, ep: null };
  try {
    const res = await fetch(`http://127.0.0.1:${ep.port}/v1/orca/items/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ep.token}` },
      body: JSON.stringify({ item_id: itemId, action }),
    });
    return { ok: res.ok, ep };
  } catch {
    return { ok: false, ep: null };
  }
}

export async function sendOrPostBot(socket, endpoint, wsFrame, httpPath, httpBody) {
  if (socket) {
    try {
      await socket.write(JSON.stringify(wsFrame));
      return { ok: true, ep: endpoint };
    } catch { /* fallback to HTTP */ }
  }
  const ep = endpoint ?? (await loadBotEndpoint());
  if (!ep) return { ok: false, ep: null };
  try {
    const res = await fetch(`http://127.0.0.1:${ep.port}${httpPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ep.token}` },
      body: JSON.stringify(httpBody),
    });
    return { ok: res.ok, ep };
  } catch {
    return { ok: false, ep };
  }
}

export function estimateMessageHeight(msg) {
  const lines = String(msg.content ?? "").split("\n");
  let visualLines = 0;
  for (const line of lines) visualLines += Math.max(1, Math.ceil(line.length / 44));
  return Math.max(58, Math.min(280, 36 + visualLines * 18));
}

export function detectMentionAtCursor(text, cursor) {
  const match = /(^|\s)@([A-Za-z0-9_.:/-]*)$/.exec(text.slice(0, cursor));
  if (!match) return null;
  const query = match[2] ?? "";
  return { start: cursor - query.length - 1, end: cursor, query: query.toLowerCase() };
}

export function buildMentionCandidates(query, spaceList, agentList) {
  const q = query.trim().toLowerCase();
  const out = [];
  for (const sp of spaceList ?? []) {
    const label = sp.name || sp.id;
    if (!q || label.toLowerCase().includes(q) || sp.id.toLowerCase().includes(q)) {
      out.push({ kind: "space", id: sp.id, label, cwd: sp.folder || undefined, branch: sp.branch ?? null });
    }
  }
  for (const ag of agentList ?? []) {
    const label = ag.pane_name || ag.program?.name || ag.address;
    if (!q || label.toLowerCase().includes(q) || ag.address.toLowerCase().includes(q) || ag.space_name.toLowerCase().includes(q)) {
      out.push({ kind: "agent", id: ag.address, label: `${label} (${ag.address})`, cwd: undefined, branch: null });
    }
  }
  return out.slice(0, 6);
}

export function applyChatEventToState(state, ev) {
  const p = ev.payload ?? {};
  const turnId = String(ev.turn_id ?? `seq-${ev.seq}`);
  if (ev.kind === "user_msg") {
    const id = `user-${turnId}`;
    if (!state.messages.some((m) => m.id === id)) {
      state.messages = [...state.messages, { id, turnId, role: "user", content: String(p.text ?? ""), seq: ev.seq }];
    }
  } else if (ev.kind === "delta" || ev.kind === "turn_done") {
    const id = `assistant-${turnId}`;
    const idx = state.messages.findIndex((m) => m.id === id);
    const isDone = ev.kind === "turn_done";
    const piece = isDone ? (typeof p.reply_md === "string" ? p.reply_md : null) : String(p.text ?? "");
    if (idx === -1 && piece !== null) {
      state.messages = [...state.messages, { id, turnId, role: "assistant", content: piece, seq: ev.seq, streaming: !isDone }];
    } else if (idx !== -1) {
      state.messages = state.messages.map((m, i) =>
        i === idx ? { ...m, content: isDone ? (piece ?? m.content) : `${m.content}${piece}`, streaming: !isDone, seq: ev.seq } : m,
      );
    }
    state.selectedMsgId = id;
  } else if (ev.kind === "worker_card") {
    const cardId = String(p.work_id ?? p.terminal_id ?? `worker-${ev.seq}`);
    const next = {
      id: cardId, cardType: p.needs_you ? "needs_you" : "worker", terminal: String(p.terminal_id ?? p.terminal ?? ""),
      title: String(p.title ?? "Worker"), repo: p.repo, branch: p.branch, status: String(p.status ?? "working"),
      summary: p.summary, choices: p.choices, human_kept: p.human_kept ? 1 : 0,
    };
    const exists = state.cards.some((c) => c.id === cardId);
    state.cards = exists ? state.cards.map((c) => (c.id === cardId ? { ...c, ...next } : c)) : [...state.cards, next];
  } else if (ev.kind === "proposal_card") {
    const proposalId = String(p.proposal_id ?? `prop-${ev.seq}`);
    const next = {
      id: proposalId, proposal_id: proposalId, cardType: "proposal", skill_slug: p.skill_slug,
      artifact_kind: p.artifact_kind, summary: p.summary, holdout_pass_rate: p.holdout_pass_rate,
    };
    const exists = state.cards.some((c) => c.id === proposalId);
    state.cards = exists ? state.cards.map((c) => (c.id === proposalId ? { ...c, ...next } : c)) : [...state.cards, next];
  }
}

export function renderMessageRow(msg, selectedMsgId, t, onSelectionChange) {
  const isUser = msg.role === "user";
  return v_flex().w_full().px(14).py(5).child(
    v_flex().w_full().p(10).gap(4).rounded(9)
      .bg(isUser ? t.raised : t.canvas)
      .border(1).border_color(selectedMsgId === msg.id ? t.accent : t.border)
      .child(div().text_size(10.5).font_semibold().text_color(isUser ? t.accent : t.muted).child(isUser ? "You" : "Herdr Bot"))
      .child(
        isUser
          ? div().text_size(12.5).text_color(t.foreground).child(msg.content)
          : TextView.markdown(`list-md-${msg.id}`, msg.content)
              .raw_html(false).selectable(true)
              .on_selection_change((sel, selCx) => onSelectionChange(msg, sel, selCx)),
      ),
  );
}

export function renderWorkerCard(card, t, handlers = {}) {
  const terminal = String(card.terminal ?? card.terminal_id ?? "");
  const status = String(card.status ?? "working");
  const isKept = Boolean(card.human_kept);
  const badgeColor = statusColor(status, t);
  const meta = [card.repo ? `repo: ${card.repo}` : null, card.branch ? `branch: ${card.branch}` : null, terminal ? `term: ${terminal}` : null]
    .filter(Boolean).join(" · ");

  return v_flex().w_full().p(8).gap(5).rounded(8).bg(t.canvas).border(1).border_color(isKept ? t.done : t.border)
    .child(
      h_flex().w_full().items_center().justify_between().gap(6)
        .child(
          h_flex().items_center().gap(6).min_w(0)
            .child(div().w(7).h(7).rounded_full().flex_none().bg(badgeColor))
            .child(div().text_size(12).font_semibold().text_color(t.foreground).truncate().child(String(card.title ?? `Worker ${terminal || card.id}`))),
        )
        .child(div().px(6).py(2).rounded(4).bg(t.raised).text_size(10).text_color(badgeColor).child(isKept ? "KEPT" : status.toUpperCase())),
    )
    .when(meta.length > 0, (el) => el.child(div().text_size(10.5).text_color(t.muted).truncate().child(meta)))
    .when(Boolean(card.summary), (el) => el.child(div().text_size(11).text_color(t.dim).child(String(card.summary))))
    .when(Boolean(terminal), (el) =>
      el.child(
        h_flex().w_full().items_center().justify_end().gap(6)
          .child(actionButton(`worker-peek-${card.id}`, "Peek", t, false, (_ev, cx) => { cx.stop_propagation(); run("terminal.peek", { terminal }); }))
          .child(
            actionButton(`worker-keep-${card.id}`, isKept ? "Kept" : "Keep", t, !isKept, (_ev, cx) => {
              cx.stop_propagation();
              run("terminal.keep", { terminal });
              handlers.onKeep?.(card, cx);
            }).disabled(isKept),
          ),
      ),
    );
}

export function renderNeedsYouCard(card, t, handlers = {}) {
  const choices = Array.isArray(card.choices) && card.choices.length > 0 ? card.choices : ["批准", "暂缓"];
  const terminal = card.terminal ? String(card.terminal) : "";
  return v_flex().w_full().p(8).gap(5).rounded(8).bg(t.canvas).border(1).border_color(t.blocked)
    .child(
      h_flex().w_full().items_center().justify_between().gap(6)
        .child(div().text_size(11.5).font_semibold().text_color(t.blocked).child("Needs You"))
        .child(div().text_size(11).text_color(t.foreground).truncate().child(String(card.title ?? "Action Required"))),
    )
    .when(Boolean(card.summary), (el) => el.child(div().text_size(11).text_color(t.muted).child(String(card.summary))))
    .child(
      h_flex().w_full().items_center().justify_end().gap(6)
        .when(Boolean(terminal), (el) =>
          el.child(actionButton(`ny-peek-${card.id}`, "Peek", t, false, (_ev, cx) => { cx.stop_propagation(); run("terminal.peek", { terminal }); })),
        )
        .children(
          choices.map((choice, idx) =>
            actionButton(`ny-choice-${card.id}-${idx}`, String(choice), t, idx === 0, (_ev, cx) => {
              cx.stop_propagation();
              handlers.onDecision?.(card, String(choice), cx);
            }),
          ),
        ),
    );
}

export function renderProposalCard(card, t, handlers = {}) {
  const proposalId = String(card.proposal_id ?? card.id ?? "proposal");
  const resolved = card.resolution ? String(card.resolution) : null;
  const actions = [["adopt", "采纳", true], ["edit", "编辑", false], ["ignore", "忽略", false]];
  return v_flex().w_full().p(8).gap(5).rounded(8).bg(t.canvas).border(1).border_color(t.accent)
    .child(
      h_flex().w_full().items_center().justify_between().gap(6)
        .child(div().text_size(11.5).font_semibold().text_color(t.accent).truncate().child(`成长提案 · ${String(card.skill_slug ?? card.title ?? proposalId)}`))
        .child(div().px(6).py(2).rounded(4).bg(t.raised).text_size(10).text_color(t.muted).child(resolved ? resolved.toUpperCase() : String(card.artifact_kind ?? "skill").toUpperCase())),
    )
    .when(Boolean(card.summary), (el) => el.child(div().text_size(11).text_color(t.foreground).child(String(card.summary))))
    .when(!resolved, (el) =>
      el.child(
        h_flex().w_full().items_center().justify_end().gap(6).children(
          actions.map(([action, label, primary]) =>
            actionButton(`prop-${action}-${proposalId}`, label, t, primary, (_ev, cx) => {
              cx.stop_propagation();
              handlers.onProposalAction?.(card, action, cx);
            }),
          ),
        ),
      ),
    );
}

export function renderCardsTray(cards, t, handlers) {
  return v_flex().w_full().px(12).py(6).gap(6).border_t(1).border_color(t.border).children(
    cards.slice(-3).map((card) =>
      card.cardType === "needs_you"
        ? renderNeedsYouCard(card, t, handlers)
        : card.cardType === "proposal"
          ? renderProposalCard(card, t, handlers)
          : renderWorkerCard(card, t, handlers),
    ),
  );
}

export function renderMentionBar(mentions, t, onPick) {
  return h_flex().w_full().px(12).py(4).gap(6).bg(t.popover).border_t(1).border_color(t.border).children(
    mentions.map((cand) =>
      Button.new(`mention-${cand.kind}-${cand.id}`)
        .px(8).py(3).rounded(10).bg(t.raised).border(1).border_color(t.border)
        .text_size(11).text_color(t.foreground).hover((s) => s.bg(t.selected))
        .on_click((_ev, cx) => onPick(cand, cx))
        .child(`@${cand.label}`),
    ),
  );
}

export function renderCorrectionBar(quote, t, onSubmit, onCancel) {
  return h_flex().w_full().px(12).py(6).items_center().justify_between().gap(6).bg(t.raised).border_t(1).border_color(t.accent)
    .child(div().flex_1().text_size(11).text_color(t.foreground).truncate().child(`引用: "${quote.text}"`))
    .child(
      h_flex().gap(4)
        .child(actionButton("quote-correct-submit", "引用纠偏", t, true, (_ev, cx) => onSubmit(cx)))
        .child(actionButton("quote-correct-cancel", "取消", t, false, (_ev, cx) => onCancel(cx))),
    );
}

export function renderStatsCard(stats, t, onRefresh) {
  const s = stats ?? {
    totalRuns: 0, independentCompletionRate: 0, avgHumanInterventions: 0,
    firstPassAcceptanceRate: 0, topBlockers: [],
  };
  const blockers = Array.isArray(s.topBlockers) ? s.topBlockers.slice(0, 5) : [];
  return v_flex().w_full().p(10).gap(6).rounded(8).bg(t.canvas).border(1).border_color(t.border)
    .child(
      h_flex().w_full().items_center().justify_between()
        .child(div().text_size(12).font_semibold().text_color(t.accent).child(`覆盖率看板 (${s.totalRuns ?? 0} runs)`))
        .when(Boolean(onRefresh), (el) => el.child(actionButton("stats-refresh-btn", "刷新", t, false, (_ev, cx) => onRefresh(cx)))),
    )
    .child(
      h_flex().w_full().justify_between().gap(6)
        .child(div().text_size(11).text_color(t.foreground).child(`独立完成率 ${pct(s.independentCompletionRate)}`))
        .child(div().text_size(11).text_color(t.foreground).child(`一次通过 ${pct(s.firstPassAcceptanceRate)}`)),
    )
    .child(div().text_size(11).text_color(t.muted).child(`平均人工介入 ${Number(s.avgHumanInterventions || 0).toFixed(2)} 次`))
    .child(
      v_flex().w_full().gap(2)
        .child(div().text_size(10).font_semibold().text_color(t.dim).child("高频卡点 Top 5"))
        .when(blockers.length === 0, (el) => el.child(div().text_size(10).text_color(t.dim).child("暂无卡点记录")))
        .when(blockers.length > 0, (el) =>
          el.children(
            blockers.map((b) =>
              h_flex().w_full().justify_between()
                .child(div().text_size(10).text_color(t.foreground).truncate().child(String(b.tag)))
                .child(div().text_size(10).text_color(t.blocked).child(`${b.count}x`)),
            ),
          ),
        ),
    );
}
