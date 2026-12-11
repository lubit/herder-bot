import { div } from "gpui-kit";
import { v_flex, h_flex, Button } from "gpui-base";
import { run } from "herdr";
import { actionButton, connectionDotColor, formatRelativeTime, pct, renderStatsCard, renderWorkerCard } from "./cards.js";

function tabButton(id, label, badge, active, t, onClick) {
  return h_flex()
    .id(id).h(26).px(7).gap(4).flex_none().items_center().justify_center().rounded(6)
    .bg(active ? t.selected : t.chrome)
    .text_size(11.5).font_medium()
    .text_color(active ? t.foreground : t.dim)
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .cursor_pointer()
    .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
    .on_click((_ev, cx) => onClick(cx))
    .child(label)
    .when(badge > 0, (el) =>
      el.child(
        div().px(4).rounded(4).bg(t.blocked).text_size(9.5).font_semibold().text_color(t.solid_foreground).child(String(badge)),
      ),
    );
}

function sectionHeader(title, count, color, t) {
  return h_flex()
    .w_full().pt(8).pb(3).items_center().justify_between()
    .child(
      h_flex().items_center().gap(6)
        .child(div().w(6).h(6).rounded_full().bg(color))
        .child(div().text_size(11.5).font_semibold().text_color(color).child(title)),
    )
    .child(div().text_size(10.5).text_color(t.dim).child(String(count)));
}

function renderNeedsYouRow(item, t, onAction) {
  const isProposal = item.kind === "skill_proposal";
  const primaryAction = isProposal ? "adopt" : "approve";
  const primaryLabel = isProposal ? "采纳" : "批准";
  const rel = formatRelativeTime(item.updated_at);
  const summary = item.payload?.summary ? String(item.payload.summary) : "";
  const rawChoices = Array.isArray(item.choices) && item.choices.length > 0
    ? item.choices
    : (Array.isArray(item.payload?.choices) ? item.payload.choices : []);
  const choices = rawChoices.filter(Boolean).slice(0, 3);

  return v_flex()
    .id(`board-ny-${item.item_id}`)
    .w_full().p(8).gap(6).rounded(8).bg(t.canvas).border(1).border_color(t.blocked)
    .child(
      h_flex().w_full().items_center().justify_between().gap(6)
        .child(
          h_flex().items_center().gap(5).min_w(0)
            .child(div().flex_none().text_size(10.5).font_semibold().text_color(t.blocked).child(String(item.short_id ?? "#")))
            .child(div().min_w(0).truncate().text_size(12).font_medium().text_color(t.foreground).child(String(item.title ?? ""))),
        )
        .when(rel.length > 0, (el) => el.child(div().flex_none().text_size(10).text_color(t.dim).child(rel))),
    )
    .when(summary.length > 0, (el) => el.child(div().text_size(11).text_color(t.muted).child(summary.slice(0, 180))))
    .child(
      h_flex().w_full().items_center().justify_between().gap(6)
        .child(div().text_size(10).text_color(t.dim).child(String(item.kind ?? "approval")))
        .child(
          h_flex().items_center().gap(4)
            .when(Boolean(item.terminal_id), (el) =>
              el.child(actionButton(`board-ny-peek-${item.item_id}`, "Peek", t, false, (_ev, cx) => {
                cx.stop_propagation();
                run("terminal.peek", { terminal: String(item.terminal_id) });
              })),
            )
            .when(choices.length > 0, (el) =>
              el.children(
                choices.map((ch, idx) =>
                  actionButton(`board-ny-ch-${item.item_id}-${idx}`, String(ch), t, idx === 0, (_ev, cx) => {
                    cx.stop_propagation();
                    onAction(item.item_id, primaryAction, cx, String(ch));
                  }),
                ),
              ),
            )
            .when(choices.length === 0, (el) =>
              el.child(actionButton(`board-ny-primary-${item.item_id}`, primaryLabel, t, true, (_ev, cx) => {
                cx.stop_propagation();
                onAction(item.item_id, primaryAction, cx);
              })),
            )
            .child(actionButton(`board-ny-defer-${item.item_id}`, "暂缓", t, false, (_ev, cx) => {
              cx.stop_propagation();
              onAction(item.item_id, "defer", cx);
            })),
        ),
    );
}

