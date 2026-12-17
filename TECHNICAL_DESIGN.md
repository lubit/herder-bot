# Herdr Bot 技术架构设计方案（v1.0）

> **核心定位**：生长在 `herdr-core` + Herdr TUI 原生底座上的**全域记忆中枢与自进化主程 Bot**。  
> **演进主线**：**0. Herdr 内生原生 Chat（未来零重构扩外部 IM） → 1. 汇聚沉淀全军 Agent 工作记忆 → 2. 记忆结晶为可验证能力，按域从 L1 观察学徒晋升至 L4 独立交付**。  
> **竞品取舍基线**：吸收 **Orca Bots**（`SOUL.md`/`MEMORY.md` 透明目录、Worktree Worker 分治、`bot_items`/`bot_work` 状态机、`reply` 隐式路由）、**Grok Bot**（`FrozenMemorySnapshot` 护 Prompt Cache、`notify-drain-gate`、执行端二次鉴权、人本时间窗）与 **OpenBot**（SQLite FTS5、整词边界 DLP 脱敏 `redactPostText`、静默回合抑制）；坚决拒绝 Electron/WebView 重造 15 个 CLI 流式解析器、强制厂商云中转与 `danger-full-access` 裸奔。

---

## 1. 设计目标与非目标

### 1.1 核心目标
1. **Pillar 0（内生交互与通道解耦）**：零改动 `herdr-core`，基于原生终端 TUI（`hc-bot tui`）与 `hc-bot chat` CLI 提供持久多轮对话、上下文 `@space`/`@agent` 引用、结构化审批/进化/问答指令及一键 `/keep` 活终端接管；底层抽象统一 `ChannelAdapter`，后期零重构挂载飞书/Slack/Telegram。
2. **Pillar 1（全域 Agent 记忆汇聚与反哺）**：无感采集本机及远端（`hc machine`）所有启用 Space 中 Claude Code、Codex、Antigravity（含子 Agent 与存量历史 JSONL）的排障路径、架构决策、Git/测试真值与**用户纠偏信号**；落盘为 Git 可追踪的透明 Markdown + SQLite WAL/FTS5 索引，Day 1 反哺所有新开 Agent 会话。
3. **Pillar 2（防污染自进化与渐进自治）**：将重复成功经验与用户纠偏提炼为 4 类可执行产物（`Script` / `SOP` / `Skill` / `Routing Rule`），强制绑定可执行验收断言（`Verification Oracle`）；经候选隔离、历史留出集回放与影子对比验证后发布，按「能力 × 仓库域」独立执行 **L1 → L2 → L3 → L4** 晋升与一票熔断回滚。

### 1.2 明确非目标（v1 边界）
- 不修改 `herdr-core` 二进制与协议，不引入 Electron、WebView 或重型向量数据库服务。
- 不为 15+ 第三方 TUI CLI 编写自定义聊天气泡渲染层（仅 Bot Brain 维护单一结构化模型通道，Worker 保持 100% Ghostty 真 PTY）。
- 不依赖任何外部云中转（零公网端口，后期外部 IM 全走官方出站 WebSocket / Long-Polling）。
- 不搞全局一刀切的无人监管放权；未通过 Oracle 验证的候选能力绝不自动上生产。

---

## 2. 总体系统架构与技术选型

### 2.1 进程拓扑图

```text
+-----------------------------------------------------------------------------------+
|                        Herdr TUI 工作区 (原生终端 / PTY Panes)                     |
|  +----------------------------------+    +-------------------------------------+  |
|  | 原有 Spaces / Tabs / 终端 Panes   |    | hc-bot tui (原生交互终端客户端)       |  |
|  | (Claude / Codex / Agy / Gemini)  |    | - WebSocket 流式对话 + ANSI 终端渲染  |  |
|  +----------------+-----------------+    | - /model /runs /answer /keep /board  |  |
|                   |                      +------------------+------------------+  |
+-------------------|-----------------------------------------|---------------------+
                    | OpenRPC / PTY                           | 127.0.0.1 HTTP + WS (首帧 Token)
                    v                                         v
+-------------------------------------+    +----------------------------------------+
|         herdr-core (`hc`)           |    |          herdr-botd (`hc-bot`)         |
| - 持久真终端底座 (关窗不死)          |<---| - Brain Engine (单一受控结构化对话通道)  |
| - OSC 7501 状态 & OSC 7577 恢复      |订阅 | - Harvester (Tier A/B/C 全域无感采集)   |
| - events.subscribe & doc("herdr-bots")   | - Memory Store (Markdown + SQLite FTS5)|
| - 多机 SSH / `--via` 原生路由         |--->| - Evolver & Evaluator (候选隔离+Oracle) |
+-------------------+-----------------+派发 | - ChannelHub (#0 herdr_local / 未来 IM)|
                    |                      +------------------+---------------------+
                    v `hc run --bg` (Trusted Wrapper)         |
+-------------------------------------+                       v
|   Isolated Worker PTY (Git Worktree)|    +----------------------------------------+
| - 物理剥离用户 HC_SOCKET + OS 沙箱    |    |   ~/.config/herdr-core/                |
| - 调 `hc-bot reply` 写专属暂存目录    |    |   ├── bots/<name>/ (SOUL.md, bot.toml) |
+-------------------------------------+    |   ├── memory/ (USER/knowledge/skills)  |
                                           |   └── state/botd.sqlite (WAL + FTS5)   |
                                           +----------------------------------------+
```

