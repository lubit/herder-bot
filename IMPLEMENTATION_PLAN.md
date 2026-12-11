# Herdr Bot 可落地分阶段执行计划（IMPLEMENTATION_PLAN）

> **关联技术方案**：`./TECHNICAL_DESIGN.md`  
> **工程铁律**：TDD 先行（先写失败测试再写最小实现，覆盖率 ≥ 80%）、增量小步提交、`herdr-core` 零侵入、每个 Stage 均可独立编译运行与端到端验收。

---

## 0. 目标工程目录结构（`herdr-bot/`）

```text
herdr-bot/
├── package.json                    # Bun + TypeScript + Vitest/bun:test 配置
├── tsconfig.json
├── TECHNICAL_DESIGN.md             # 总体技术方案
├── IMPLEMENTATION_PLAN.md          # 本执行计划（随进度更新 Status）
├── bin/
│   ├── hc-bot.ts                   # 统一 CLI 入口（chat / mem / skill / worker / mcp / daemon）
│   └── hc-bot-wrap.ts              # 受信任沙箱包装器（剥离 HC_SOCKET + 挂载尝试目录）
├── src/
│   ├── core/
│   │   ├── config.ts               # ~/.config/herdr-core/bots/ 与状态路径加载
│   │   ├── db.ts                   # bun:sqlite WAL 初始化、迁移与事务封装
│   │   ├── hc-client.ts            # 对接本机/远端 hc CLI & events.subscribe 适配器
│   │   └── redact.ts               # 整词边界 DLP 脱敏器（防误伤邮箱/域名）
│   ├── chat/
│   │   ├── channel.ts              # ChannelAdapter 接口与 #0 herdr_local 实现
│   │   ├── brain.ts                # 单一受控对话引擎（Prompt Cache 冻结前缀 + 流式事件）
│   │   └── server.ts               # 127.0.0.1 HTTP + WebSocket（首帧 Token 鉴权 + after_seq 补拉）
│   ├── memory/
│   │   ├── harvester.ts            # Tier A(JSONL) + Tier B(Git 真值) + Tier C(纠偏检测)
│   │   ├── backfill.ts             # Claude / Codex / Agy 存量历史一键回补
│   │   ├── distiller.ts            # 零工具只读模型异步提炼 Episode / USER / Knowledge + Git 提交
│   │   ├── search.ts               # SQLite FTS5 + 仓库权重 + 30天半衰期混合召回 + 级联 forget
│   │   └── mcp-server.ts           # Day-1 反哺全军的 stdio MCP Server
│   ├── worker/
│   │   ├── dispatcher.ts           # Worktree 准备、实例指纹对账、Keep 接管免回收联动
│   │   └── reply.ts                # `hc-bot reply` 暂存区原子写与 Outbox 入库
│   └── evolution/
│       ├── proposer.ts             # 重复模式(≥2次)与纠偏聚类 -> skills/_candidates/
│       ├── evaluator.ts            # 留出集隔离回放、Oracle 执行器与 Shadow 影子对比
│       └── autonomy.ts             # L1->L4 按域晋升门禁、Correction Delta 提取与一票熔断回滚
├── mod/
│   └── bot-chat/                   # 安装/软链至 ~/.config/herdr-app/mods/bot-chat/
│       ├── mod.json                # place: "right", focusable: true, palette 动作
│       ├── main.js                 # GPUI 主视图（v_virtual_list + TextView.markdown + TextareaState）
│       └── cards.js                # Worker Peek/Keep 卡片、Needs You 卡、成长提案卡
├── hooks/
│   ├── claude-hook.sh              # SessionStart / Stop / SubagentStop -> botd.sock
│   ├── codex-hook.sh
│   └── agy-hook.sh
└── tests/
    ├── unit/                       # redact / db / search / autonomy / instance-guard 单测
    ├── integration/                # harvester / ws-resume / worker-sandbox / evaluator 集成测试
    └── e2e/                        # 真实 hc 终端 + herdr-app check/shot 端到端验收脚本
```

---

## Stage 1: 内生对话底座与原生 GPUI `mods/bot-chat`（满足诉求 0 MVP）