function renderSimpleRow(prefix, item, dotColor, t, rightAction) {
  const rel = formatRelativeTime(item.updated_at);
  const clickableTerm = item.terminal_id ? String(item.terminal_id) : null;
  const row = h_flex()
    .id(`board-${prefix}-${item.item_id}`)
    .w_full().h(28).px(8).gap(6).items_center().justify_between().rounded(7)
    .bg(t.canvas).border(1).border_color(t.border)
    .hover((s) => s.bg(t.hover))
    .child(
      h_flex().items_center().gap(6).min_w(0)
        .child(div().w(6).h(6).rounded_full().flex_none().bg(dotColor))
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child(String(item.short_id ?? "#")))
        .child(div().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(String(item.title ?? ""))),
    )
    .child(
      h_flex().items_center().gap(5).flex_none()
        .when(Boolean(clickableTerm), (el) =>
          el.child(div().px(4).py(1).rounded(4).bg(t.selected).text_size(9.5).text_color(t.accent).child("Peek")),
        )
        .when(Boolean(rightAction), (el) => el.child(rightAction))
        .when(rel.length > 0, (el) => el.child(div().text_size(10).text_color(t.dim).child(rel))),
    );
  return clickableTerm
    ? row.cursor_pointer().on_click((_ev, cx) => { cx.stop_propagation(); run("terminal.peek", { terminal: clickableTerm }); })
    : row;
}

function renderHomeTab(data, state, t, handlers) {
  const bot = data?.bots?.[0] ?? { needs_you_count: 0, working_count: 0 };
  const board = data?.board ?? { needs_you: [], in_progress: [], planned: [], closed: [], remaining_closed: 0 };
  const workers = Array.isArray(bot?.home_chat?.workers) ? bot.home_chat.workers.slice(0, 4) : [];
  const activeSkills = (data?.skills ?? []).filter((s) => s.status === "active").slice(0, 5);
  const stats = data?.stats ?? { independentCompletionRate: 0, totalRuns: 0 };

  return v_flex()
    .id("inspector-home-scroll").flex_1().min_h(0).px(12).py(10).gap(6)
    .overflow_y_scrollbar().mode("hover")
    .child(
      h_flex()
        .w_full().p(9).items_center().justify_between().gap(6).rounded(8)
        .bg(t.canvas).border(1).border_color(t.border)
        .child(
          h_flex().items_center().gap(6).min_w(0)
            .child(div().w(7).h(7).rounded_full().flex_none().bg(connectionDotColor(state.connectionState, t)))
            .child(
              div().min_w(0).truncate().text_size(11.5).font_medium().text_color(t.foreground)
                .child(`Herdr Bot · ${bot.needs_you_count} needs you · ${bot.working_count} working`),
            ),
        )
        .child(
          h_flex()
            .id("inspector-refresh-btn").size(22).flex_none().items_center().justify_center().rounded(5)
            .bg(t.raised).text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
            .cursor_pointer().tooltip("Refresh board")
            .on_click((_ev, cx) => handlers.onRefresh(cx))
            .child("↻"),
        ),
    )
    .when(Boolean(state.actionNote), (el) =>
      el.child(div().w_full().px(8).py(4).rounded(6).bg(t.selected).text_size(10.5).text_color(t.accent).child(String(state.actionNote))),
    )
    .child(sectionHeader("Needs you", board.needs_you.length, t.blocked, t))
    .when(board.needs_you.length === 0, (el) => el.child(div().px(4).text_size(11).text_color(t.dim).child("No items need your review")))
    .children(board.needs_you.map((item) => renderNeedsYouRow(item, t, handlers.onItemAction)))
    .child(sectionHeader("In progress", board.in_progress.length, t.working, t))
    .when(board.in_progress.length === 0, (el) => el.child(div().px(4).text_size(11).text_color(t.dim).child("No active tasks")))
    .children(
      board.in_progress.map((item) =>
        renderSimpleRow(
          "wip", item, t.working, t,
          Button.new(`board-wip-done-${item.item_id}`).px(5).py(1).rounded(4).bg(t.raised).text_size(9.5).text_color(t.muted)
            .hover((s) => s.bg(t.selected).text_color(t.foreground))
            .on_click((_ev, cx) => { cx.stop_propagation(); handlers.onItemAction(item.item_id, "close", cx); })
            .child("完成"),
        ),
      ),
    )
    .when(workers.length > 0, (el) =>
      el.child(sectionHeader("Workers", workers.length, t.accent, t))
        .children(
          workers.map((w) =>
            renderWorkerCard(
              { id: w.work_id ?? w.terminal_id, terminal_id: w.terminal_id, title: w.title, branch: w.branch, status: w.status, human_kept: w.human_kept },
              t,
              { onKeep: (card, cx) => handlers.onWorkerKeep?.(card, cx) },
            ),
          ),
        ),
    )
    .child(sectionHeader("Planned", board.planned.length, t.muted, t))
    .when(board.planned.length === 0, (el) => el.child(div().px(4).text_size(11).text_color(t.dim).child("Queue is empty")))
    .children(
      board.planned.map((item) =>
        renderSimpleRow(
          "plan", item, t.idle, t,
          Button.new(`board-plan-start-${item.item_id}`).px(5).py(1).rounded(4).bg(t.raised).text_size(9.5).text_color(t.accent)
            .hover((s) => s.bg(t.selected))
            .on_click((_ev, cx) => { cx.stop_propagation(); handlers.onItemAction(item.item_id, "start", cx); })
            .child("开始"),
        ),
      ),
    )
    .child(sectionHeader("Closed", board.closed.length + (board.remaining_closed ?? 0), t.dim, t))
    .when(board.closed.length === 0, (el) => el.child(div().px(4).text_size(11).text_color(t.dim).child("No completed items yet")))
    .children(board.closed.map((item) => renderSimpleRow("closed", item, t.done, t, null)))
    .when((board.remaining_closed ?? 0) > 0, (el) =>
      el.child(
        h_flex()
          .id("board-show-more-closed").h(26).px(8).items_center().justify_center().rounded(6)
          .bg(t.hover).text_size(11).text_color(t.muted).hover((s) => s.bg(t.selected).text_color(t.foreground))
          .cursor_pointer().on_click((_ev, cx) => handlers.onShowMoreClosed(cx))
          .child(`Show ${board.remaining_closed} more`),
      ),
    )
    .child(sectionHeader("Skills & Autonomy", activeSkills.length, t.accent, t))
    .child(
      v_flex().w_full().p(8).gap(5).rounded(8).bg(t.canvas).border(1).border_color(t.border)
        .child(
          h_flex().w_full().justify_between()
            .child(div().text_size(11).text_color(t.muted).child("独立完成率"))
            .child(div().text_size(11.5).font_semibold().text_color(t.done).child(`${pct(stats.independentCompletionRate)} (${stats.totalRuns ?? 0} runs)`)),
        )
        .when(activeSkills.length === 0, (el) => el.child(div().text_size(10.5).text_color(t.dim).child("暂无已激活 L1~L4 技能")))
        .children(
          activeSkills.map((sk) =>
            h_flex().w_full().items_center().justify_between().gap(6)
              .child(div().min_w(0).truncate().text_size(11).text_color(t.foreground).child(`${sk.skill_slug} v${sk.version}`))
              .child(div().px(5).py(1).rounded(4).bg(t.selected).text_size(10).font_semibold().text_color(t.accent).child(`L${sk.level}`)),
          ),
        ),
    );
}