### 2.2 技术栈选型
- **守护进程与 CLI（`herdr-botd` / `hc-bot`）**：**TypeScript + Bun**（单文件 `bun build --compile` 可选）：
  - 内置高性能 `bun:sqlite`（原生支持 WAL 与 FTS5 全文索引，独立进程无阻塞风险）、原生 `Bun.serve`（HTTP + WebSocket 共端口）、与 `hc-bot tui` 共享 TypeScript 协议与类型定义。
  - 通过在 `~/.local/bin/` 放置 `hc-bot` 可执行入口，天然融入工具链（同时提供 `hc-bot mcp` 供各 Agent 挂载记忆检索）。
- **原生终端交互层（`hc-bot tui`）**：纯 Bun/TypeScript 终端客户端，支持 ANSI 流式渲染、OSC 7501 状态上报、WS 断线游标续传及 daemon 离线本地直连模式。

---

## 3. 核心子系统详细设计

### 3.1 子系统 0：Brain-Worker 原生对话与执行引擎

#### （1）Brain 与 Worker 职责切分
- **Bot Brain**：支持本地已认证 CLI（`claude` / `claude-carbon` / `codex` / `agy` / `gemini`）及 HTTP Gateway，按 Bot 独立配置智能体、模型与推理强度（`effort`）。组装固定前缀（`SOUL.md` + 冻结版 `MEMORY.md` + `USER.md`，按 `bot_id:chat_id:epoch` 保护 Prompt Cache）与动态上下文（命中记忆、当前聚焦 Space 状态）。
- **Fleet Workers**：凡需修改仓库、运行测试或多模型交叉评审，Brain 调用内部工具 `run_dispatch` / `dispatch_worker(repo, task_spec, agent="claude|codex|agy", mode="readonly|worktree")`，由 `botd` 在 `~/.herdr/worktrees/<repo>/bot-<run_id>` 下通过 **Trusted Wrapper** 启动真实隔离终端。

#### （2）原生 TUI（`hc-bot tui`）关键实现契约
- **通信与流式传输**：
  - `herdr-botd` 监听本机随机回环端口并写入 `~/.local/state/herdr-bot/endpoint.json`（权限 `0600`，含 `{port, token, pid, generation}`）；`hc-bot tui` 读取后建立 `ws://127.0.0.1:<port>/v1/ws`，**首帧发送 `{type: "auth", token, chat_id, after_seq}`** 完成鉴权与断线游标续传；daemon 未启动时自动退化为本地直连模式。
- **终端交互与渲染**：
  - **流式输出与状态同步**：终端增量渲染思考态（`/thinking`）、工具调用事件、Run 汇总通知（空闲/回复中/启动回放三态一致）与跨终端模型切换通知，并通过 `OSC 7501` 上报 `idle` / `working` / `needs_you` 状态供 Herdr 终端工作区感知。
  - **Slash 命令体系**：提供 `/model`（含 `/agent`、`/effort` 三维分离与 Herdr 智能体对齐）、`/runs` & `/run` & `/answer` & `/cancel`（并行 Worker 编排问答与取消）、`/board` & `/act`（审批与提案处理）、`/workers` & `/keep`（移交人类接管并冻结该 Worker 自动清理 TTL）、`/recall` & `/skills` & `/stats` & `/new`。