**Goal**: 在零改动 `herdr-core` 的前提下，跑通常驻守护进程 `herdr-botd`、幂等对话账本、`hc-bot chat` CLI 与 Herdr 原生右侧面板 `mods/bot-chat/`，实现跨 Space 随叫随到、关窗/重启不断线的多轮流式对话。

**Success Criteria**:
- `hc-bot daemon start` 启动并在 `~/.local/state/herdr-bot/endpoint.json`（`0600`）生成鉴权端点，`botd.sqlite` 开启 WAL 模式完成初始化。
- `herdr-app check ~/.config/herdr-app/mods/bot-chat` 零报错通过；`herdr-app status` 无 `error`；`herdr-app shot` 截图确认明暗主题渲染正常。
- 在 `mods/bot-chat` 发送带 `@space` 上下文的多轮消息可实时流式显示 Markdown 回复（`.raw_html(false)`）；强杀并重启 `herdr-botd` 或重载窗口后，历史消息通过 `after_seq` 游标无损恢复，零重复、零丢失。
- 固定注入 `SOUL.md` + 冻结版 `MEMORY.md` 前缀，同一会话内多轮追问不触发前缀缓存失效。

**Tests**:
- `tests/unit/db-chat.test.ts`：验证 `(chat_id, client_msg_id)` 幂等提交（同键同文返回原 `turn_id`，同键异文抛冲突）、同一 `chat_id` 串行队列与重启后 `running -> interrupted` 状态收敛。
- `tests/integration/ws-stream.test.ts`：验证 WebSocket 无首帧 Token 拒绝连接、首帧鉴权通过后流式推送 `delta`、模拟断线后携带 `after_seq` 精确补齐缺失事件。
- `tests/e2e/mod-check.test.ts`：自动执行 `herdr-app check` 并校验退出码为 0。

**Status**: Complete

---

## Stage 2: 全域 Agent 工作无感采集、历史回补与透明记忆检索（满足诉求 1 MVP — 达成 L1 观察学徒）

**Goal**: 打通覆盖本机所有启用 Space（Claude Code / Codex / Antigravity 及子 Agent）的实时增量采集与存量历史回补，结合 Git 真值锚点与整词 DLP 脱敏，沉淀为四层可读 Markdown + SQLite FTS5 记忆库，让 Bot 成为“记得所有 Agent 工作”的 L1 学徒。

**Success Criteria**:
- 执行 `hc-bot mem backfill --days 14` 可安全扫描并脱敏导入本机 `~/.claude/projects`、`~/.codex/sessions` 与 Antigravity 存量会话，按 `(source_id, inode_gen, byte_offset)` 幂等落盘，重跑零重复。
- 安装轻量 Hook 后，在 3 个真实 Space 分别运行 Claude、Codex、Agy（含子 Agent）并关闭终端，后台零工具提炼器自动生成带 `verified | pitfall | unverified` 标签及 Git Commit 证据的 `episodes/YYYY-MM/*.md`，并更新 `USER.md` 与 `knowledge/<repo>.md`（自动生成本地 Git Commit，支持 `hc-bot mem undo`）。
- 标记为 `memory = off` 的私密 Space 零采集；包含模拟 API Key / 私钥的对话在落盘前 100% 被脱敏，且普通邮箱/域名完好无损。
- 在 `mods/bot-chat` 提问跨 Space 历史问题（如“上次在某模块修单测踩了什么坑？”），Bot 能在 1 秒内通过 FTS5 召回对应 Episode 并附上出处文件与核验日期。

**Tests**:
- `tests/unit/redact.test.ts`：覆盖 OpenAI/Anthropic/GitHub/AWS/Slack/Bearer/PEM 等 15 种密钥脱敏正例，以及含相似子串的邮箱、URL、代码标识符零误伤反例。
- `tests/integration/harvester-tail.test.ts`：模拟 JSONL 追加写、文件截断轮转、进程崩溃重启游标续读，以及用户打断纠偏（`user_correction`）高优识别。
- `tests/integration/memory-search-forget.test.ts`：验证中英混合 + 错误码精确匹配召回、同仓库加权、30 天时间衰减排序，以及 `hc-bot mem forget` 级联删除索引与摘要。

