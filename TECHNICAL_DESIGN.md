# Herdr Bot 技术架构设计方案（v1.0）

> **核心定位**：生长在 `herdr-core` + `herdr-app` 原生底座上的**全域记忆中枢与自进化主程 Bot**。  
> **演进主线**：**0. Herdr 内生原生 Chat（未来零重构扩外部 IM） → 1. 汇聚沉淀全军 Agent 工作记忆 → 2. 记忆结晶为可验证能力，按域从 L1 观察学徒晋升至 L4 独立交付**。  
> **竞品取舍基线**：吸收 **Orca Bots**（`SOUL.md`/`MEMORY.md` 透明目录、Worktree Worker 分治、`bot_items`/`bot_work` 状态机、`reply` 隐式路由）、**Grok Bot**（`FrozenMemorySnapshot` 护 Prompt Cache、`notify-drain-gate`、执行端二次鉴权、人本时间窗）与 **OpenBot**（SQLite FTS5、整词边界 DLP 脱敏 `redactPostText`、静默回合抑制）；坚决拒绝 Electron/WebView 重造 15 个 CLI 流式解析器、强制厂商云中转与 `danger-full-access` 裸奔。

---

## 1. 设计目标与非目标

### 1.1 核心目标
1. **Pillar 0（内生交互与通道解耦）**：零改动 `herdr-core`，基于 `herdr-app` 原生 GPUI Mod（`mods/bot-chat/`）与 `hc-bot chat` CLI 提供持久多轮对话、上下文 `@space`/`@agent` 引用、结构化审批/进化卡片及一键 `Peek`/`Keep` 活终端接管；底层抽象统一 `ChannelAdapter`，后期零重构挂载飞书/Slack/Telegram。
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
|                              herdr-app (GPUI 原生窗口)                             |
|  +----------------------------------+    +-------------------------------------+  |
|  | 原有 Spaces / Tabs / Ghostty Panes|    | mods/bot-chat/ (GPUI 原生面板/浮窗)  |  |
|  | (Claude / Codex / Agy 10+ 并发现场)|    | - WebSocket 流式对话 + Markdown 视图 |  |
|  +----------------+-----------------+    | - Needs You / 成长提案卡 / 一键 Peek |  |
|                   |                      +------------------+------------------+  |
+-------------------|-----------------------------------------|---------------------+
                    | OpenRPC / PTY                           | 127.0.0.1 HTTP + WS (首帧 Token)
                    v                                         v
+-------------------------------------+    +----------------------------------------+
|         herdr-core (`hc`)           |    |          herdr-botd (`hc-bot`)         |
| - Ghostty 真终端底座 (关窗不死)       |<---| - Brain Engine (单一受控结构化对话通道)  |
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
  - 内置高性能 `bun:sqlite`（原生支持 WAL 与 FTS5 全文索引，独立进程无阻塞风险）、原生 `Bun.serve`（HTTP + WebSocket 共端口）、与 `~/.config/herdr-app/mods/bot-chat/` 共享 TypeScript 类型定义。
  - 通过在 `~/.local/bin/` 放置 `hc-bot` 可执行入口，天然融入工具链（同时提供 `hc-bot mcp` 供各 Agent 挂载记忆检索）。
- **GUI 插件（`mods/bot-chat/`）**：**`gpui-kit` + `gpui-base` 原生 JavaScript Mod**（热重载，`herdr-app check` 静态校验 + `herdr-app shot` 视觉核验）。

---

## 3. 核心子系统详细设计

### 3.1 子系统 0：Brain-Worker 原生对话与执行引擎

#### （1）Brain 与 Worker 职责切分
- **Bot Brain**：默认调用本地已认证的单一主通道（首选 `claude -p --input-format stream-json --output-format stream-json --verbose` 长连接池或受控单轮 resume，备选 Codex App Server JSONL）。组装固定前缀（`SOUL.md` + 冻结版 `MEMORY.md` + `USER.md`，保护 Prompt Cache）与动态上下文（命中记忆、当前聚焦 Space 状态）。
- **Fleet Workers**：凡需修改仓库、运行测试或多模型交叉评审，Brain 调用内部工具 `dispatch_worker(repo, task_spec, agent="claude|codex|agy", mode="readonly|worktree")`，由 `botd` 在 `~/.herdr/worktrees/<repo>/bot-<run_id>` 下通过 **Trusted Wrapper** 启动真实 Ghostty 终端。

#### （2）GPUI `mods/bot-chat/` 关键实现契约（严格对齐 `gpui-kit.d.ts` & `herdr.d.ts`）
- **通信与流式传输**：
  - `gpui-kit` 的 `fetch` 不支持流式 `ReadableStream`，且内置 `import { WebSocket } from "websocket"` 不支持自定义 HTTP Header。因此采用：**本地随机端口 + `~/.local/state/herdr-bot/endpoint.json`（权限 `0600`，含 `{port, token, pid, generation}`）**；Mod 读取后建立 `ws://127.0.0.1:<port>/v1/ws`，**首帧发送 `{type: "auth", token, after_seq}`** 完成鉴权与断线游标续传。
  - 当 `window()?.visible === false` 时暂停高频 UI 动画刷新，窗口恢复可见时按 `after_seq` 增量同步。
- **核心视图组件**：
  - **消息区**：定高容器内嵌 `v_virtual_list`，每条助手消息使用 `TextView.markdown(msgId, content).raw_html(false).selectable(true)`；监听 `.on_selection_change` 提供「引用纠偏」快捷浮窗（用户划选错误结论一键打入纠偏队列）。
  - **输入区**：`TextareaState` 管理键盘焦点（`focus()` / `blur()`），输入 `@` 时直接读取 `herdr` 模块的实时 `spaces()`、`agents()`、`focused()` 提供当前 Space/终端胶囊注入。
  - **Worker 与决策卡片**：实时映射 Worker 的 `OSC 7501` 状态；点击 **Peek** 调用 `run("terminal.peek", {terminal})`（或 `openOverlay` 嵌入 `{terminal}` block），点击 **Keep** 调用 `run("terminal.keep", {terminal})` **并同步通知 `botd` 冻结该 Worker 的自动清理 TTL（所有权移交人类）**。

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
3. **成长提案卡发布**：验证达标后，向 `mods/bot-chat` 推送结构化卡片（展示来源 Episode、提炼内容、留出集通过率），你点击 `[采纳 v1]` 后正式进入 `active` 版本。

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
| **人类中途接管 Worker 现场** | 用户在 GUI 点击 `Keep` 或执行 `hc-bot takeover` 时，`human_kept = 1`，立即暂停自动派发并撤销 `idle_ttl` 自动销毁。 |
| **自我进化写坏规则导致能力退化** | 生产运行严格锁定 `active_version`；Oracle 失败或用户回滚时原子切回 `active_version - 1`，memory Git 仓一键 `git revert`。 |