#### （3）统一通道协议（`ChannelAdapter`）与防“裸 Shell”对账
```typescript
export interface ChannelAdapter {
  readonly id: string; // "herdr_local" | "cli" | "feishu" | "slack"
  start(hub: InboundHub): Promise<void>;
  deliver(event: OutboundEnvelope): Promise<{ receiptId: string }>;
  stop(): Promise<void>;
}
```
- **终端实例不可变指纹**：每次登记或派发终端均绑定 `(host_id, core_session_id, terminal_id, instance_id, native_session_id, created_ms)`。若 `herdr-core` 崩溃恢复且缺少 `OSC 7577` 导致原地址 `t7` 退化为裸 `zsh`，指纹校验立即阻断自动输入并置为 `stale_session`。
- **Worker 安全包装器（`hc-bot-wrap`）与 `hc-bot reply`**：
  - Wrapper 在进入 `sandbox-exec`（macOS）/ `bwrap`（Linux）前 `unset HC_SOCKET`，屏蔽 `~/.ssh`、`~/.aws`、Keychain 与其他工作区，仅挂载目标 worktree 与单次尝试目录 `$HC_BOT_ATTEMPT_DIR`，并注入 `CLAUDE_CODE_SILENT_TURN_REMINDER=0`。
  - Worker 在沙箱内执行 `hc-bot reply --text-file - [--choice "合并" --choice "暂缓"] [--quiet]`，底层仅向 `$HC_BOT_ATTEMPT_DIR/reply.tmp` 写文件并原子 `rename` 为 `reply.json`，物理杜绝跨终端劫持（Peer Terminal Hijack）。

---

### 3.2 子系统 1：全域 Agent 工作采集与四层透明记忆库

#### （1）重启安全的 Hook 接入 + 三层采集流水线（Harvester）
- **重启安全端点**：用户级 Hook 脚本（安装于 Claude Code `settings.json`、Codex hooks、Antigravity hooks）不硬编码端口，每次触发时读取 `~/.local/state/herdr-bot/botd.sock`（Unix Domain Socket，`0700` 目录），150ms 超时非阻塞投递唤醒信号，绝不卡顿日常编码。
- **三层证据采集**：
  1. **Tier A（原生轨迹增量追尾 + 存量回补）**：按 `(source_path, inode_gen, byte_offset)` 增量读取 `~/.claude/projects/*/*.jsonl`（含 `SubagentStop` 子轨迹）、`~/.codex/sessions/**/*.jsonl`（及 `archived_sessions`）、Antigravity `transcriptPath`。首次启动提供 `hc-bot mem backfill --days 30` 一键导入本机历史会话。
  2. **Tier B（Git & 测试真值锚点）**：当终端从 `working -> done/idle` 或关闭时，只读采集对应 `cwd` 的 `git rev-parse HEAD`、`git status --short`、新增 commit 摘要与最近测试命令退出码，为记忆打上可信度标签：`verified`（代码已提交/测试通过）、`pitfall`（证实失败的尝试）、`unverified`（纯讨论推测）。
  3. **Tier C（用户纠偏高优提取器）**：规则 + 轻量分类识别用户在任意终端中的否定/打断/改写模式（如连续 `interrupt` 后紧跟修正指令、“不要/别改/应该用/按 X 规范”），标记 `kind = 'user_correction'` 高权重入库。
- **前置整词 DLP 脱敏（`redactText`）**：在写入 SQLite、Markdown 或送入提炼模型前，按完整 Token 边界脱敏已知密钥前缀（`sk-`, `ghp_`, `xoxe-`, `AKIA`, Bearer, PEM 私钥块等）与用户登记凭据，不误伤普通邮箱、文件路径与域名；标记 `memory = off` 的敏感 Space 物理跳过。

#### （2）目录布局规范（兼容生态导出/导入）
```text
~/.config/herdr-core/
├── bots/main/
│   ├── bot.toml                    # 主模型配置、采集 Space 策略、晋升策略、预算上限
│   ├── SOUL.md                     # 主程 Bot 身份、行为准则与能力版图摘要
│   └── MEMORY.md                   # L3 冻结索引（≤120 行，仅会话启动/轮转更新，护 Prompt Cache）
├── memory/
│   ├── USER.md                     # L1 跨全军提炼的用户编码品味、工作流偏好与红线
│   ├── knowledge/
│   │   └── <repo-slug>.md          # L1 仓库架构不变量、构建测试命令、模块排障地图（带核验日期）
│   ├── episodes/
│   │   └── YYYY-MM/<episode-id>.md # L0 结构化任务档案（目标/尝试与坑点/已验证解法/证据链接）
│   └── skills/
│       ├── <skill-slug>/           # L2 已发布能力包（SKILL.md + oracle.sh + scripts/ + meta.json）
│       └── _candidates/<slug>/     # 候选隔离区（未通过验证与人工确认前，运行时不可装载）
└── state/
    └── botd.sqlite                 # WAL 事务账本 + FTS5 全文索引 + 证据血缘 + 进化遥测
```
> `memory/` 目录自动初始化为本地私有 Git 仓库：每次后台记忆蒸馏、夜间整理或 Skill 升级均生成原子 Git Commit，`hc-bot mem undo` 可毫秒级无损回滚。