**Status**: Complete

---

## Stage 3: 全军记忆反哺（MCP/CLI）与安全隔离 Worker 委派（达成 L2 影子副驾）

**Goal**: 让沉淀的全域记忆在 Day 1 直接反哺所有新开的普通 Agent 会话；同时打通 Bot Brain 通过 Trusted Wrapper 在独立 git worktree 派发 Claude/Codex/Agy Worker 的闭环，支持在 Chat 卡片一键 `Peek` / `Keep` 接管现场。

**Success Criteria**:
- `hc-bot mcp` 作为标准 stdio MCP 服务接入 Claude Code / Codex / Agy，任意新开终端调用 `repo_pitfalls` / `memory_search` 可实时拿到同仓库历史避坑指南与 `USER.md` 偏好。
- 在 `mods/bot-chat` 下达研发需求，L2 Bot 生成执行计划卡；用户点击 `[确认派发]` 后，`botd` 在 `~/.herdr/worktrees/<repo>/...` 创建独立分支并经 `hc-bot-wrap` 启动真 Ghostty 终端。
- **安全隔离实测**：Worker 沙箱内执行 `hc ls` 或尝试读取 `~/.ssh` / 宿主机 `HC_SOCKET` 被物理拒绝；Worker 通过 `hc-bot reply --text-file -` 将结果与 Diff 摘要干净回传至 Bot Chat。
- **接管防误杀实测**：用户在卡片点击 `Keep` 接管 Worker 终端后，`human_kept = 1`，后台 `idle_ttl` 回收器绝不误杀该终端；模拟终端退化为裸 shell 时，实例指纹校验自动阻断消息投递。

**Tests**:
- `tests/unit/instance-guard.test.ts`：模拟同地址 `t9` 在 Core 重启后 `created_ms` / `foreground` 变化为裸 `zsh`，验证投递与控制立即拦截并标 `stale_session`。
- `tests/integration/worker-sandbox.test.ts`：验证 `hc-bot-wrap` 内 `HC_SOCKET` 不存在、跨目录写失败、专属暂存目录 `hc-bot reply` 原子重命名成功、以及 `human_kept` 免回收语义。
- `tests/integration/mcp-recall.test.ts`：通过标准 MCP JSON-RPC 客户端验证 `memory_search` 与 `repo_pitfalls` 响应延迟 `< 100ms`。

**Status**: Complete

---

## Stage 4: 自进化飞轮——能力结晶、独立验证门禁与 L3 受监督主刀（满足诉求 2 核心）

**Goal**: 实现从历史 `episodes` 与 `user_correction` 自动聚类提炼 4 类候选能力（`Script` / `SOP` / `Skill` / `Routing Rule`），经留出集回放与影子运行验证后通过「成长提案卡」发布，并支持按任务域晋升至 **L3（自主拆解编码自测，仅合并/高危门控停 `Needs You`）** 及失败自动回滚。

**Success Criteria**:
- 针对至少 `≥2` 次重复出现的真实排障/开发模式或明确用户纠偏，Proposer 自动在 `skills/_candidates/<slug>/` 生成含必填 `oracle_cmd` 的候选包（Proposer 进程物理无权写正式 `skills/` 目录）。
- Evaluator 在隔离副本上对历史留出集（正例 + 跨仓库反例）运行 `oracle_cmd`，通过后在 `mods/bot-chat` 渲染「成长提案卡」；支持一键 `[采纳]`、`[编辑]`、`[忽略]`。
- 在已升入 **L3** 的 `skill_slug × repo_scope` 域内，用户在 Chat 一句话提需求，Bot 自主检索记忆 → 匹配 Skill → 派 Worker 编码 + 跑通 `oracle_cmd` 测试 → 在最终提交 PR / 合并门控处生成 `Needs You` 卡片等待拍板。
- **自愈与熔断实测**：人为制造一次 `oracle_cmd` 失败或手动修改打回 Bot 补丁，系统立即将该域从 L3 熔断降回 L2、原子切回上一有效 Skill 版本，并提取 `Correction Delta` 写入回归集。

