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
│   │   ├── tui.ts                  # 原生交互 TUI 客户端（流式对话 + OSC 7501 + Slash 命令）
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
├── hooks/
│   ├── claude-hook.sh              # SessionStart / Stop / SubagentStop -> botd.sock
│   ├── codex-hook.sh
│   └── agy-hook.sh
└── tests/
    ├── unit/                       # redact / db / search / autonomy / instance-guard 单测
    ├── integration/                # harvester / ws-resume / worker-sandbox / evaluator 集成测试
    └── e2e/                        # 真实 daemon + CLI + MCP 端到端验收脚本
```

---

## Stage 1: 内生对话底座与原生 TUI 交互（满足诉求 0 MVP）

**Goal**: 在零改动 `herdr-core` 的前提下，跑通常驻守护进程 `herdr-botd`、幂等对话账本、`hc-bot chat` CLI 与原生终端 TUI（`hc-bot tui`），实现跨 Space 随叫随到、关窗/重启不断线的多轮流式对话。（注：历史早期探索的桌面视图模块已移除，统一收敛为纯 TUI 实现。）

**Success Criteria**:
- `hc-bot daemon start` 启动并在 `~/.local/state/herdr-bot/endpoint.json`（`0600`）生成鉴权端点，`botd.sqlite` 开启 WAL 模式完成初始化。
- 在 `hc-bot tui` / `hc-bot chat` 发送带 `@space` 上下文的多轮消息可实时流式显示回复；强杀并重启 `herdr-botd` 或重连终端后，历史消息通过 `after_seq` 游标无损恢复，零重复、零丢失。
- 固定注入 `SOUL.md` + 冻结版 `MEMORY.md` 前缀，同一会话内多轮追问不触发前缀缓存失效。

**Tests**:
- `tests/unit/db-chat.test.ts`：验证 `(chat_id, client_msg_id)` 幂等提交（同键同文返回原 `turn_id`，同键异文抛冲突）、同一 `chat_id` 串行队列与重启后 `running -> interrupted` 状态收敛。
- `tests/integration/ws-stream.test.ts`：验证 WebSocket 无首帧 Token 拒绝连接、首帧鉴权通过后流式推送 `delta`、模拟断线后携带 `after_seq` 精确补齐缺失事件。
- `tests/integration/bot-tui.test.ts`：验证 `hc-bot tui` 在 daemon 在线/离线双模式下的流式对话、断线续传与 Slash 命令行为。

**Status**: Complete

---

## Stage 2: 全域 Agent 工作无感采集、历史回补与透明记忆检索（满足诉求 1 MVP — 达成 L1 观察学徒）

**Goal**: 打通覆盖本机所有启用 Space（Claude Code / Codex / Antigravity 及子 Agent）的实时增量采集与存量历史回补，结合 Git 真值锚点与整词 DLP 脱敏，沉淀为四层可读 Markdown + SQLite FTS5 记忆库，让 Bot 成为“记得所有 Agent 工作”的 L1 学徒。

**Success Criteria**:
- 执行 `hc-bot mem backfill --days 14` 可安全扫描并脱敏导入本机 `~/.claude/projects`、`~/.codex/sessions` 与 Antigravity 存量会话，按 `(source_id, inode_gen, byte_offset)` 幂等落盘，重跑零重复。
- 安装轻量 Hook 后，在 3 个真实 Space 分别运行 Claude、Codex、Agy（含子 Agent）并关闭终端，后台零工具提炼器自动生成带 `verified | pitfall | unverified` 标签及 Git Commit 证据的 `episodes/YYYY-MM/*.md`，并更新 `USER.md` 与 `knowledge/<repo>.md`（自动生成本地 Git Commit，支持 `hc-bot mem undo`）。
- 标记为 `memory = off` 的私密 Space 零采集；包含模拟 API Key / 私钥的对话在落盘前 100% 被脱敏，且普通邮箱/域名完好无损。
- 在 `hc-bot tui` 提问跨 Space 历史问题（或运行 `/recall`），Bot 能在 1 秒内通过 FTS5 召回对应 Episode 并附上出处文件与核验日期。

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
- 在 `hc-bot tui` 下达研发需求（或执行 `/dispatch`），`botd` 在 `~/.herdr/worktrees/<repo>/...` 创建独立分支并经 `hc-bot-wrap` 启动真隔离终端。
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
- Evaluator 在隔离副本上对历史留出集（正例 + 跨仓库反例）运行 `oracle_cmd`，通过后推送「成长提案」事件并在 `hc-bot tui` 中通过 `/board` 与 `/act adopt|edit|ignore` 一键处理。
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
- `hc-bot stats` 与 `hc-bot tui`（`/stats`、`/board`）清晰输出各需求类别的：**独立完成率、平均人工介入次数、一次验收通过率、高频卡点 Top 5**（驱动下一轮针对性进化）。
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
| **Track C：WS 服务与原生 TUI 客户端** | `src/chat/*`, `tests/integration/ws-stream.test.ts` | 完成首帧鉴权 WS 流式服务与断线续传协议；原生终端 TUI 接入全部收口至 `src/chat/tui.ts` | **Antigravity / Claude** |

---

## Stage 6: 对标 Orca Bots（`https://orca.dev/bots`）看板聚合模型、Board API 与原生 TUI 升级

**Goal**: 对标 `orca.dev/bots` 的四态工作看板与多 Bot 聚合模型，结合 Herdr 原生真终端优势，落地 `/v1/orca/board` 聚合 API 与纯 TUI 终端工作流（`hc-bot tui`），提供 `Needs you / In progress / Planned / Closed` 四态视图、活跃 Worker 管理及 `Skills & Memory` 透明检视。（注：原阶段尝试的桌面视图层已整体移除，交互全面收敛为纯 TUI。）

### 核心能力映射（Orca Bots → Herdr Bot TUI）
1. **多 Bot 状态与线程模型**：
   - 聚合每个 Bot 的 `Home Chat`、专题 Thread 与实时 Git Worktree Worker 终端，统计 `needsYouCount` 与活跃 `working` 数量。
2. **原生交互终端（`hc-bot tui`）**：
   - 直接在 Herdr 终端启动 `hc-bot tui`（支持 OSC 7501 状态上报、流式对话与 `/board`、`/workers`、`/recall`、`/skills`、`/stats`、`/new` 命令）；支持通过 `/keep` 在真终端接管 Worker 现场。
3. **四态看板与透明记忆/技能检视**：
   - `/v1/orca/board` 与 `/board` 完整对齐 **`Needs you`**（含 `/act` 一键审批/采纳）→ **`In progress`** → **`Planned`** → **`Closed`** 四态分组工作项，展示活跃技能、L1~L4 等级与独立完成率。

### 双 Agent 并行分工（零文件冲突）
| 并行通道 | 负责范围（Exclusive Target） | 核心交付与验收标准 | 执行 Agent |
|---|---|---|---|
| **Track D：看板领域模型、原生 TUI 与生态集成** | `src/core/{orca-board,herdr-integration}.ts`, `src/chat/tui.ts`, `tests/unit/{orca-board,herdr-integration}.test.ts`, `tests/integration/bot-tui.test.ts` | 完成多 Bot 树与四态看板聚合器、`programs.json` & `templates/herdr-bot.md` 非破坏清理器、以及支持 OSC 7501 与 `/board` 的 `hc-bot tui` 终端客户端；单测/集成测试覆盖率 ≥ 85% 全绿 | **Codex (`bot-codex`)** |
| **Track E：Board API 与 E2E 验收** | `src/chat/{board-routes,server}.ts`, `bin/hc-bot.ts`, `tests/integration/orca-board-routes.test.ts`, `tests/e2e/full-stage-acceptance.test.ts` | 完成 `/v1/orca/board`、`/v1/orca/items/action` 路由与 CLI/Daemon 全链路 E2E 验收（已移除原桌面视图层并收敛为纯 TUI） | **Antigravity (`bot-agy`)** |

**Status**: Complete

---

## Stage 7 (P0 / Phase 0): 结构解耦、单一迁移入口与契约冻结（TUI-Only P0）

**Goal**: 零行为变化拆解核心巨型文件耦合，落地单一 SQLite 迁移入口（含多 Bot 与 Orchestration Run 全量表结构）和冻结共享 TS 契约接口，为 Track 1（Codex）与 Track 2（Antigravity）创造零文件冲突的并行开发边界。

**Success Criteria**:
- 新增单一迁移入口 `src/core/migrate.ts`，`openDatabase()`（`src/core/db.ts`）与 `SqliteChatStore`（`src/chat/contracts.ts`）均统一委托其执行迁移：
  - `chats` 新增 `bot_id TEXT NOT NULL DEFAULT 'main'`（回填优先级：`bot_thread_sessions.bot_id != 'main'` → 合法 `<bot_id>:` 前缀 → `'main'`），加 `BEFORE UPDATE` trigger 禁止篡改 `chats.bot_id`，并一次性重建唯一约束为 `UNIQUE(bot_id, channel, external_thread_id)`；
  - `chat_turns` 新增 `turn_kind TEXT NOT NULL DEFAULT 'user' CHECK(turn_kind IN ('user','run_summary','bot_delegate'))`；
  - 新增 `bot_runs`（含 `summary_attempts`，去掉冗余 `sealed_at` / `lease_version`）、`bot_run_dispatches`（保留 `target_kind CHECK('worker'|'bot')` 供 P0.5 占位，关联 `bot_work(source='run', external_id=dispatch_id)`）、`bot_run_events`（`PRIMARY KEY(attempt_id, event_id)`）、`bot_run_questions`（含 `allow_text`, `delivered_at`, `delivery_attempts`, `expires_at`, `version` 及 `UNIQUE(dispatch_id) WHERE status='open'`）；
  - 新增 daemon 单例文件锁（`O_EXCL botd.lock`）工具函数，防止多进程并发执行同一 turn。
- 零行为变化结构搬移：
  - 新增 `src/daemon/bootstrap.ts`（`DaemonService { name, start(), stop(), tick?() }` 注册表 + 组合根），收敛 `bin/hc-bot.ts:runDaemonForeground`；
  - `src/chat/server.ts` 路由注册模块化（`registerRoute({ method, path, auth: 'human' | 'bot' | 'any', handler })`），POST 默认强制鉴权（反转 `bearerOnly` 白名单）；
  - 冻结共享契约文件：`src/core/bot-registry.ts`（唯一 `BotIdSchema`、`listBots`、`getBot`）、`src/core/bot-context.ts`（`BotContext` 与授权矩阵接口）、`src/worker/run-contracts.ts`（`RunStore` 接口、扁平事件 wire schema、终态映射表）；
  - `src/chat/contracts.ts` 扩展 `ChatEventKind`（含 `turn_kind` 透传），保证现有 244 个测试与 `tsc --noEmit` 100% 全绿。

**Tests**:
- `tests/unit/migrate-parity.test.ts`：校验 `openDatabase` 与 `SqliteChatStore` 双入口建库 `PRAGMA table_info` / `index_list` 完全一致；校验历史库 `chats.bot_id` 回填优先级、`UPDATE chats SET bot_id` 触发器阻断、多 Bot 同 `external_thread_id` 共存、以及 `bot_run_questions` 单 open 约束。

**Status**: Complete

---

## Stage 8 (P0 / Phase 1): 双轨并行核心实现（Track 1 多 Bot 隔离 + Track 2 Run 闭环与 TUI）

**Goal**: 在 Phase 0 冻结的接口缝上，Codex 与 Antigravity 零冲突并行完成「多 Bot 运行态隔离与安全加固」及「Orchestration Run 汇聚、扁平双向沙箱问答、自动唤醒汇总与 TUI 交互」。

### 并行分工（Exclusive Target）
| 轨道 | 执行 Agent | 独占文件范围 | 核心交付 |
|---|---|---|---|
| **Track 1** | **Codex (`p0-codex`)** | `src/core/config.ts`, `src/core/bot-registry.ts`, `src/core/bot-context.ts`, `src/chat/brain.ts`, `src/chat/model-providers.ts`, `src/chat/cli-session-pool.ts`, `src/chat/gateway-provider.ts`, `src/memory/mcp-server.ts`, `src/worker/thread-manager.ts`, `src/daemon/services/runtimes.ts`, `src/chat/routes/models.ts`, `src/chat/tui.ts`（仅 bootstrap / bot 归属 / `/model` 区间） | 1. `BotRuntimeManager` 按 `bot_id` 隔离配置/SOUL/MEMORY/FrozenPrefix(`bot_id:chat_id:epoch`)/Model Pool/CLI Session Pool（全局 env 凭据仅 `main` 兜底）；<br>2. 安全修复：可信 `BotContext` 强制覆盖模型入参 `chat_id`、`readPath` `realpath` 目录归属校验、Human vs Scoped Bot Token 授权矩阵、全入口（Gateway/CLI/stdio MCP）统一鉴权；<br>3. `BrainEngine.adoptQueuedTurn(turnId)`、`turn_kind` 隔离（取消/归档/历史/标题只算 `user`）、汇总期服务端强制禁派发；<br>4. 按 `bot_id` 作用域 `/model`（修复 `UPDATE bot_thread_sessions` 无 `WHERE` 及全员广播）。 |
| **Track 2** | **Antigravity (`p0-agy`)** | `src/worker/run-store.ts`, `src/worker/run-supervisor.ts`, `src/worker/control-plane.ts`, `src/worker/dispatcher.ts`, `src/worker/reply.ts`, `src/daemon/services/runs.ts`, `src/chat/routes/orca-runs.ts`, `src/chat/routes/worker.ts`, `src/core/orca-board.ts`（仅追加 `readRuns`）, `src/chat/tui-runs.ts`, `bin/hc-bot.ts`（仅 `reply`/`run` CLI 子命令） | 1. `RunStore`（纯 DB、`IMMEDIATE` 事务）+ `RunSupervisor`（并发启动上限 3、启动前预分配 `attemptId` 重启重绑、静默 `no_reply` 探测、`waiting_for_input` 豁免 idle 回收、`delivered_at` 补投、重启恢复未完成 `run_summary`）；<br>2. `attemptDir` 扁平安全文件协议（`ev.<event_id>.json` / `answer.<event_id>.json`，`assertAttempt` + `O_NOFOLLOW` + `tmp+rename`，PTY 自包含脱敏答案，兼容旧 `reply.json`）+ `hc-bot reply --kind done\|question\|escalation`；<br>3. 严格 `Keep`×`Done` 单事务仲裁（删除 `work_id OR terminal_id` 宽匹配，未命中返回 `404/409`）；<br>4. `src/chat/tui-runs.ts`：`/runs`, `/run`, `/answer <Q#> <choice\|text>`, `/keep`, `/cancel`（离线落库、重启补投）及 `run_summary` 三态可见性（空闲/回复中/启动回放）。 |

**Success Criteria**:
- 两条轨道各自新增的 unit + integration 测试全部通过，`tsc --noEmit` 零错误。
- 既有全部核心测试保持全绿（纯 TUI 架构）。

**Tests**:
- `tests/unit/bot-runtime-isolation.test.ts`（多 Bot 独立目录/SOUL/Model/凭据隔离、模型伪造 `chat_id` 与越界 `read_file` 拦截、Scoped Bot Token 调 `runs/answer` 被 403 拒绝）
- `tests/unit/run-store.test.ts`（Run 创建/结算/唯一汇总 turn 幂等、`Keep`×`Done` 并发仲裁、单 open question 约束与乐观锁 409）
- `tests/integration/run-lifecycle.test.ts`（双并行 Worker → 扁平文件 `question` + `/answer` → `done` → 自动唤醒 `run_summary` 且汇总期二次派发被服务端拦截）
- `tests/integration/tui-runs.test.ts`（TUI 空闲/回复中/启动回放三态渲染 `run_summary`、`/answer` 409/422、`/keep` 在 `done` 后返回错误、daemon 离线 `/answer` 落库重启补投）

**Status**: Complete

---

## Stage 9 (P0 / Phase 2): 合流联调与对抗验收（崩溃注入 / 并发竞态 / 沙箱攻击）

**Goal**: 合并两轨成果，由 Claude 执行对抗级安全与可靠性验收，修清全部阻断与高危问题后向用户交付。

**Success Criteria**:
- 全仓 `tsc --noEmit` 0 error，`bun test` 100% 全绿，新增核心模块行覆盖率 ≥ 80%。
- 对抗测试全部通过：
  1. 崩溃注入：`settle` 后、`answer` 落库写文件前、`summary` 创建后各模拟重启一次，状态自动收敛且无重复汇总、无丢失答复；
  2. `attemptDir` symlink 替换攻击测试：Worker 试图在 `attemptDir` 放置 symlink 覆盖 `ev.*.json` / `answer.*.json` 均被拦截，绝不读写沙箱外路径；
  3. `Keep`×`Done` 并发压测：同一 Dispatch 并发触发 Keep 与 Done，结果单调一致无脏状态；
  4. 多 Bot 模型切换：Bot A 切模型不影响 Bot B 的 `bot.toml`、`bot_thread_sessions` 与在线通知。

**Status**: Complete

---

## Stage 10: `/model` 三维分离（智能体/模型/推理强度）、Herdr 智能体对齐与 Gemini 接入

**Goal**: 将 `/model` 升级为智能体（`provider`）、模型（`model` + `[model.by_agent]` 记忆）、推理强度（`effort`）三维独立定制与局部 Patch API；对齐本机 Herdr 智能体发现与定制启动器（`catpaw-gateway` 的 `codex`、定制 `claude`/`claude-carbon`、`antigravity`/`agy`、`gemini`）；接入 `gemini` CLI 对话引擎并保持全仓文件 `< 800` 行。

**Success Criteria**:
- **Phase 0（契约与 Schema 冻结）**：新增 `src/core/model-effort.ts`（统一 `effort` 枚举、能力表与降级映射）；`src/core/config.ts` 增加 `"gemini"`、`"antigravity"`→`"agy"` 归一化、`ModelEffortSchema`、`[model.by_agent]`、`[agents.<id>]`、`ModelSelectionPatchSchema` 与三维 `writeModelSelection`；`src/core/migrate.ts` & `src/worker/thread-manager.ts` 迁移 `bot_thread_sessions`（`provider` CHECK 加 `'gemini'` + 新增 `effort` 列）；`src/chat/contracts.ts` 透传 `effort`。
- **Track A（引擎层与 Herdr 启动器）**：新增 `src/core/herdr-agents.ts`（按 `[agents.<id>]` → `programs.json` → `main` Bot 缓存式 `zsh -lic whence -w` 安全位置参数启动 → `PATH` → fallback 优先级，非 `main` 严禁加载宿主 `.zshrc`）、`src/chat/cli-adapters.ts`、`src/chat/gemini-provider.ts`（`gemini -p '' -o stream-json --approval-mode plan --skip-trust` + 自然退出等待）；瘦身 `src/chat/model-providers.ts`、`src/chat/cli-session-pool.ts`（`turn/start.params.effort` + `sessionKey` 含 `effort` & 启动签名 + 先 `SIGTERM` 后 `SIGKILL`）、`src/chat/gateway-provider.ts`（OpenAI `reasoning_effort` + Anthropic `output_config.effort`/`max_tokens` 保护）、`src/chat/brain.ts`。
- **Track B（Patch 路由与 TUI 三维交互）**：新增 `src/chat/routes/model-routes.ts`（`POST /v1/models/select` 局部 Patch 合并 + 兼容旧平铺结构）、`src/chat/tui-model.ts`（`/model`、`/model agent` / `/agent`、`/model model`、`/model effort` / `/effort`、`/model reset`、兼容旧快捷写法、展示实际启动来源与 Herdr 未接入引擎提示）；瘦身 `src/chat/server.ts`、`src/chat/tui.ts`、`src/daemon/bootstrap.ts`。
- 全仓 `./node_modules/.bin/tsc --noEmit` 0 error，`bun test` 100% 全绿，所有文件 `< 800` 行，零 `console.log`。

**Tests**:
- `tests/unit/herdr-agents.test.ts`、`tests/unit/model-effort.test.ts`、`tests/unit/gemini-provider.test.ts`、`tests/unit/model-routes.test.ts`、`tests/integration/tui-model-3d.test.ts`

**Status**: Complete

---

## Stage 11（规划待确认 · 路径 A Step 1）: Rust 边界组件迁移（`hc-bot-wrap` + `hc-bot-hook`）

**Goal**: 搭建仓库 `rust/` Cargo workspace，将最受益的沙箱包装器（`bin/hc-bot-wrap.ts`）和 3 个 `python3` Hook 脚本（`hooks/*-hook.sh`）迁移为原生单文件 Rust 二进制，消除沙箱暴露 Bun 运行时和 Hook 冷启动延迟。

**Status**: Not Started

---

## Stage 12 (v2.0 P0): 会话治理（`/clear` 与导航）、记忆体系 v2（原子记忆与编译物化）与 Sleep-Time 反思闭环

**Goal**: 落地 `TECHNICAL_DESIGN.md` 第 5 章 P0 核心能力，彻底解决 Home Chat 无法清理上下文、`run_summary` 失忆断层、L0-L3 记忆投毒与自进化无闭环问题；保持 TS/Rust 双端 SQLite Schema 与 HTTP 契约 100% 一致，由 Antigravity（Track A: Rust 全栈）与 Codex（Track B: TS 全栈）零文件冲突并行落地，最后由 **Codex 对全量改动执行最终对抗 Review**。

### 冻结共享契约（双端对齐）
- **SQLite Schema**：`chats` 新增 `context_epoch INTEGER NOT NULL DEFAULT 1`、`cleared_after_turn_rowid INTEGER NOT NULL DEFAULT 0`；新增 `memory_items`、`reflection_cursors`、`evolution_rejections` 三表（定义见 `TECHNICAL_DESIGN.md §5.4`）。
- **HTTP API**：
  - `POST /v1/chat/clear`：入参 `{ chat_id?: string }`（默认 `"default"`）；若有 `running` 回合返回 `409 { ok: false, error: "turn_in_progress" }`；成功则单事务推进 `context_epoch += 1`、`frozen_memory_epoch += 1`、`cleared_after_turn_rowid = MAX(rowid)`、回收常驻 CLI 槽位并失效前缀缓存，返回 `{ ok: true, chat_id, context_epoch, frozen_memory_epoch, cleared_after_rowid, last_seq }`。
  - `GET /v1/chat/threads?bot_id=<id>&include_archived=<0|1>`：返回 `{ ok: true, bot_id, threads: [{ chat_id, title, scope_repo, is_home, context_epoch, updated_at, archived_at, last_turn_preview }] }`。
  - `GET /v1/chat/turns?chat_id=<id>&limit=<n>`：只返回 `rowid > chats.cleared_after_turn_rowid` 的回合。

### 并行分工（零文件重叠）
| 轨道 | 执行 Agent | 独占文件范围 | 核心交付 |
|---|---|---|---|
| **Track A** | **Antigravity (`agy-arch`)** | `rust/crates/core/src/{migrate,db,brain,pool,memory}.rs`, `rust/crates/protocol/src/{types,client}.rs`, `rust/crates/daemon/src/{http,tests}.rs`, `rust/crates/tui/src/{commands,app,editor}.rs` | 1. Rust SQLite Schema Parity（`chats` 水位线列 + `memory_items`/`reflection_cursors`/`evolution_rejections`）；<br>2. `clear_chat_context` + `list_chats` + `list_recent_turns`/`build_history` 水位线过滤 + `run_summary` 纳入上下文 + 回收 CLI 槽位与前缀缓存；<br>3. 修复 `brain.rs` `.mcp.json` 检测路径与 `pool.rs` `warm()` session_key 校验；<br>4. 修复 `memory.rs` FTS5 强 AND、可信度加权与 `brain.rs` 动态记忆 ≤6000 chars 预算截断；<br>5. Rust Protocol + Daemon `/v1/chat/clear` & `/v1/chat/threads`；<br>6. Rust TUI `/clear`、`Ctrl+L` 纯清屏、`/home`、`/threads`、`/switch`（拉历史回显 + 游标续订）与 `/` 补全 + 全量 `cargo test`。 |
| **Track B** | **Codex (`codex-arch`)** | `src/core/{migrate,db,repo-id}.ts`, `src/chat/{contracts,brain,server,tui}.ts`, `src/memory/{harvester,memory-items,compiler,search,mcp-server,distiller}.ts`, `src/evolution/reflection.ts`, `bin/hc-bot.ts`, `tests/**` | 1. TS SQLite Schema Parity + `canonicalRepoId`（规范化 git remote / realpath 哈希）；<br>2. TS Daemon `POST /v1/chat/clear` & `GET /v1/chat/threads` + `brain.ts` 水位线/`run_summary`/≤6000 chars 记忆预算 + TS TUI `/clear`/`/home`/`/threads`/`/switch`；<br>3. `harvester.ts` 补采 `tool_use`/`tool_result` 摘要与 Failure-to-Fix 轨迹；<br>4. 新增 `memory-items.ts`（原子 CRUD + `ADD/UPDATE/SUPERSEDE/NOOP` 冲突消解 + 代谢 GC 含 `pinned/arch_invariant` 豁免 & Git 变更 `stale` 标记）与 `compiler.ts`（编译物化 `USER.md` / `knowledge/<repo>.md` / `MEMORY.md` + `content_hash`）；<br>5. 修复 `search.ts` & `mcp-server.ts` SQL 前置三层作用域过滤 + FTS5 加权匹配与可信度排序；<br>6. 新增 `src/evolution/reflection.ts`（增量游标消费 + Level A Verified 自动提交 + Level B 每日限流提案 + Reject 30 天冷却 + 禁自动改 `SOUL.md`）及 CLI `hc-bot mem reflect|gc|rollback <commit>`（`git revert` + 重建索引 + 刷新 epoch）+ 全量 `tsc --noEmit` & `bun test`。 |

**Success Criteria**:
- Rust：`cargo test --manifest-path rust/Cargo.toml` 全绿，无编译警告。
- TypeScript：`./node_modules/.bin/tsc --noEmit` 0 error，`bun test` 100% 全绿，新增文件 `< 800` 行，零 `console.log`。
- 双端 Schema 校验通过（TS 与 Rust 建库表结构/列/约束完全一致），`/v1/chat/clear` 与 `/v1/chat/threads` 契约一致。
- **Codex 最终对抗 Review** 通过，所有阻断/高危问题清零后验收。

**Tests**:
- Rust：`rust/crates/daemon/src/tests.rs`、core/tui 单元测试覆盖 `/v1/chat/clear`（含 409 拦截、外键保留、水位线生效、pool 回收）、`/v1/chat/threads`、`/clear`、`Ctrl+L`、`/switch`、FTS5 召回与预算截断。
- TS：`tests/unit/migrate-parity.test.ts`、`tests/unit/chat-clear.test.ts`、`tests/unit/memory-items-compiler.test.ts`、`tests/unit/reflection-rollback.test.ts`。

**Status**: Complete

---

## Stage 13 (v2.0 P1): 仓库验证契约、异构多模型 Review、长对话压缩与 Holdout A/B 评测

**Goal**: 将 `Verify Contract` + 沙箱自修循环与 L2 Skill 热路径注入并入 `RunSupervisor`；上线 `chat_checkpoints` 滚动压缩、真实 `Correction Delta` 管道与基于历史 Commit 的离线回放评测。

**Status**: Not Started

---

## Stage 14 (v2.0 P2): 记忆/Skill 因果归因淘汰、数据驱动路由与分域 L3→L4 自治

**Goal**: 按挂载效用自动淘汰负收益记忆/Skill；基于 `(任务 × 仓库)` 遥测驱动智能路由；按 `Bot × 仓库 × 技能版本` 开放窄域 L3→L4 独立交付与一票熔断。

**Status**: Not Started

---

# Phase 3: 纯 Rust 化与全面清退 TypeScript / Bun

> **目标**：补齐 Rust 侧剩余能力，将宿主机默认 `hc-bot`、`hc-bot-wrap`、`herdr-botd`、`hc-bot-tui` 全部切换至纯 Rust release 二进制，并彻底删除仓库内全部 TypeScript / Bun 代码与依赖。

## Stage P3-1: Worker 编排、`hc-bot-wrap`、ThreadManager 与 Daemon 全路由齐平
**Goal**: 在 Rust workspace 中新增 `crates/worker`、`crates/wrap`（`hc-bot-wrap`），对齐 `/v1/orca/board` & `/v1/orca/runs` 全部 DTO，并在 `herdr-botd` 中接通剩余 9 条 POST 路由、WS `WorkerKeep`/`ProposalAction`、`ThreadManager`、`RunSupervisor` 后台循环与 `run_summary` 认领结算。
**Success Criteria**:
- `cargo test --manifest-path rust/Cargo.toml --workspace` 全绿，0 warnings。
- `hc-bot-wrap` 在 host / macOS Seatbelt sandbox 模式下单测全绿（无 Bun/TS 路径依赖）。
- `/v1/orca/board` 与 `/v1/threads/{open,stop,close}`、`/v1/projects/sync`、`/v1/worker/{dispatch,keep}`、`/v1/orca/runs/{answer,cancel}`、`/v1/proposals/action` 与宿主机 `bot-chat` mod 契约 100% 对齐。
**Tests**: `crates/worker` 单测（POSIX 0700/0600/O_NOFOLLOW/指纹/worktree/run_store/supervisor）、`crates/wrap` 单测、`crates/core` board & run_summary 单测、`crates/daemon` HTTP/WS/RunSupervisor 集成测试。
**Status**: Complete

## Stage P3-2: MCP Server、统一 `hc-bot` Rust CLI 与 Gateway/Gemini/Harvester/Evolution 齐平
**Goal**: 新增 `crates/cli`（统一 `hc-bot` 二进制，覆盖 `daemon/tui/chat/mcp/worker/run/reply/board/mem/recall/stats/skill/setup`），实现 stdio MCP Server（`mcp__herdr-bot__*`）、HTTP Gateway（Anthropic/OpenAI SSE + proxy）、Gemini CLI、Unix socket `botd.sock` Harvester/Distiller/Reflection/Evolution；裁剪无调用死代码（`im-adapters`、`brain-router`、`proxy-fetch`、旧 TS TUI）。
**Success Criteria**:
- `hc-bot daemon start` 默认拉起原生 `herdr-botd`，`hc-bot mcp` 完整响应 `initialize`/`tools/list`/`tools/call`，`hc-bot tui` 拉起 `hc-bot-tui`。
- `cargo test --manifest-path rust/Cargo.toml --workspace` 与 `cargo build --release --workspace` 全部通过。
**Tests**: MCP stdio 协议测试、CLI 子命令测试、Gateway SSE 代理测试、Harvester `botd.sock` + Reflection 测试。
**Status**: Not Started

## Stage P3-3: 宿主机纯 Rust 切换与活窗口全链路实机验收
**Goal**: 将 `~/.local/bin/hc-bot`、`~/.local/bin/hc-bot-wrap`、`.mcp.json` 切换为纯 Rust release 二进制，平滑重启活 daemon 为 `herdr-botd`，在活 Herdr 窗口完成全链路验收（对话、审批三档、MCP 工具调用、Worker 派发与接管、Dock 红点、零上下文丢失）。
**Success Criteria**: `ps aux` 零 Bun 进程；所有活窗口功能与历史会话正常。
**Status**: Not Started

## Stage P3-4: 彻底清退 TS/Bun 代码、依赖与文档收尾
**Goal**: 删除 `src/`、`bin/*.ts`、`tests/*.ts`、`package.json`、`tsconfig.json`、`bun.lock`、`node_modules/`（将宿主机 mod 回归校验迁为 Rust 集成测试），更新 `README.md`，移除 `IMPLEMENTATION_PLAN.md`。
**Success Criteria**: 仓库为 100% 纯 Rust workspace，`cargo test --workspace`、`cargo clippy --workspace`、`cargo build --release --workspace` 全绿。
**Status**: Not Started