#### （3）核心 SQLite Schema（`botd.sqlite`）
```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- 1. 持久对话与串行回合账本（Pillar 0，兼容未来外部 IM）
CREATE TABLE chats (
  chat_id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,                 -- 'herdr_local' | 'cli' | 'feishu' | 'slack'
  external_thread_id TEXT,
  scope_space_id TEXT,
  scope_repo TEXT,
  frozen_memory_epoch INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(channel, external_thread_id)
);

CREATE TABLE chat_turns (
  turn_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(chat_id) ON DELETE CASCADE,
  client_msg_id TEXT NOT NULL,
  user_text TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','running','needs_you','succeeded','failed','interrupted')),
  reply_md TEXT,
  started_at INTEGER,
  completed_at INTEGER,
  UNIQUE(chat_id, client_msg_id)
);

CREATE TABLE chat_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL REFERENCES chats(chat_id) ON DELETE CASCADE,
  turn_id TEXT,
  kind TEXT NOT NULL,                    -- 'user_msg' | 'delta' | 'worker_card' | 'proposal_card' | 'turn_done'
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_chat_events_cursor ON chat_events(chat_id, seq);

-- 2. 全域采集源游标与工作证据（Pillar 1）
CREATE TABLE ingest_sources (
  source_id TEXT PRIMARY KEY,            -- host + harness + canonical path
  host_id TEXT NOT NULL,
  harness TEXT NOT NULL,                 -- 'claude' | 'codex' | 'antigravity' | 'shell'
  space_id TEXT,
  repo_slug TEXT,
  terminal_id TEXT,
  instance_id TEXT,
  native_session_id TEXT,
  file_path TEXT,
  inode_gen TEXT,
  byte_offset INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE episodes (
  episode_id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL,
  space_id TEXT,
  repo_slug TEXT,
  harness TEXT NOT NULL,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  verified_level TEXT NOT NULL CHECK(verified_level IN ('verified','pitfall','unverified')),
  summary_md TEXT NOT NULL,
  pitfalls_md TEXT,
  user_corrections_json TEXT,            -- 提取的用户纠偏列表
  git_commits_json TEXT,
  md_path TEXT NOT NULL,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL
);

-- FTS5 混合检索表（配合应用层 CJK 分词与符号保留）
CREATE VIRTUAL TABLE episodes_fts USING fts5(
  episode_id UNINDEXED,
  repo_slug,
  title,
  summary_md,
  pitfalls_md,
  user_corrections_text,
   tokenize = 'unicode61 remove_diacritics 2'
);

-- 3. 人机协同工作项与外部线程唯一活跃代际（吸收 Orca 双表精华）
CREATE TABLE bot_items (
  item_id TEXT PRIMARY KEY,
  chat_id TEXT REFERENCES chats(chat_id),
  kind TEXT NOT NULL CHECK(kind IN ('task','approval','skill_proposal','promotion_gate')),
  status TEXT NOT NULL CHECK(status IN ('working','waiting','needs_you','done','canceled')),
  title TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  mail_state TEXT NOT NULL DEFAULT 'sent' CHECK(mail_state IN ('owed','sent')),
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE bot_work (
  work_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  terminal_id TEXT,
  instance_id TEXT,
  human_kept INTEGER NOT NULL DEFAULT 0, -- 1 = 用户已点 Keep 接管，禁止自动 kill/rm
  current INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  closed_at INTEGER,
  UNIQUE(source, external_id, generation)
);
CREATE UNIQUE INDEX idx_bot_work_active ON bot_work(source, external_id) WHERE closed_at IS NULL AND current = 1;

-- 4. 技能注册表、验证报告与 L1~L4 自治授权账本（Pillar 2）
CREATE TABLE skills_registry (
  skill_slug TEXT NOT NULL,
  version INTEGER NOT NULL,
  artifact_kind TEXT NOT NULL CHECK(artifact_kind IN ('script','sop','skill','routing_rule')),
  repo_scope TEXT NOT NULL DEFAULT '*',  -- '*' 或指定 repo_slug
  status TEXT NOT NULL CHECK(status IN ('candidate','shadow','active','rolled_back','archived')),
  oracle_cmd TEXT NOT NULL,              -- 必填：可执行验收命令/脚本
  manifest_path TEXT NOT NULL,
  source_episodes_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (skill_slug, version)
);

CREATE TABLE autonomy_grants (
  skill_slug TEXT NOT NULL,
  repo_scope TEXT NOT NULL,
  level INTEGER NOT NULL DEFAULT 1 CHECK(level BETWEEN 1 AND 4), -- L1..L4
  active_version INTEGER NOT NULL,
  total_runs INTEGER NOT NULL DEFAULT 0,
  consecutive_clean_passes INTEGER NOT NULL DEFAULT 0,
  oracle_pass_count INTEGER NOT NULL DEFAULT 0,
  user_override_count INTEGER NOT NULL DEFAULT 0,
  rollback_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (skill_slug, repo_scope)
);
```

