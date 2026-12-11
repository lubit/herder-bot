import { div } from "gpui-kit";
import { v_flex, h_flex, Button, Textarea, Scrollbar, v_virtual_list } from "gpui-base";
import {
  connectionDotColor,
  estimateMessageHeight,
  renderMessageRow,
  renderCardsTray,
  renderMentionBar,
  renderCorrectionBar,
} from "./cards.js";

function renderEmptyTimeline(connectionState, t) {
  const hint = connectionState === "connected"
    ? "Connected · Ask anything, @ to mention spaces or agents"
    : connectionState === "connecting" || connectionState === "authenticating"
      ? "Connecting to herdr-botd..."
      : connectionState === "checking"
        ? "Herdr Bot Thread ready"
        : "Offline · Waiting for herdr-botd";
  return v_flex()
    .size_full().items_center().justify_center().px(20).gap(6)
    .child(div().text_size(13).font_medium().text_color(t.muted).child("Herdr Bot"))
    .child(div().text_size(12).text_color(t.dim).child(hint))
    .child(div().text_size(11).text_color(t.dim).opacity(0.8).child("Enter 发送 · Shift+Enter 换行 · 点击右上角 >_ 切换真终端"));
}

export function renderThreadView(state, inputState, scrollHandle, t, handlers) {
  const dotColor = connectionDotColor(state.connectionState, t);
  const totalH = state.size?.height > 0 ? state.size.height : 640;
  const mentions = state.mentions ?? [];
  const cards = state.cards ?? [];
  const messages = state.messages ?? [];
  const epTotal = state.boardData?.episodes_summary?.total ?? 0;

  const headerH = 38;
  const cardsH = cards.length > 0 ? Math.min(180, cards.length * 90) : 0;
  const quoteH = state.selectionQuote ? 40 : 0;
  const mentionH = mentions.length > 0 ? 38 : 0;
  const composerH = 128;
  const reserved = headerH + cardsH + quoteH + mentionH + composerH;
  const rawH = Math.max(64, totalH - reserved);
  const listHeight = Number.isFinite(rawH) && rawH > 0 ? rawH : 320;

  const listBody = messages.length === 0
    ? v_flex().relative().w_full().h(listHeight).bg(t.surface)
        .child(renderEmptyTimeline(state.connectionState, t))
    : v_flex().relative().w_full().h(listHeight).bg(t.surface)
        .child(
          v_virtual_list(
            "bot-thread-msgs",
            messages.length,
            messages.map((m) => estimateMessageHeight(m)),
            (index) => messages[index]?.id ?? `row-${index}`,
            (range) => {
              const rows = [];
              for (let i = range.start; i < range.end; i += 1) {
                const msg = messages[i];
                if (msg) rows.push(renderMessageRow(msg, state.selectedMsgId, t, handlers.onSelectionChange));
              }
              return rows;
            },
          )
            .size_full()
            .track_scroll(scrollHandle)
            .on_item_click((key, clickCx) => handlers.onSelectMessage(key, clickCx)),
        )
        .child(Scrollbar.vertical("bot-thread-msgs").absolute().inset_0());

  return v_flex()
    .size_full().bg(t.surface).text_color(t.foreground)
    .child(
      h_flex()
        .w_full().h(headerH).flex_none().px(12).items_center().justify_between().gap(8)
        .bg(t.chrome).border_b(1).border_color(t.border)
        .child(
          h_flex().items_center().gap(6).min_w(0)
            .child(div().w(7).h(7).rounded_full().flex_none().bg(dotColor))
            .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child("Herdr Bot"))
            .child(div().text_size(12).text_color(t.dim).child("›"))
            .child(div().min_w(0).truncate().text_size(12.5).text_color(t.muted).child(String(state.threadTitle || "Home Chat"))),
        )
        .child(
          h_flex().items_center().gap(6).flex_none()
            .when(Boolean(state.statusNote), (el) =>
              el.child(div().text_size(10.5).text_color(t.dim).truncate().child(String(state.statusNote))),
            )
            .child(
              Button.new("thread-open-terminal")
                .px(8).py(3).rounded(6).bg(t.raised).border(1).border_color(t.border)
                .text_size(11).text_color(t.foreground).hover((s) => s.bg(t.hover).border_color(t.accent))
                .on_click((_ev, cx) => handlers.onOpenInTerminal(cx))
                .child(">_ Open in Terminal"),
            )
            .child(
              Button.new("thread-toggle-board")
                .px(8).py(3).rounded(6)
                .bg(state.inspectorOpen ? t.selected : t.raised)
                .border(1).border_color(state.inspectorOpen ? t.accent : t.border)
                .text_size(11).text_color(state.inspectorOpen ? t.accent : t.muted)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_ev, cx) => handlers.onToggleBoard(cx))
                .child("◫ Board"),
            )
            .child(
              Button.new("thread-new-btn")
                .px(7).py(3).rounded(6).bg(t.raised).border(1).border_color(t.border)
                .text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_ev, cx) => handlers.onNewThread(cx))
                .child("New"),
            ),
        ),
    )
    .child(listBody)
    .when(Boolean(state.selectionQuote), (el) =>
      el.child(renderCorrectionBar(state.selectionQuote, t, handlers.onSubmitCorrection, handlers.onCancelCorrection)),
    )
    .when(cards.length > 0, (el) => el.child(renderCardsTray(cards, t, handlers.cardHandlers)))
    .when(mentions.length > 0, (el) => el.child(renderMentionBar(mentions, t, handlers.onPickMention)))
    .child(
      v_flex()
        .w_full().flex_none().px(12).py(10).bg(t.surface)
        .child(
          v_flex()
            .w_full().p(8).gap(6).rounded(10).bg(t.background).border(1).border_color(t.input)
            .child(
              Textarea.new(inputState)
                .w_full().bg(t.background).text_color(t.foreground).text_size(12.5)
                .token((tokCtx) =>
                  div().px(5).py(1).rounded(4).bg(t.selected).text_color(t.accent).text_size(11)
                    .child(tokCtx.token.label ?? tokCtx.token.text),
                ),
            )
            .child(
              h_flex().w_full().items_center().justify_between().gap(6)
                .child(
                  h_flex().items_center().gap(6).min_w(0)
                    .child(
                      div().px(6).py(2).rounded(5).bg(t.hover).text_size(10).text_color(t.muted)
                        .child(`记忆 ${epTotal}`),
                    )
                    .child(div().min_w(0).truncate().text_size(10).text_color(t.dim).child(`seq ${state.lastSeq} · @space / @agent`)),
                )
                .child(
                  Button.new("thread-send-btn")
                    .px(10).py(4).rounded(6).flex_none()
                    .bg(t.solid).text_size(11).font_medium().text_color(t.solid_foreground)
                    .hover((s) => s.bg(t.accent))
                    .on_click((_ev, cx) => handlers.onSend(cx))
                    .child("Send"),
                ),
            ),
        ),
    );
}