**Tests**:
- `tests/unit/autonomy-state-machine.test.ts`：遍历 L1→L2→L3→L4 晋升计数门槛、跨仓库作用域隔离（A 仓 L3 不越权到 B 仓）、以及任一失败/回滚触发的一票降级与版本回退。
- `tests/integration/evaluator-holdout.test.ts`：验证提炼器无法读取留出集、缺少 `oracle_cmd` 的候选一律拒收、反例误触发被拦截、Shadow 模式对比日志准确落库。
- `tests/integration/correction-delta.test.ts`：给定 `bot_commit` 与用户修正后的 `final_commit`，验证差异自动归档为新回归样本。

**Status**: Complete

---

## Stage 5: L4 认证领域独立闭环、需求覆盖率度量与外部 IM 扩展（满足终极愿景）

**Goal**: 对连续高通过率的成熟任务域开放 **L4 端到端独立交付**，建立「用户真实需求独立解决率」追踪面板指引后续优先进化方向；并通过既有 `ChannelAdapter` 零重构挂接外部 IM（飞书 / Slack 出站长连接）。

**Success Criteria**:
- 连续 `≥5` 次零回滚、人工改写率 `<10%` 的 L3 能力域经用户确认晋升 L4 后，能对同类需求端到端独立完成（拆解 → 隔离 worktree 实现 → Oracle 验收 → 交付干净分支与报告），并提供一键撤销脚本。
- `hc-bot stats` 与 `mods/bot-chat` 成长看板清晰输出各需求类别的：**独立完成率、平均人工介入次数、一次验收通过率、高频卡点 Top 5**（驱动下一轮针对性进化）。
- 新增 `FeishuAdapter` / `SlackSocketAdapter` 实现 `ChannelAdapter`（纯出站长连接、15s 未读防打扰宽限期、L1/L2 出境密级 + DLP 脱敏），在手机端向同一个 Bot 发消息即可复用完全相同的记忆库与 L1~L4 能力，Bot 内核代码零改动。

**Tests**:
- `tests/integration/l4-end-to-end.test.ts`：在测试仓库跑通 L4 认证任务从需求输入、Worker 实现、Oracle 全绿到交付报告的全无人介入闭环，以及模拟测试挂掉自动回滚至 L3。
- `tests/integration/im-adapter.test.ts`：模拟外部 IM 重投事件去重、15s 内已在 Herdr 窗口已读自动取消外发通知、L1 元数据模式零正文泄漏、以及非白名单用户拦截。

**Status**: Complete

---

## 附：并行开工拆分建议（可直接交由多 Agent 并行推进 Stage 1 & 2）

启动开发时，可按以下 3 个无文件冲突的独立模块并行派发 Worker：

| 并行通道 | 负责目录范围（Target） | 交付物与验收标准（Acceptance） | 推荐 Agent |
|---|---|---|---|
| **Track A：存储账本与 DLP 底座** | `src/core/{db,config,redact}.ts`, `tests/unit/{db-chat,redact}.test.ts` | 完成 `botd.sqlite` 全量 DDL 迁移、幂等对话事务与 15 类密钥整词脱敏器；单测覆盖率 ≥ 90% 全绿 | **Codex** |
| **Track B：全域采集与 FTS5 记忆引擎** | `src/memory/*`, `hooks/*`, `tests/integration/{harvester-tail,memory-search-forget}.test.ts` | 完成 Claude/Codex/Agy JSONL 游标追尾、`backfill`、Git 真值关联与 FTS5 混合检索；集成测试全绿 | **Claude** |
| **Track C：WS 服务与原生 GPUI `mods/bot-chat`** | `src/chat/*`, `mod/bot-chat/*`, `tests/integration/ws-stream.test.ts` | 完成首帧鉴权 WS 流式服务与 GPUI 聊天面板；通过 `herdr-app check` 与断线续传测试 | **Antigravity / Claude** |

---

## Stage 6: 对标 Orca Bots（`https://orca.dev/bots`）原生三栏工作台与 Terminal 协同升级