#### （4）全军反哺接口（Day-1 复利）
- 提供 CLI `hc-bot recall --cwd <path> [--query "<task>"]` 与轻量标准 stdio MCP Server（`hc-bot mcp`，暴露 `memory_search`、`repo_pitfalls`、`record_lesson` 三个工具）。
- 在全局 `~/.claude/settings.json` / Codex / Agy 的 MCP 配置中一键注册后，**你在任何 Space 新开的普通 Agent 都能直接检索昨天其他 Agent 踩过的坑与验证过的解法**。

---

### 3.3 子系统 2：防污染自进化引擎与 L1→L4 自治晋升状态机

#### （1）四类能力产物标准结构（`memory/skills/<slug>/`）
拒绝只堆砌模糊 Prompt，按任务确定性沉淀为四类版本化资产，且**每项资产强制携带 `oracle` 验收器**：
1. **`script`（参数化确定性脚本）**：如环境/JDK 校验、构建预检、日志提取（明确输入 schema、超时、只读/写边界与退出码）。
2. **`sop`（标准核对清单）**：如发版前检查、跨模块字段补齐核对单。
3. **`skill`（领域研发技能包 `SKILL.md`）**：含触发特征、历史踩坑红线、分步指引、以及必跑的单测/编译断言。
4. **`routing_rule`（专家派发规则）**：如“架构评审/静态边界检查优先派 Codex，复杂多文件实现派 Claude，前端/长文档综合派 Agy”。

#### （2）提炼与验证物理分离（防幻觉自嗨）
1. **增量聚类提炼器（Proposer — 零执行权）**：在空闲或每日定时扫描新 `episodes`（条件：同类任务独立 `verified` 成功 `≥2` 次，或出现明确 `user_correction`），仅允许向 `skills/_candidates/<slug>/` 写入草案。
2. **独立验证器（Evaluator — 隔离沙箱回放）**：
   - 从已验收的历史真实 Episode 中冻结**留出测试集（Holdout Set，提炼器不可见）**，构造正例、反例（不应误触发的其他仓库/场景）与边界输入。
   - 在只读快照或临时 worktree 中执行候选产物与 `oracle_cmd`。
   - **影子对比（Shadow Mode）**：候选通过离线校验后可进入 `shadow` 状态——当你下一次提同类需求时，后台静默生成一份候选执行计划与最终真实采纳 Commit 比对命中率。
3. **成长提案发布**：验证达标后，向 Bot 会话推送结构化成长提案（展示来源 Episode、提炼内容、留出集通过率），在 `hc-bot tui` 中通过 `/board` 查看并执行 `/act adopt <id>` 后正式进入 `active` 版本。

#### （3）按「`skill_slug × repo_scope`」独立晋升与一票熔断状态机

```text
[L1 观察学徒] ──(候选能力通过留出验证 + 用户点击采纳)──▶ [L2 影子副驾 (出草案/等确认)]
     ▲                                                         │
     │                                       (连续 ≥3 次 Oracle 通过 & 零重大改写 + 用户批准)
     │                                                         ▼
     │                     +──(任一 Oracle 失败 / 回滚 / 重大纠偏：立即降级 + 提取回归样本)──+
     │                     ▼                                                               │
     │           [L2 影子副驾]                                                   [L3 受监督主刀]
     │                                                                    (自主派 Worker 编码自测，仅合并/高危门控停 Needs You)
     │                                                                                     │
     │                                                       (连续 ≥5 次零回滚 & 人工改写率 <10% + 用户批准)
     │                                                                                     ▼
     +───────────(越权事故：紧急冻结)─────────── [L4 独立交付主程] ──(任一异常/回滚：一票熔断降回 L3 并回退版本)
```

- **Correction Delta 闭环**：每当你在 L2/L3 修改了 Bot 产出的代码或打回方案，`botd` 自动对比 `bot_commit..final_user_commit` 的 Diff，生成一条高优 `Correction Delta` 写入回归集并触发候选 `v+1` 修补提案——**每一次人工干预都在训练它下一次不再需要你干预**。

