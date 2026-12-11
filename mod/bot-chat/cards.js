import { div } from "gpui-kit";
import { v_flex, h_flex, Button } from "gpui-base";
import { run } from "herdr";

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
  if (status === "blocked" || status === "needs_you" || status === "failed") return t.blocked;
  if (status === "working" || status === "starting" || status === "running") return t.working;
  if (status === "done" || status === "succeeded") return t.done;
  return t.idle;
}

export function threadDotColor(status, isLive, t) {
  if (status === "blocked" || status === "failed") return t.blocked;
  if (status === "working" || status === "starting") return t.working;
  if (status === "done") return t.done;
  if (isLive) return t.done;
  return t.dim;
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

export function renderStatsCard(stats, t, onRefresh) {
  const s = stats ?? { totalRuns: 0, independentCompletionRate: 0, avgHumanInterventions: 0, firstPassAcceptanceRate: 0, topBlockers: [] };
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
