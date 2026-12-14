import { div } from "gpui-kit";
import { v_flex, h_flex, Button } from "gpui-base";
import { connectionDotColor, threadDotColor } from "./cards.js";
import { formatProviderModel, normalizeModelConfig, pickDefaultModelForProvider } from "./workspace-state.js";

const HIGHLIGHTS = [
  ["✦ 网关优先与多后端热切", "默认网关 API 优先，无配置自动回退本机 CLI；终端内支持 /model 实时热切后端引擎与模型。"],
  ["✦ 流式对话与全军记忆", "内置流式输出、思考预览与等待动效，自动装配 SOUL.md、MEMORY.md、projects.md 与跨会话记忆。"],
  ["✦ 沙箱 Worker 与看板闭环", "通过 /dispatch 派发独立 Worktree Worker，右侧 Board 统一承接 Needs you 审批与回执唤醒。"],
];

function renderProviderSelector(modelConfig, activeProvId, curModel, providerModels, t, handlers) {
  const providers = modelConfig.providers;
  const viewing = providers.find((p) => p.id === activeProvId) ?? providers[0];
  const models = ["", ...(viewing?.models ?? []).filter((m) => m !== "")];

  return v_flex()
    .w_full().p(10).gap(8).rounded(8).bg(t.background).border(1).border_color(t.border)
    .child(div().text_size(11).font_semibold().text_color(t.muted).child("选择 Agent 运行时与模型"))
    .child(
      h_flex().w_full().flex_wrap().items_center().gap(6).children(
        providers.map((p) => {
          const chosen = p.id === viewing?.id;
          const unconfigured = p.id === "gateway" && !p.installed;
          const unavailableSuffix = unconfigured ? "(未配置)" : "(未安装)";
          const unavailableTip = unconfigured ? `${p.label} 未配置网关凭证` : `${p.label} 未安装`;
          return h_flex()
            .id(`launcher-prov-${p.id}`)
            .h(26).px(9).gap(6).flex_none().items_center().rounded(6)
            .bg(chosen ? t.selected : t.raised)
            .border(1).border_color(chosen ? t.accent : t.border)
            .text_size(11.5).text_color(!p.installed ? t.dim : chosen ? t.accent : t.foreground)
            .when(p.installed, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
            .when(!p.installed, (el) => el.opacity(0.55))
            .tooltip(p.installed ? (chosen ? `当前已选 ${p.label}` : `切换到 ${p.label}`) : unavailableTip)
            .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
            .on_click((_ev, cx) => {
              if (!p.installed || p.id === viewing?.id) return;
              handlers.onSelectProviderModel(p.id, pickDefaultModelForProvider(p, providerModels), cx);
            })
            .child(div().w(6).h(6).rounded_full().flex_none().bg(p.installed ? (chosen ? t.done : t.muted) : t.idle))
            .child(p.installed ? p.label : `${p.label} ${unavailableSuffix}`);
        }),
      ),
    )
    .when(Boolean(viewing && models.length > 1), (el) =>
      el.child(
        h_flex().w_full().flex_wrap().items_center().gap(5).children(
          models.map((m) => {
            const label = m || "auto";
            const isChosen = (curModel || "") === m;
            return Button.new(`launcher-model-${viewing.id}-${label}`)
              .px(8).py(2).rounded(5).text_size(10.5)
              .bg(isChosen ? t.solid : t.raised)
              .text_color(isChosen ? t.solid_foreground : t.foreground)
              .border(1).border_color(isChosen ? t.solid : t.border)
              .hover((s) => s.bg(isChosen ? t.accent : t.hover))
              .disabled(!viewing.installed)
              .on_click((_ev, cx) => {
                if (isChosen) return;
                handlers.onSelectProviderModel(viewing.id, m, cx);
              })
              .child(label);
          }),
        ),
      ),
    );
}

function statusBadgeText(runtime, connectionState) {
  if (runtime.status === "starting") return "正在启动终端...";
  if (runtime.isLive) return `运行中 · ${runtime.terminalId}`;
  if (connectionState === "disconnected") return "daemon 未连接";
  if (runtime.status === "failed") return "启动失败";
  return "终端未运行";
}

export function renderLauncherPanel(state, t, handlers) {
  const modelState = state.modelConfigState ?? { loaded: false, config: normalizeModelConfig(state.modelConfig) };
  const modelConfig = normalizeModelConfig(modelState.config);
  const runtime = state.runtime ?? { status: "stopped", isLive: false, hasHistory: false, error: null };
  const useActive = modelState.loaded || !runtime.provider;
  const chosenProvider = useActive ? modelConfig.active.provider : runtime.provider;
  const chosenModel = useActive ? modelConfig.active.model : (typeof runtime.model === "string" ? runtime.model : "");
  const engineLabel = formatProviderModel(chosenProvider, chosenModel, modelConfig.providers);
  const starting = runtime.status === "starting";
  const dot = runtime.isLive || starting
    ? threadDotColor(runtime.status, runtime.isLive, t)
    : connectionDotColor(state.connectionState, t);
  const epTotal = state.boardData?.episodes_summary?.total ?? 0;

  return v_flex()
    .size_full().min_h(0).bg(t.surface).text_color(t.foreground)
    .child(
      h_flex()
        .w_full().h(38).flex_none().px(12).items_center().justify_between().gap(8)
        .bg(t.chrome).border_b(1).border_color(t.border)
        .child(
          h_flex().items_center().gap(6).min_w(0)
            .child(div().w(7).h(7).rounded_full().flex_none().bg(dot))
            .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child("Herdr Bot"))
            .child(div().text_size(12).text_color(t.dim).child("›"))
            .child(div().min_w(0).truncate().text_size(12.5).text_color(t.muted).child(String(state.threadTitle || "Home Chat")))
            .when(Boolean(state.activeSpace?.name), (el) =>
              el.child(
                div().px(6).py(1).rounded(5).bg(t.raised).border(1).border_color(t.border)
                  .text_size(10.5).text_color(t.dim)
                  .child(`@space:${state.activeSpace.name}${state.activeSpace.branch ? ` · ${state.activeSpace.branch}` : ""}`),
              ),
            ),
        )
        .child(
          h_flex().items_center().gap(6).flex_none()
            .child(div().px(6).py(2).rounded(5).bg(t.hover).text_size(10.5).text_color(t.muted).child(`记忆 ${epTotal}`))
            .child(
              Button.new("launcher-new-thread")
                .px(7).py(3).rounded(6).bg(t.raised).border(1).border_color(t.border)
                .text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_ev, cx) => handlers.onNewThread(cx))
                .child("New"),
            ),
        ),
    )
    .child(
      v_flex()
        .id("bot-launcher-scroll").flex_1().min_h(0).w_full().px(24).py(20)
        .items_center().justify_center().overflow_y_scrollbar()
        .child(
          v_flex()
            .w_full().max_w(540).p(18).gap(12).rounded(11)
            .bg(t.canvas).border(1).border_color(t.border)
            .child(
              h_flex().w_full().items_center().justify_between().gap(8)
                .child(
                  v_flex().gap(2).min_w(0)
                    .child(div().text_size(15).font_semibold().text_color(t.foreground).truncate().child(String(state.threadTitle || "Home Chat")))
                    .child(div().text_size(11.5).text_color(t.muted).child(`Herdr Bot CLI 终端工作台 · ${engineLabel}`)),
                )
                .child(
                  div().px(8).py(3).rounded(6).bg(t.raised).border(1).border_color(t.border)
                    .text_size(10.5).text_color(runtime.status === "failed" ? t.blocked : starting ? t.working : t.muted)
                    .child(statusBadgeText(runtime, state.connectionState)),
                ),
            )
            .when(Boolean(runtime.error), (el) =>
              el.child(
                v_flex().w_full().p(9).gap(3).rounded(7).bg(t.raised).border(1).border_color(t.blocked)
                  .child(div().text_size(11).font_semibold().text_color(t.blocked).child("无法打开终端会话"))
                  .child(div().text_size(11).text_color(t.foreground).child(String(runtime.error))),
              ),
            )
            .when(!runtime.error && state.connectionState === "disconnected", (el) =>
              el.child(
                div().w_full().p(9).rounded(7).bg(t.raised).border(1).border_color(t.border)
                  .text_size(11).text_color(t.muted)
                  .child("herdr-botd 守护进程未连接。请确认已运行 `hc-bot daemon start`，然后点击下方启动。"),
              ),
            )
            .child(renderProviderSelector(modelConfig, chosenProvider, chosenModel, state.providerModels, t, handlers))
            .child(
              h_flex().w_full().items_center().justify_between().gap(8)
                .child(
                  h_flex().items_center().gap(8)
                    .child(
                      Button.new("launcher-start-resume")
                        .px(14).py(5).rounded(7)
                        .bg(t.solid).border(1).border_color(t.solid)
                        .text_size(12).font_medium().text_color(t.solid_foreground)
                        .hover((s) => s.bg(t.accent).border_color(t.accent))
                        .disabled(starting)
                        .on_click((_ev, cx) => handlers.onLaunch({ resume: true, explicitModel: true }, cx))
                        .child(starting ? "正在启动 Bot CLI..." : runtime.hasHistory ? "▶ 启动 / 续接 Bot CLI" : "▶ 启动 Bot CLI"),
                    )
                    .when(Boolean(runtime.hasHistory && !starting), (el) =>
                      el.child(
                        Button.new("launcher-start-fresh")
                          .px(10).py(5).rounded(7)
                          .bg(t.raised).border(1).border_color(t.border)
                          .text_size(11.5).text_color(t.foreground)
                          .hover((s) => s.bg(t.hover).border_color(t.accent))
                          .on_click((_ev, cx) => handlers.onLaunch({ resume: false, explicitModel: true }, cx))
                          .child("↻ 全新会话"),
                      ),
                    ),
                )
                .child(
                  Button.new("launcher-refresh-btn")
                    .px(9).py(5).rounded(7).bg(t.raised).border(1).border_color(t.border)
                    .text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .on_click((_ev, cx) => handlers.onRefresh(cx))
                    .child("刷新状态"),
                ),
            )
            .child(
              v_flex().w_full().pt(4).gap(6).border_t(1).border_color(t.border).children(
                HIGHLIGHTS.map(([heading, desc]) =>
                  v_flex().w_full().gap(1)
                    .child(div().text_size(11).font_medium().text_color(t.foreground).child(heading))
                    .child(div().text_size(10.5).text_color(t.dim).child(desc)),
                ),
              ),
            ),
        ),
    );
}