---

## 4. 安全、隐私与故障恢复矩阵

| 风险场景 | 硬性工程护栏（非 Prompt 约束） |
|---|---|
| **受控 Worker 跨终端劫持（Peer Hijack）** | `hc-bot-wrap` 启动 Worker 前物理剥离用户 `HC_SOCKET`，仅暴露单次尝试暂存目录；严禁向任何终端注入 `hc keys` 或 `--force`。 |
| **敏感密钥落盘或被蒸馏外发** | 采集端入库前、蒸馏前、出站前强制过整词边界 `redactText`；支持按 Space 配置 `memory = off` 物理不采集。 |
| **`herdr-core` 重启导致终端退化为裸 Shell** | `bot_work` 强制核对 `(core_session_id, terminal_id, instance_id, created_ms)`，失配即标 `stale_session` 阻断投递。 |
| **`herdr-botd` 崩溃或升级重启** | SQLite WAL 持久化所有队列与字节偏移；Hook 通过固定 `0700` Unix Socket 重连；未完成回合标 `interrupted` 供一键续跑。 |
| **人类中途接管 Worker 现场** | 用户在 TUI 执行 `/keep` 或调用 `/v1/worker/keep` 时，`human_kept = 1`，立即暂停自动派发并撤销 `idle_ttl` 自动销毁。 |
| **自我进化写坏规则导致能力退化** | 生产运行严格锁定 `active_version`；Oracle 失败或用户回滚时原子切回 `active_version - 1`，memory Git 仓一键 `git revert`。 |

---

## 5. v2.0 演进规划：会话治理、记忆体系升级与基于会话的自进化引擎

> **设计总纲**：在保留 v1.0 扎实运行底座（SQLite WAL、幂等 Turn、WS 游标续传、多 Bot 隔离与 Worker 沙箱）的前提下，围绕**会话可重置与不失忆**、**记忆防投毒与编译式物化**、**分级自进化与确定性验证闭环**三大主线推进，并确保 TS/Rust 双端 SQLite Schema 与 HTTP 契约 100% 对齐。

### 5.1 会话治理模型（Session Governance）

1. **双形态会话生命周期**：
   - **Home Chat（`default` / `<bot_id>:home`）**：每个 Bot 的单例常驻总控台与收件箱，**不可归档**；通过 `context_epoch` 与 `cleared_after_turn_rowid` 水位线实现逻辑分段，支持原地 `/clear` 重置模型上下文与界面视图，同时完整保留 SQLite 账本、外键血缘（`bot_runs` / `bot_items`）、长期记忆及进行中后台 Run。
   - **Task Thread（命名任务线程）**：绑定显式 `bot_id + scope_repo`，独立生命周期（`active -> archived`），支持 `/threads`、`/switch`（切入即同事务回放近期 turns 并校准 WS 游标）与 `/home` 导航。
   - **三种语义严格分离**：
     - **纯清屏（`Ctrl+L`）**：仅清空终端可见区并重绘状态头，不碰上下文；
     - **上下文重置（`/clear`）**：单事务推进 `context_epoch += 1`、`frozen_memory_epoch += 1`、`cleared_after_turn_rowid = MAX(rowid)`，立即回收常驻 CLI 进程并失效冻结前缀缓存，禁止在 `running` 回合期间清空（引导先 `/stop`）；
     - **归档 / 物理遗忘（Archive / Forget）**：分别处理线程收起与敏感内容物理抹除 + 派生失效，不混入日常 `/clear`。
2. **消除 `run_summary` 失忆断层与双状态对齐**：
   - `GET /v1/chat/turns` 与 `BrainEngine.buildHistory` 统一严格过滤 `rowid > chats.cleared_after_turn_rowid`，并将 `turn_kind IN ('user', 'run_summary')` 纳入上下文构建（`run_summary` 作为带 `[Run Summary]` 标记的 assistant 事件），彻底消除 Bot 刚发完 Run 汇总下一句就失忆的断层。
   - SQLite 回合账本是唯一恢复真值源；内存 `PersistentCliPool` 仅作可丢弃热缓存，仅当 `(bot_id, scope_repo, context_epoch, session_key, last_committed_turn_id)` 全吻合时热复用，否则按账本重建。
   - 后续 P1 引入 `chat_checkpoints` 滚动压缩，支持长对话跨引擎（Claude ↔ Codex ↔ Agy ↔ Gemini）无损重建。