function renderSkillsTab(data, t, handlers) {
  const skills = Array.isArray(data?.skills) ? data.skills : [];
  return v_flex()
    .id("inspector-skills-scroll").flex_1().min_h(0).px(12).py(10).gap(8)
    .overflow_y_scrollbar().mode("hover")
    .child(renderStatsCard(data?.stats, t, handlers.onRefresh))
    .child(div().text_size(11.5).font_semibold().text_color(t.muted).child(`全部技能与候选 (${skills.length})`))
    .when(skills.length === 0, (el) => el.child(div().text_size(11).text_color(t.dim).child("暂无技能记录")))
    .children(
      skills.map((sk) => {
        const badgeColor = sk.status === "active" ? t.done : sk.status === "shadow" ? t.accent : t.muted;
        return v_flex().w_full().p(8).gap(4).rounded(8).bg(t.canvas).border(1).border_color(t.border)
          .child(
            h_flex().w_full().items_center().justify_between().gap(6)
              .child(div().min_w(0).truncate().text_size(12).font_semibold().text_color(t.foreground).child(`${sk.skill_slug} v${sk.version}`))
              .child(
                h_flex().items_center().gap(4).flex_none()
                  .child(div().px(5).py(1).rounded(4).bg(t.raised).text_size(10).text_color(badgeColor).child(String(sk.status)))
                  .child(div().px(5).py(1).rounded(4).bg(t.selected).text_size(10).font_semibold().text_color(t.accent).child(`L${sk.level}`)),
              ),
          )
          .child(div().text_size(10.5).text_color(t.dim).child(`${sk.artifact_kind} · scope: ${sk.repo_scope} · runs: ${sk.total_runs ?? 0}`));
      }),
    );
}

function renderDocCard(title, doc, maxChars, t) {
  const text = doc?.exists && doc.preview ? doc.preview : "Not configured yet.";
  return v_flex().w_full().p(9).gap(5).rounded(8).bg(t.canvas).border(1).border_color(t.border)
    .child(
      h_flex().w_full().items_center().justify_between()
        .child(div().text_size(11.5).font_semibold().text_color(t.accent).child(title))
        .child(div().text_size(10).text_color(doc?.exists ? t.done : t.dim).child(doc?.exists ? "loaded" : "default")),
    )
    .when(Boolean(doc?.path), (el) => el.child(div().text_size(9.5).text_color(t.dim).truncate().child(String(doc.path))))
    .child(div().text_size(11).text_color(doc?.exists ? t.foreground : t.dim).child(text.slice(0, maxChars)));
}