**Goal**: 像素级对标 `orca.dev/bots` 的 Agent IDE 三栏交互范式，结合 Herdr 原生 Ghostty 真终端优势，重构为**「左栏 Bots 树形导航（位于 Spaces/Agents 之上） + 中栏 Tab 化主会话 / 一键切真 Terminal + 右栏可折叠四态看板 Inspector（Needs you / In progress / Planned / Closed / Skills & Memory）」**。

### 对标架构映射（Orca Bots → Herdr Bot）
1. **左栏（Left Sidebar：`Bots` → `Spaces` → `Agents`）**：
   - 不在左栏塞聊天气泡或输入框；顶部为紧凑 `Bots` 树：
     - Bot 主行：`[▾] [●] Herdr Bot` + 状态摘要（如 `1 needs you` / `2 working`，折叠时显示单行最新结论）+ 待办角标。
     - 展开子项：`Home Chat`（其下缩进挂载由该会话派发的实时 Git Worktree Worker 终端，如 `├─ fix-safari-tap 6m`，点击直接 `pane.focus` / `terminal.peek` 跳到活终端现场）以及各专题/外部渠道 Thread 列表（点击在中栏打开/切换对应 Tab）。
   - 窄轨模式（`< 160px`）：自动切换为极简图标与红点角标。
2. **中栏（Center Workspace：原生 Terminal Tab 与结构化 Thread Tab 无缝共存）**：
   - 点击左栏 `Home Chat` 或专题 Thread，在中栏打开独立 Tab（`role: "thread"`，面包屑顶栏 `Herdr Bot › Home Chat` + 内联动作胶囊 `Started worker...` / `Added #41 to In progress` + 底部圆角输入卡 `@space/@agent`）；
   - 顶栏与左栏均提供一键 `[>_ Terminal]` 动作：直接在右侧分屏或新 Tab 启动 `hc-bot tui` 原生 Ghostty 交互终端（支持 OSC 7501 状态上报、流式对话与 `/board`、`/workers`、`/recall`、`/skills`、`/stats` 命令）；点击任何 Worker 直接在真终端接管现场（*"When it needs you, it's one tab away"*）。
3. **右栏（Right Collapsible Inspector：`Home | Skills | Memory` + 原生 `Files | Changes`）**：
   - `Home` 页签完整对齐 Orca 右侧看板：**`Needs you`**（含一键审批/采纳按钮）→ **`In progress`** → **`Planned`** → **`Closed`** 四态分组工作项（`#id + 标题 + 相对时间`），底部展示活跃技能与独立完成率。
   - `Skills` / `Memory` 页签直接透明检视 `SOUL.md`、`MEMORY.md`、`USER.md`、L1~L4 技能等级与近期 `verified | pitfall` 记忆档案。

### 双 Agent 并行分工（零文件冲突）
| 并行通道 | 负责范围（Exclusive Target） | 核心交付与验收标准 | 执行 Agent |
|---|---|---|---|
| **Track D：看板领域模型、原生 TUI 与生态集成** | `src/core/{orca-board,herdr-integration}.ts`, `src/chat/tui.ts`, `tests/unit/{orca-board,herdr-integration}.test.ts`, `tests/integration/bot-tui.test.ts` | 完成多 Bot 树与四态看板聚合器、`programs.json` & `templates/herdr-bot.md` 非破坏注册器、以及支持 OSC 7501 与 `/board` 的 `hc-bot tui` 终端客户端；单测/集成测试覆盖率 ≥ 85% 全绿 | **Codex (`bot-codex`)** |
| **Track E：三栏 GPUI 模块集群、Board API 与实机布局** | `src/chat/{board-routes,server}.ts`, `bin/hc-bot.ts`, `mod/bot-chat/{mod.json,main.js,sidebar-tree.js,thread-view.js,inspector-board.js,cards.js}`, `scripts/sync-mod.sh`, `~/.config/herdr-app/layouts/herdr-bot.json`, `tests/e2e/*` | 完成 `/v1/orca/board` API、`sidebar`/`thread`/`inspector` 三态 GPUI 视图与 `herdr-bot` 三栏布局热加载；通过 `herdr-app check`、`herdr-app status` 零报错与 `herdr-app shot` 实机视觉核验 | **Antigravity (`bot-agy`)** |

**Status**: Complete