### 5.2 记忆体系 v2（原子记忆 + 编译物化 + 硬隔离检索）

1. **四层职责重新对齐（L0–L3）**：
   - **L0（`episodes`）**：发生了什么——Harvester 补采 `tool_use` / `tool_result` 关键摘要（改动文件、命令与退出码、报错首尾行）及 Failure-to-Fix 轨迹，摆脱 32KB 原始对话流水账。
   - **L1（`memory_items` → 编译生成 `USER.md` / `knowledge/<repo>.md`）**：应该记住什么——将声明式知识拆为带证据与生命周期的原子条目，支持 `ADD / UPDATE / SUPERSEDE / NOOP` 写时冲突消解，由确定性编译器物化为有行数硬上限的 Markdown 视图（`USER.md ≤ 80 行`、`knowledge/<repo>.md ≤ 150 行`），彻底消灭无限追加与截断毒化。
   - **L2（`skills/` + `skills_registry`）**：遇到某类任务**如何执行与验收**——接入 `BrainEngine` / `RunSupervisor` 热路径，授权与版本状态按 `bot_id × canonical_repo_id × skill_slug × version` 隔离，证据撤回联动复核。
   - **L3（`MEMORY.md`）**：会话启动冻结索引（`≤ 120 行`，汇总高频 L1 原子记忆与活跃 L2 索引），记录 `content_hash` 并在 `/clear` 或新 Thread 时按 `frozen_memory_epoch` 刷新，严格护 Prompt Cache。
2. **三层作用域与 SQL 前置硬隔离**：
   - 仓库标识升级为 **`canonical_repo_id`**（规范化 Git remote URL 哈希，无 remote 则取 `realpath` 哈希），消除同名目录碰撞。
   - 所有检索在 SQL 层强制前置过滤三个作用域：`bot_private`（Bot 私有）、`repo_shared`（绑定授权仓库）、`user_global`（经用户确认的全局偏好）。
3. **FTS5 修复与预算治理**：
   - 取消多符号词强 `AND` 绞杀，改为加权 `OR` + 精确命中加分；
   - 排序公式引入可信度权重（`verified × 1.5`、`pitfall × 1.3`、`unverified × 0.5`）与差异化半衰期（`pinned` / `arch_invariant` / `preference` 长寿豁免自动淘汰，临时排障按 30 天衰减）；
   - `BrainEngine` 动态记忆注入强制硬预算（单轮 `≤ 6000 chars` / 约 `2000 tokens`），只注紧凑摘要与引用 ID。

### 5.3 基于会话的自进化引擎（Self-Evolution Loop）与 5 大工程护栏

采用 **信号采集 → Sleep-Time 异步反思 → Git-Backed 分级进化 → 代谢 GC 与原子回滚** 闭环，强制落实 5 条防漂移护栏：

1. **高信噪比进化信号采集**：
   - **显式纠偏**：`chat_corrections`、对话打断修正与人工后续 Commit 的 `Correction Delta`；
   - **审批拒绝**：`bot_items` 拒绝/暂缓操作及其附带原因；
   - **失败-恢复轨迹（Failure-to-Fix）**：从 `tool_use`/`tool_result` 中提取“命令报错 → 修改 → 同类命令退出码 0”的真实排障链路；
   - **Run 遥测**：一次验收通过率、自修轮次、`/keep` 接管与耗时（P1/P2 驱动 `routing.toml`）。
2. **Sleep-Time Consolidation（异步反思管道）**：
   - 按 `reflection_cursors` 游标在任务后/空闲/定时增量消费新证据，反思器严格**无写工具、只读隔离上下文**，仅输出结构化 JSON 变更（绝不直接对 `MEMORY.md` 打自由文本 Patch）。
   - **防性格漂移**：沟通偏好与编码习惯写入 `USER.md`（L1），默认禁止自动提议改写 `SOUL.md`；`routing.toml` 仅由客观 Run 遥测统计调整，不靠单次聊天感想改写。