function renderMemoryTab(data, t) {
  const files = data?.files ?? {};
  const epSum = data?.episodes_summary ?? { total: 0, verified: 0, pitfall: 0, unverified: 0 };
  const episodes = Array.isArray(data?.recent_episodes) ? data.recent_episodes : [];
  return v_flex()
    .id("inspector-memory-scroll").flex_1().min_h(0).px(12).py(10).gap(8)
    .overflow_y_scrollbar().mode("hover")
    .child(renderDocCard("MEMORY.md", files.memory, 360, t))
    .child(renderDocCard("USER.md", files.user, 260, t))
    .child(
      div().text_size(11.5).font_semibold().text_color(t.muted)
        .child(`最近记忆 (${epSum.total} · verified ${epSum.verified} · pitfall ${epSum.pitfall})`),
    )
    .when(episodes.length === 0, (el) => el.child(div().text_size(11).text_color(t.dim).child("暂无记忆沉淀")))
    .children(
      episodes.map((ep) => {
        const lvlColor = ep.verified_level === "pitfall" ? t.blocked : ep.verified_level === "verified" ? t.done : t.dim;
        return v_flex().w_full().p(8).gap(3).rounded(8).bg(t.canvas).border(1).border_color(t.border)
          .child(
            h_flex().w_full().items_center().justify_between().gap(6)
              .child(div().min_w(0).truncate().text_size(11.5).font_medium().text_color(t.foreground).child(String(ep.title ?? ep.episode_id)))
              .child(div().flex_none().text_size(10).text_color(lvlColor).child(String(ep.verified_level ?? ""))),
          )
          .when(Boolean(ep.summary_md), (el) =>
            el.child(div().text_size(10.5).text_color(t.dim).truncate().child(String(ep.summary_md))),
          );
      }),
    );
}

function renderSoulTab(data, t, handlers) {
  const files = data?.files ?? {};
  const bot = data?.bots?.[0] ?? { id: "main", name: "Herdr Bot", summary_line: "" };
  return v_flex()
    .id("inspector-soul-scroll").flex_1().min_h(0).px(12).py(10).gap(8)
    .overflow_y_scrollbar().mode("hover")
    .child(
      h_flex().w_full().p(9).items_center().justify_between().rounded(8).bg(t.canvas).border(1).border_color(t.border)
        .child(
          v_flex().gap(2).min_w(0)
            .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(String(bot.name ?? "Herdr Bot")))
            .child(div().text_size(10.5).text_color(t.muted).child(`Bot ID: ${bot.id ?? "main"} · 目录指令与人设自动同步至 CLAUDE.md / AGENTS.md`)),
        )
        .child(actionButton("soul-refresh-btn", "刷新", t, false, (_ev, cx) => handlers.onRefresh(cx))),
    )
    .child(renderDocCard("SOUL.md", files.soul, 1200, t));
}

export function renderInspectorBoard(state, t, handlers) {
  const data = state.boardData;
  const activeTab = state.inspectorTab || "home";
  const needsYouCount = data?.board?.needs_you?.length ?? 0;

  return v_flex()
    .size_full().min_h(0).bg(t.background).text_color(t.foreground)
    .child(
      h_flex()
        .w_full().h(36).flex_none().px(8).items_center().justify_between().gap(4)
        .bg(t.chrome).border_b(1).border_color(t.border)
        .child(
          h_flex().items_center().gap(3)
            .child(tabButton("insp-tab-home", "Home", needsYouCount, activeTab === "home", t, (cx) => handlers.onSelectTab("home", cx)))
            .child(tabButton("insp-tab-skills", "Skills", 0, activeTab === "skills", t, (cx) => handlers.onSelectTab("skills", cx)))
            .child(tabButton("insp-tab-memory", "Memory", 0, activeTab === "memory", t, (cx) => handlers.onSelectTab("memory", cx)))
            .child(tabButton("insp-tab-soul", "Soul", 0, activeTab === "soul", t, (cx) => handlers.onSelectTab("soul", cx))),
        )
        .child(
          h_flex()
            .id("inspector-close-btn").size(24).flex_none().items_center().justify_center().rounded(6)
            .text_size(13).text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
            .cursor_pointer().tooltip("Hide Inspector panel")
            .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
            .on_click((_ev, cx) => handlers.onClose(cx))
            .child("×"),
        ),
    )
    .child(
      activeTab === "skills"
        ? renderSkillsTab(data, t, handlers)
        : activeTab === "memory"
          ? renderMemoryTab(data, t)
          : activeTab === "soul"
            ? renderSoulTab(data, t, handlers)
            : renderHomeTab(data, state, t, handlers),
    );
}