3. **Git-Backed 分级进化与原子回滚**：
   - **Level A（低风险自动提交 — Auto-Commit）**：**仅限带执行证据的 `verified` 客观环境事实与已验证避坑**，写入 `memory_items` → 确定性编译物化 Markdown → 自动 `git commit` 并在简报留痕。
   - **Level B（中/高风险人工审批 — Human-in-the-Loop）**：新增/修改 `skills/*.md`、高权重规则变更或删除提案写入 `bot_items`（`kind = 'skill_proposal'`），**每日限流汇总**推送，附触发原会话证据与 Diff；被 Reject 后写入反例记录并启动 **30 天冷却期**防止重复骚扰。
   - **代谢 GC（Decay & Pruning）**：为每条 `memory_items` / Skill 追踪 `recall_count`、`last_recalled_at`、`helpful_score`、`linked_files_json`；定期 GC 将长期低效或无召回的非豁免条目归档（`pinned = 1` 与 `arch_invariant` 豁免自动淘汰）；当 `linked_files` 发生大改或删除时自动标 `stale` 降权。
   - **原子回滚（`hc-bot mem rollback <commit>`）**：封装 `git revert <commit>` + 重建受影响的 SQLite 索引（`memory_items` / `episodes_fts`）+ 递增受影响会话的 `frozen_memory_epoch`，杜绝“磁盘回滚、索引/内存仍为旧规则”的脑裂。

### 5.4 v2.0 冻结核心表增量 Schema（TS/Rust 双端 Parity）

```sql
-- chats 表增量列（兼容历史库幂等 ALTER TABLE）
ALTER TABLE chats ADD COLUMN context_epoch INTEGER NOT NULL DEFAULT 1;
ALTER TABLE chats ADD COLUMN cleared_after_turn_rowid INTEGER NOT NULL DEFAULT 0;

-- L1 原子记忆表（编译生成 USER.md / knowledge/<repo>.md / MEMORY.md 的单一真值源）
CREATE TABLE IF NOT EXISTS memory_items (
  item_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL DEFAULT 'main',
  scope TEXT NOT NULL CHECK(scope IN ('bot_private', 'repo_shared', 'user_global')),
  canonical_repo_id TEXT,
  repo_slug TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('preference', 'arch_invariant', 'pitfall', 'decision', 'workflow')),
  title TEXT NOT NULL,
  content_md TEXT NOT NULL,
  verified_level TEXT NOT NULL CHECK(verified_level IN ('verified', 'pitfall', 'unverified')),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'superseded', 'stale', 'archived', 'forgotten')),
  supersedes_id TEXT REFERENCES memory_items(item_id),
  evidence_episodes_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(evidence_episodes_json)),
  linked_files_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(linked_files_json)),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1)),
  recall_count INTEGER NOT NULL DEFAULT 0,
  helpful_score REAL NOT NULL DEFAULT 0,
  last_recalled_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_items_scope ON memory_items(scope, bot_id, canonical_repo_id, status);
CREATE INDEX IF NOT EXISTS idx_memory_items_repo ON memory_items(repo_slug, status, kind);

-- Sleep-Time 异步反思增量游标 & 拒绝冷却账本
CREATE TABLE IF NOT EXISTS reflection_cursors (
  cursor_key TEXT PRIMARY KEY,           -- e.g. 'episodes', 'corrections', 'rejections'
  last_rowid INTEGER NOT NULL DEFAULT 0,
  last_run_at INTEGER NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(meta_json))
);

CREATE TABLE IF NOT EXISTS evolution_rejections (
  fingerprint TEXT PRIMARY KEY,          -- proposal 去重签名
  bot_id TEXT NOT NULL DEFAULT 'main',
  kind TEXT NOT NULL,
  reason TEXT,
  cooldown_until INTEGER NOT NULL,       -- 默认 +30 天冷却
  created_at INTEGER NOT NULL
);
```

### 5.5 演进路线与北极星指标

- **P0（近期 · 止血与最小闭环）**：会话 `/clear` + `/threads` + `/switch` + `/home` + `Ctrl+L` + `run_summary` 上下文修复；记忆 `memory_items` + 工具轨迹采集 + 编译物化 L1/L3 + FTS5 预算修复；Sleep-Time Reflection 引擎（Level A/B 分级 + 代谢 GC + `mem rollback` 原子回滚）；双端 Schema 与 HTTP API Parity。
- **P1（中期 · 质量跃升与评测闭环）**：仓库级 `Verify Contract` + 沙箱自修循环并入 `RunSupervisor`；异构多模型 Review 模板；`chat_checkpoints` 滚动压缩；真实 `Correction Delta` 管道与基于历史 Commit 的 Holdout A/B 回放评测。
- **P2（远期 · 数据驱动路由与分域自治）**：L2 Skill/记忆因果归因淘汰；`(任务 × 仓库)` 数据驱动智能路由；按 `Bot × 仓库 × 技能版本` 开放窄域 L3→L4 独立交付（一票熔断回滚）。
- **北极星指标**：首次验收通过率（目标 `>75%`）、人工改写率（L4 域 `<10%`）、同类 `pitfall` 30 天复发率趋近 0、单轮记忆注入 `<2000 tokens`、L4 回滚率 `<2%`。
