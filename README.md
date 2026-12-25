# Herdr Bot

Herdr Bot 是 Herdr 的本地常驻 TUI 插件。守护进程 `herdr-botd` 负责对话、Worker 编排和记忆采集。在 Herdr 终端里运行 `hc-bot tui` 即可交互，也可以用 `hc-bot chat` 发送单轮消息。

- **对话**支持 Claude Code、Claude Carbon、Codex、Antigravity、Gemini CLI 和兼容 OpenAI 或 Anthropic 的网关。每个 Bot 可以独立选择智能体、模型和推理强度。
- **编排**把任务派给各自工作树中的 Worker，支持异步问答、人工接管、取消和结果汇总。
- **记忆与自进化**从本地会话沉淀经验，支持按仓库召回、评估和采纳技能，逐级授予执行权限。

```text
Herdr TUI -> hc-bot tui -- HTTP/WS --+
hc-bot chat ------------ HTTP -------+
                                     |
                                     v
                           herdr-botd (127.0.0.1)
                             +-- BotRuntimeManager
                             |   +-- Per Bot
                             |       +-- BrainEngine, ProviderRegistry, CLI SessionPool
                             |       +-- SOUL.md, MEMORY.md, Agent CLI / Gateway
                             +-- RunSupervisor -> Herdr Core -> hc-bot-wrap -> Worker sandbox
                             +-- Harvester <- agent hooks (botd.sock) / local transcripts
                             +-- SQLite (chat, runs, and memory)

MCP client -> hc-bot mcp (stdio) -> SQLite / Worker control
```

## 快速开始

准备 Bun、Herdr Core（`~/.local/bin/hc`）和一个可用的对话后端。CLI 后端请先在本机完成安装和登录。派发 Worker 还需要 macOS Seatbelt 和已有提交的 Git 仓库。

使用网关时，可在启动 daemon 的终端为默认 Bot `main` 设置 `HERDR_BOT_GATEWAY_URL`、`HERDR_BOT_GATEWAY_FORMAT`、`HERDR_BOT_GATEWAY_MODEL` 和 `HERDR_BOT_GATEWAY_API_KEY`。也可以在 Bot 的 `bot.toml` 中填写 `[gateway]`。字段见[配置参考](#配置参考)。

### 1. 安装依赖并注册命令

在本仓库根目录执行。已有同名入口时，先核对链接指向的检出目录。

```bash
bun install
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/bin/hc-bot.ts" "$HOME/.local/bin/hc-bot"
ln -s "$PWD/bin/hc-bot-wrap.ts" "$HOME/.local/bin/hc-bot-wrap"
export PATH="$HOME/.local/bin:$PATH"
```

请让新终端的 `PATH` 也包含 `~/.local/bin`。

已安装 Rust 工具链时，可以用 `bun run build:tui` 构建 `hc-bot-tui`。

### 2. 启动守护进程

```bash
hc-bot daemon start
hc-bot daemon status
```

状态中的 `running: true` 表示 daemon 已通过健康检查。首次启动会初始化默认 Bot `main` 的配置和记忆文件。需要停止服务时执行 `hc-bot daemon stop`。

Rust daemon（Phase 2）可通过 `bun run build:daemon` 构建。执行 `hc-bot daemon start --rust` 或 `HERDR_BOT_RUST_DAEMON=1 hc-bot daemon start` 启用，前台运行时使用 `daemon run --rust`。启动器依次查找 `HERDR_BOT_DAEMON_BIN`、release 和 debug 的 `herdr-botd`，找不到可执行文件时会报错。`bun run build:rust` 同时构建 daemon 和 TUI。

默认使用 TypeScript daemon。在同一状态目录切换实现前，先用 `hc-bot daemon stop` 停止当前实例。Rust 和 TypeScript 共用 `botd.sqlite`、会话历史和事件游标，`daemon status`、`daemon stop` 对两者通用。

Rust daemon 提供聊天、模型选择、看板、记忆召回、统计和 Run 查询。网关 Provider 计划在 Phase 2b 迁移。Chat Thread 管理、项目同步、Worker 调度和保留、提案操作、Run 答复和取消、Hook 采集仍由 TypeScript daemon 提供。Rust daemon 对这些尚未迁移的 HTTP 操作返回 `503`。

### 3. 在 TUI 收到第一条回复

```bash
hc-bot tui
```

输入和输出均为 TTY 且 daemon 在线时，`hc-bot tui` 优先启动 Rust TUI。`HERDR_BOT_TUI_BIN` 可指定二进制路径，默认依次查找 release 和 debug 构建产物。非 TTY、daemon 离线、缺少可执行文件或设置 `HERDR_BOT_LEGACY_TUI=1` 时，使用 TypeScript TUI。

输入 `/model` 查看就绪的智能体。默认 `auto` 优先使用已配置的网关，其次尝试可用的 CLI。要指定后端，输入 `/agent <id>`，将 `<id>` 换成目录中的智能体 ID。然后在 `you>` 后输入「你好，请用一句话介绍你能帮我做什么」并按回车，回复会在 `assistant>` 后流式显示。用 `/help` 查看命令，用 `/exit` 退出。

Rust TUI 在输入区上方临时显示工具调用。`summary` 模式（默认）还会显示思考摘要。模型未提供思考文本时，根据正在运行的命令显示进度，例如「正在检索代码与文件」。助手开始回复时，全部工具调用（含命令与 MCP 工具）和临时思考摘要一并清除。`/thinking` 查看当前模式，`on` 将模型提供的思考内容保留在滚动历史中，`off` 隐藏思考内容。TypeScript TUI 支持 `on` 和 `off`。

Rust TUI 的 Markdown 表格按终端显示列对齐中英文，单元格内的代码、粗体、斜体和删除线在折行或窄屏键值布局中仍保留样式。

输入 `/`、命令参数或 `@repo:`、`@terminal:`、`@space:` 可查看补全候选。用方向键选择，按 `Tab` 或 `Enter` 补全，按 `Esc` 关闭。输入过长时会自动折行。可直接粘贴多行，或在终端支持相应组合键时用 `Alt+Enter` / `Shift+Enter` 换行。

TUI 支持 `--chat <id>` 指定会话、`--repo <slug>` 指定仓库作用域、`--cwd <path>` 指定 TUI 的工作目录。启动时可用 `--provider <id>` 为当前 TUI 指定后端，并搭配 `--model <name>` 覆盖模型。显式启动参数作用于当前 TUI，持久化选择使用 `/model` 系列命令。

只发一条消息时使用 `hc-bot chat "用一句话解释当前项目"`。该入口也接受 `--chat <id>` 和 `--repo <slug>`。

## 核心使用指南

### 流程 A · 独立设置智能体、模型和推理强度

1. 输入 `/model`，查看当前 Agent、Model、Effort、启动来源和生效档位。目录还会列出 Herdr 已发现、暂未接入 Bot 的智能体。
2. 输入 `/agent codex` 切换智能体。请选择目录中就绪的 ID。切换时从 `[model.by_agent]` 恢复目标智能体上次使用的模型，首次使用时采用引擎默认模型。这一步保留当前推理强度。`antigravity` 会归一为 `agy`。
3. 输入 `/model model <name>` 选择该智能体的模型，例如 Codex 目录中的 `gpt-5.4`。`/model model default` 恢复引擎默认模型，`/model set` 是同一操作的别名，`-` 也表示默认。
4. 输入 `/effort high` 仅修改推理强度。`/effort default` 恢复引擎默认，`auto`、`none` 和 `-` 也是默认值的别名。
5. 再输入 `/model`，核对当前选择及「生效」档位。在线时由 daemon 持久化并同步该 Bot 的会话，`local` 模式下 TUI 直接写对应 Bot 的 `bot.toml`。

`/model reset` 把当前选择恢复为 `auto`、默认模型和默认推理强度。旧写法 `/model <agent> [model] [effort]` 仍可用，例如 `/model codex gpt-5.4 high`。只有独立的第三个参数恰好是标准档位时，才按推理强度解析。旧写法 `/model codex` 会为目标智能体选用默认模型，恢复记忆模型请用 `/agent codex`。

#### 智能体从哪里启动

1. 当前 Bot 的 `bot.toml` 中 `[agents.<id>]` 的显式命令和参数。
2. Herdr `programs.json` 对应项的 `run` 数组。`shared.json` 的 `new-menu.agents` 提供名称等目录信息。此层对 `main` 生效。
3. `main` 的 `zsh -lic` 登录 shell 函数探测，结果带缓存。没有更高优先级配置时，能复用登录 shell 中通过 catpaw-gateway 启动的 `codex`，或用户自定义的 `claude`、`claude-carbon` 函数。包装器应将协议帧写到标准输出，将其它日志写到标准错误。
4. 当前 Bot 的 `PATH` 中的可执行文件。
5. 可用的内置回退路径，按智能体和 Bot 作用域解析。

`/model` 用 `bot-config`、`herdr-program`、`shell-function`、`path` 或 `fallback` 标记来源，并显示启动目标。`main` 默认启用第 3 层，设 `allow_shell_launcher = false` 可关闭。

#### 推理强度如何生效

配置中的空字符串 `""` 表示引擎默认。选择会保留请求档位，生效值由实际引擎计算。

| 智能体 | 支持的显式档位 | 生效规则 |
| --- | --- | --- |
| `auto` | `low`、`medium`、`high`、`xhigh`、`max` | 由自动选中的网关或 CLI 决定生效值。 |
| `gateway` | `low`、`medium`、`high` | `xhigh`、`max` 降为 `high`。`effort_mode = "off"` 时由网关使用默认值。 |
| `claude`、`claude-carbon` | `low`、`medium`、`high`、`max` | `xhigh` 降为 `high`。 |
| `codex` | `low`、`medium`、`high`、`xhigh` | `max` 降为 `xhigh`。 |
| `agy` | `low`、`medium`、`high`、`xhigh`、`max` | 按所选档位生效。 |
| `gemini` | 仅默认 | Gemini CLI 没有推理强度参数，适配器走引擎默认。 |
| `deterministic` | 仅默认 | 本地确定性测试后端，使用默认值。 |

例如，切换到 `gemini` 后输入 `/effort high`，`/model` 会显示请求值 `high`、生效值「引擎默认」及原因。配置 `effort_mode = "off"` 的网关也会保留请求值，网关请求省略推理强度字段。

### 流程 B · 从派发到多 Worker 汇总

保持 daemon 在线，并准备一个有 `HEAD` 提交的仓库和可以在沙箱内运行的 Worker CLI。`/dispatch [agent] <repo_or_path> <task...>` 可直接启动单个 Worker，例如 `/dispatch codex /path/to/repo 检查项目的测试入口`。Worker 支持 `claude`、`claude-carbon`、`codex` 和 `agy`，默认 `codex`。`repo_or_path` 可用实际目录或 `projects.md` 收录的项目名，带空格时用引号包住。

1. 在 TUI 选择支持 `run_dispatch` 工具调用的后端，例如已配置且支持工具调用的网关。给 Bot 发普通消息「请用 run_dispatch 给 /path/to/repo 派两个 Codex Worker。第一个只读检查安装入口，第二个先问我检查测试命令还是测试目录，收到答复后再检查。两者都提交检查结果。」将路径替换为实际仓库。Bot 需要有该工具及目标仓库的权限。
2. 输入 `/runs open` 查进行中的 Run，复制 `run_id` 后用 `/run <run_id>` 查看各 Dispatch、`work_id` 和待答问题。已结算的 Run 可以用 `/runs all` 查到。
3. 在 `[needs_you]` 或 `[escalation]` 卡片出现后，按卡片编号作答，例如 `/answer Q1 2` 选第二项。允许自由文本时，也可用 `/answer Q1 检查测试命令`。daemon 离线时，答案先写入同一状态目录的 SQLite，daemon 恢复后自动补投。
4. 如果要接手某个 Worker，用 `/keep <work_id>` 或 `/keep #N` 保留活跃终端，`#N` 使用 Worker 的短编号。需要停止任务时用 `/cancel <run_id|disp_id>` 取消。Keep 先发生时，未结算的 Dispatch 记为 `taken_over`，终端由用户接管并免于自动回收或取消强杀。Done 已结算时，Keep 保留已有结果。
5. 未取消的 Run 在各 Dispatch 结算后唤醒原会话，TUI 会显示 `[run <id> 汇总]`。

`/run` 查看 Run 详情，`/stop` 中断当前 TUI 回复，`/cancel` 取消整个 Run 或一个 Dispatch。

### 多 Bot 隔离管理

在配置根目录的 `bots/` 下创建真实目录即可登记一个 Bot。例如为 `review` 建目录，按[配置参考](#配置参考)写入 `bot.toml` 后，执行 `hc-bot tui --chat review:home` 进入其 Home Chat。默认目录结构如下。

```text
~/.config/herdr-core/
├── bots/
│   ├── main/
│   └── review/
│       ├── bot.toml     # 模型、启动器和授权范围
│       ├── SOUL.md      # Bot 角色与工作约定
│       ├── MEMORY.md    # Bot 的记忆索引
│       └── projects.md  # 项目名称与仓库路径索引
└── memory/              # 共享记忆根目录，含 USER.md
```

daemon 按会话所属的 Bot 维护独立的 Brain、ProviderRegistry 和 CLI 会话池，为各 Bot 读取自己的 `SOUL.md`、`MEMORY.md` 和启动环境。SQLite 与记忆根目录由 daemon 共享，记忆召回及 Bot 工具的访问范围由仓库与工具权限约束。

- `allowed_repos` 管理 Bot 可访问的仓库路径，`allowed_tools` 管理其可调用的工具名。非 `main` Bot 省略时默认为空白名单。
- 非 `main` Bot 的 CLI 使用自己的 `home`。通过 `[model.env]` 或 `[agents.<id>.env]` 提供 CLI 凭证，通过 `[gateway]` 配置网关。宿主机 API Key 自动继承和 Herdr 启动配置发现仅用于 `main`。
- 如果非 `main` Bot 需要自定义启动器，通过 `[agents.<id>].argv` 指定可执行文件或包装器。`allow_shell_launcher` 只控制 `main` 的登录 shell 函数探测。

### 记忆沉淀、召回与 L1–L4 自进化

用 `/backfill [days]` 导入近期 Claude、Codex 和 Antigravity 的本地历史，默认 14 天。Harvester 也可通过 agent hooks 接收会话事件。用 `/recall [query]` 查看当前仓库的坑点和纠偏，附关键词时会检索历史。用 `/skills` 和 `/stats` 检查技能级别和执行统计。

使用 `hc-bot mem`、`hc-bot recall` 维护记忆。用 `hc-bot skill propose`、`evaluate`、`adopt` 提炼、评估和采纳候选技能，用 `hc-bot skill promote` 为对应仓库范围确认晋级。随后可用 `hc-bot run-task --skill <slug> --repo-path <path>` 执行已授予能力的任务，统计由 `hc-bot stats` 提供。完整用法见[命令与接口速查](#命令与接口速查)。

| 自治级别 | `run-task` 行为 |
| --- | --- |
| L1 | 观测和积累证据，任务执行被拒绝。 |
| L2 | 生成执行计划供人工确认。 |
| L3 | 在独立工作树执行和验收，结果进入人工合并确认。 |
| L4 | 验收通过后交付分支、报告和撤销脚本。 |

#### MCP Server

`hc-bot mcp` 提供 stdio MCP 服务。支持 `mcpServers` 的客户端可使用下例，将命令换成当前检出目录下的可执行入口，并让客户端的 `PATH` 能找到 Bun。Claude 对话适配器从对应 Bot 目录查找 `.mcp.json`。

```json
{
  "mcpServers": {
    "herdr-bot": {
      "command": "/path/to/repo/bin/hc-bot.ts",
      "args": ["mcp"]
    }
  }
}
```

要将 MCP 进程绑定到已配置的 Bot 或已有会话，可在进程环境设置 `HERDR_BOT_ID`、`HERDR_BOT_CHAT_ID`。绑定后的调用遵循 Bot 的工具和资源权限。

| 工具 | 用途 |
| --- | --- |
| `memory_search` | 检索历史经验和记忆。 |
| `repo_pitfalls` | 读取仓库坑点、用户纠偏和相关知识。 |
| `record_lesson` | 记录新经验或踩坑记录。 |
| `board_upsert_item` | 新建或更新看板项。 |
| `worker_dispatch` | 派发一个沙箱 Worker。 |
| `worker_status` | 查看 Worker 状态与已有回复。 |
| `worker_stop` | 停止未被人工保留的 Worker。 |
| `run_dispatch` | 创建包含一个或多个 Dispatch 的 Run。 |
| `run_status` | 查看 Run、Dispatch 和待答问题。 |
| `run_cancel` | 取消 Run 并保留人工接管的 Worker。 |

## 配置参考

### 三个目录作用域

| 环境变量 | 默认值 | 内容 |
| --- | --- | --- |
| `HERDR_BOT_CONFIG_DIR` | `~/.config/herdr-core` | `bots/<botId>/` 的配置、角色和索引，以及共享的 `memory/`。 |
| `HERDR_BOT_STATE_DIR` | `~/.local/state/herdr-bot` | `botd.sqlite`、`endpoint.json`、`botd.pid`、`botd.lock`、Hook socket `botd.sock` 及 Worker 运行文件。 |
| `HERDR_APP_HOME` | `~/.config/herdr-app` | Herdr 的 `programs.json` 和 `shared.json`，供 `main` Bot 发现智能体启动器。 |

daemon、TUI、CLI 和 MCP 配合使用时，请给它们相同的配置目录及状态目录。`endpoint.json` 含本地鉴权 Token，按凭证文件处理。

从旧版升级时，可运行 `hc-bot setup` 清理 Herdr 注册项。它匹配并清理 `HERDR_APP_HOME` 下 `programs.json` 中的旧版 `herdr-bot` 程序项，以及 `HERDR_BOT_CONFIG_DIR` 下的旧版 `templates/herdr-bot.md` 模板。

### `bot.toml` 示例

以下示例可作为 `bots/review/bot.toml` 的起点。按用途替换仓库路径、CLI 路径、网关地址和模型名。示例选择 Codex，使用网关时请选择 `gateway` 并提供真实的连接配置。网关与 CLI 凭证只应填入本机配置或显式指定的环境变量。

```toml
name = "Repo Review"
description = "辅助检查仓库与测试流程"
home = "."                            # 相对路径以本 Bot 目录为基准
allowed_repos = ["/path/to/repo"]
allowed_tools = ["memory_search", "repo_pitfalls", "run_dispatch", "run_status", "run_cancel"]
can_delegate_to = []                  # 可委派的 Bot ID
allow_shell_launcher = false          # 登录 shell 探测开关，仅 main 可启用

[model]
provider = "codex"
model = ""                            # 空字符串使用引擎默认模型
effort = "medium"                     # 空字符串使用引擎默认档位
strict_mcp = true                     # Claude 适配器启用严格 MCP 配置
# extra_allowed_tools = []            # Claude CLI 额外工具白名单，仅 main Bot 支持
# permission_mode = "none"            # none | ask | auto，仅 main Bot 可设 ask/auto
# approval_timeout_ms = 300000        # 单次工具审批等待超时（5000–3600000ms）
timeout_ms = 180000                    # 非 CLI 引擎的整轮超时（毫秒）
session_idle_ms = 1800000              # CLI 持久会话空闲回收时间，默认 30 分钟

[model.by_agent]                      # 每个智能体上次选择的模型
claude = "sonnet"
codex = ""

[model.env]                           # 供此 Bot 的 CLI 使用
# OPENAI_API_KEY = "在本机填写"

[gateway]
format = "openai"                     # openai / anthropic
base_url = "https://gateway.example.com/v1"
api_key = ""                          # 使用远程网关时在本机填写
# api_key_env = "EXAMPLE_GATEWAY_API_KEY" # main 可从运行环境读取指定变量
# auth_header = "bearer"              # 默认 OpenAI 用 bearer，Anthropic 用 x-api-key
model = "example-gateway-model"       # 使用网关时换成已部署的模型
models = ["example-gateway-model"]     # /model 目录中的候选项
proxy = ""                            # 可填 HTTP 或 HTTPS 代理，回环目标直连
max_tool_steps = 8
effort_mode = "auto"                  # auto / output_config / anthropic_thinking / off

[agents.codex]
argv = ["/path/to/codex"]              # 首项为可执行文件，后续项为固定参数
protocol = "codex"                    # claude / codex / agy / gemini
label = "Codex"
models = ["gpt-5.4"]

[agents.codex.env]                     # 只覆盖此启动器进程的环境
# OPENAI_BASE_URL = "https://gateway.example.com/v1"

[spaces.review]
memory = "on"                         # on / off
cwd = "/path/to/repo"
repo = "repo"

[dlp]
secrets = []                          # 额外需要遮盖的字符串
```

`[model]` 的 `timeout_ms` 仅对网关（`gateway`）及其他非 CLI 引擎生效，`0` 表示不限时。CLI 智能体（`claude`、`claude-carbon`、`codex`、`agy`、`gemini`）自行管理上游连接、重试与工具超时，运行期间可随时通过 `/stop` 或 `Ctrl+C` 取消。

`[model.env]` 支持 `ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_BASE_URL`、`OPENAI_API_KEY`、`OPENAI_BASE_URL`、`GEMINI_API_KEY`、`GOOGLE_API_KEY`。`[agents.<id>.env]` 用来补充或覆盖该启动器的环境。启动器 ID 使用 `/model` 目录中的内置 CLI ID。

网关的 `effort_mode = "auto"` 对 Anthropic 格式使用 `output_config.effort`，对 OpenAI 格式使用 `reasoning_effort`。`output_config` 显式选择 Anthropic 的该字段，`anthropic_thinking` 在 Anthropic 格式下改用 `thinking.budget_tokens`。`off` 省略推理强度参数。

#### Claude CLI 工具白名单（`[model].extra_allowed_tools`）

`[model].extra_allowed_tools` 用于在默认只读/MCP 白名单之外，为 Claude 协议智能体（`claude`、`claude-carbon`）按规则追加 `--allowedTools` 条目；`codex`、`agy`、`gemini` 与网关会忽略该字段。该字段**仅 `main` Bot 可用**（非 `main` Bot 配置非空列表会直接报错拒绝），支持编辑 `bot.toml` 热重载，变更会自动使对应持久会话重建；若编辑为非法规则，Claude 会话会 fail-closed 拒绝启动，直到配置修复后自动恢复。

规则上限为 32 条、单条不超过 512 字节、逗号拼接总长不超过 8192 字节，保序去重；系统会拒绝逗号、ASCII 控制字符、括号不配平或跨规则偷渡、裸 `Bash`、`Bash(*)` / `Bash(:*)`，以及含 `;`、`&&`、`||`、`|`、`` ` ``、`$(`、`>`、`<` 的规则。

在 `~/.config/herdr-core/bots/main/bot.toml` 中按最小只读集合放行本机 `km` CLI 的示例：

```toml
[model]
provider = "claude"
extra_allowed_tools = [
  "Bash(km --version)",
  "Bash(km --help)",
  "Bash(km get *)",
  "Bash(km search *)",
  "Bash(km search-space *)",
  "Bash(km hierarchy-info *)",
]
```

配置与安全注意事项：

- **不要放行写操作与写盘命令**：不要放行 `km read-file`（支持写盘）以及 `create`、`copy`、`move`、`delete`、`restore`、`edit` 等写子命令。
- **避免过宽规则与漏空格**：严禁写 `Bash(km *)`（会放行全部写命令），也不要写漏空格的 `Bash(km get*)`（可能匹配前缀相近的其他子命令）。
- **确认 daemon 的 `PATH`**：`herdr-botd` 进程环境的 `PATH` 必须包含 `~/.local/bin`（通过 GUI 或 `launchd` 启动时尤其需要核对），否则 `Bash(km ...)` 会找不到可执行文件。
- **间接 Prompt Injection 与数据外泄边界**：`main` Bot 具备本地 `Read` 与宿主环境变量访问能力，叠加可联网的 CLI 后，恶意文档内容理论上可能诱导模型将敏感信息经查询参数外泄；请仅放行最小必要的只读子命令。

#### Claude CLI 工具审批模式（`[model].permission_mode`）

`[model].permission_mode` 控制 Claude 协议智能体（`claude`、`claude-carbon`）执行写操作、安装命令或联网工具时的授权方式，默认值为 `"none"`；`[model].approval_timeout_ms` 控制单次等待人工审批的超时时间（默认 `300000` ms，允许范围 `5000`–`3600000` ms）。可通过编辑 `bot.toml` 热重载，或使用 TUI `/permission` 与 `POST /v1/permissions` 原子切换并持久化。

| 模式 | CLI 启动参数 | 行为说明 |
| --- | --- | --- |
| `none`（默认） | `--permission-prompts none` | 无交互弹窗，仅放行默认只读/MCP 与 `extra_allowed_tools`。 |
| `ask`（推荐） | `--permission-prompts host --permission-prompt-tool stdio` | 开放 `mtskills`、`uv`、`npm`、`curl`、`rkm`、`WebFetch`、`WebSearch`、`Edit`、`Write` 等工具；安全只读复合 Bash 命令（`ls`、`git status`/`log`/`diff`、`km`/`rkm` 只读子命令、`mtskills` 只读子命令、`--help`/`--version` 等，不含危险参数或非常规重定向）自动静默放行；其余写/安装/外网操作弹出 inline 审批卡片，支持 `[y]` 允许一次、`[a]` 按前缀本会话放行（如 `Bash(rkm get *)`、`Bash(mtskills i *)`、`WebFetch(domain:<host>)`，复合命令自动合并已覆盖段）、`[n]` 拒绝。 |
| `auto` | `--permission-mode auto --permission-prompts host --permission-prompt-tool stdio` | 高自治少弹窗模式；若 CLI 仍发出审批请求则复用同一套审批队列。**安全提示**：在部分公司网关下 `auto` 可能自动放行写操作或高危命令；从 `auto` 切回 `ask` 会自动清理旧会话规则并驱逐旧 `auto` 进程，切回 `none` 还会拒绝当前挂起审批（`mode_downgrade`）。 |

作用范围与安全约束：

- **仅限 `main` Bot 的 Claude 用户轮次**：非 `main` Bot 配置 `ask` 或 `auto` 会被拒绝；后台 `run_summary` 等非用户轮次与非 Claude 智能体保持 `none`。
- **仅内存存储、不写盘**：本会话放行规则仅保存在 daemon 内存并随 CLI 会话回收清理（空闲超时、LRU、`/clear`、`permission_scope_hash` 变更或模式切换），绝不写盘到 Claude `localSettings`。
- **脱敏与通知联动**：事件与快照中的 `request_id`、`rule_key` 与命令摘要均脱敏去控制符（回写 CLI `control_response` 仍使用原始请求与参数）；待审批时自动发送 OSC 7501 `blocked`，联动 Herdr 侧栏与 Dock 红点提醒。`safe_readonly` 与 `session_rule` 自动放行在 TUI 中静默跳过 scrollback 打印（保留 DB 审计事件），仅人工审批或拒绝/超时/取消/降级写入紧凑结论行。

### 关键环境变量

以下模型覆盖、网关回退及宿主凭证自动继承规则适用于 `main`。配置了 `[gateway].base_url` 时优先使用该段配置。密钥依次取 `api_key`、`api_key_env` 所指的可见变量，`main` 还可回退到 `HERDR_BOT_GATEWAY_API_KEY`。非 `main` Bot 的运行环境会过滤宿主凭证变量，使用远程网关时请在自己的 `[gateway].api_key` 填写密钥。

| 变量 | 用途 |
| --- | --- |
| `HERDR_BOT_MODEL` | 覆盖 `main` 启动时的 provider ID。模型名称通过 `[model].model` 设置。 |
| `HERDR_BOT_GATEWAY_URL`、`HERDR_BOT_GATEWAY_FORMAT`、`HERDR_BOT_GATEWAY_MODEL`、`HERDR_BOT_GATEWAY_API_KEY` | `main` 的网关环境配置和密钥回退，格式为 `anthropic` 或 `openai`。 |
| `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_API_KEY`、`ANTHROPIC_MODEL`、`ANTHROPIC_DEFAULT_FABLE_MODEL_NAME` | `main` 的 Anthropic 兼容网关回退。用 `AUTH_TOKEN` 时走 Bearer 鉴权，API Key 默认走 `x-api-key`。 |
| `OPENAI_BASE_URL`、`OPENAI_API_KEY`、`OPENAI_MODEL` | `main` 的 OpenAI 兼容网关回退。 |
| `GEMINI_API_KEY`、`GOOGLE_API_KEY` | Gemini CLI 可用的凭证变量，`main` 可继承宿主环境，其他 Bot 可显式配置。 |
| `HTTPS_PROXY`、`https_proxy`、`HTTP_PROXY`、`http_proxy` | `main` 的非回环网关代理回退，`[gateway].proxy` 优先。 |

## 命令与接口速查

### TUI Slash 命令

| 命令 | 用途 |
| --- | --- |
| `/help` | 显示内置帮助。 |
| `/exit`、`/quit` | 退出 TUI。 |
| `/board` | 查看待确认、进行中、计划中和已关闭的看板项。 |
| `/act <approve\|start\|defer\|close\|cancel> <#shortId\|itemId> [choice]` | 操作看板项。 |
| `/workers` | 查看当前 Bot 的活跃及近期 Worker。 |
| `/runs [open\|all]` | 列出当前 Bot 的 Run，默认 `open`。 |
| `/run <run_id>` | 查看 Run、Dispatch 和待答问题。唯一的 Run ID 前缀也可用。 |
| `/answer <Q#\|qid> <选项序号或文本>` | 回答 Worker 问题，选项从 1 开始编号。 |
| `/keep <work_id\|#N>` | 保留活跃 Worker 终端。 |
| `/cancel <run_id\|disp_id>` | 取消 Run 或 Dispatch。 |
| `/recall [query]` | 查看仓库经验，附关键词时搜索记忆。 |
| `/skills` | 列出技能及自治级别。 |
| `/stats` | 查看自进化统计。 |
| `/backfill [days]` | 导入本地历史，默认 14 天。 |
| `/new [thread]` | 新建并切换会话。 |
| `/clear` | 清空当前会话上下文（保留记忆与运行中任务）。 |
| `/home` | 切回当前 Bot 的 Home Chat。 |
| `/threads [all]` | 列出当前 Bot 的会话线程（编号 `#1`、`#2`…）。 |
| `/switch <id\|#N>` | 切换到指定会话线程并加载近期历史。 |
| `/model` | 查看当前选择与智能体目录，子命令见[流程 A](#流程-a--独立设置智能体模型和推理强度)。 |
| `/agent <id>` | 切换智能体并恢复它的记忆模型，同 `/model agent <id>`。 |
| `/effort <level\|default>` | 设置推理强度，同 `/model effort <level\|default>`。 |
| `/dispatch [agent] <repo_or_path> <task...>` | 直接派发一个 Worker。 |
| `/thinking [summary\|on\|off]` | 查看或设置思考显示模式。`summary` 由 Rust TUI 支持。 |
| `/permission [none\|ask\|auto]` | 查看或切换工具审批模式并持久化到 `bot.toml`（仅 `main` Bot / Claude）。 |
| `/approve [once\|session]` | 批准当前待批工具请求（默认 `once`）。 |
| `/deny [reason...]` | 拒绝当前待批工具请求，可附拒绝原因。 |
| `/copy [reply\|code]` | Rust TUI 通过 OSC 52 复制最近一条完整回复（默认）或其中最后一个代码块。终端需允许 OSC 52 写入剪贴板。超长内容按 UTF-8 字符边界截断并提示。 |
| `/files [path]` | 调用 `yazi` 浏览工作区文件并插入所选路径（或按 `Ctrl+O`）。 |
| `/edit [path]` | 在外部编辑器中编辑文件或当前草稿（或按 `Ctrl+G` 编辑草稿）。 |
| `/stop` | 中断当前 TUI 回复。 |

回复期间按 `Ctrl+C` 可以中断回复。有未发送内容时按一次清空输入。空闲且输入为空时，3 秒内按两次退出。待审批卡片展示且输入框为空（无 `Ctrl`/`Alt`/`Shift` 修饰键）时，可按 `y` 允许一次、`a` 本会话放行（仅当当前请求支持安全前缀规则时可用）、`n` 拒绝。

### `hc-bot` CLI

| 子命令 | 常用参数与用途 |
| --- | --- |
| `daemon` | `run` 前台运行，`start` 后台运行，`status` 查看状态，`stop` 停止。 |
| `chat` | `"<message>" [--chat <id>] [--repo <slug>]`，发送单轮消息。 |
| `tui` | `[--chat <id>] [--repo <slug>] [--cwd <path>] [--provider <id>] [--model <name>]`，打开交互终端。 |
| `mem` | `backfill [--days <n>]`、`search <query> [--repo <slug>] [--limit <n>]`、`forget <episode_id>`、`undo`，导入、搜索、遗忘、撤销最近一次记忆提交。 |
| `recall` | `[--cwd <path>] [--query <query>] [--limit <n>]`，召回仓库经验。 |
| `stats` | `[--repo <scope>]`，查看自进化统计。 |
| `skill` | `list`、`propose`、`evaluate <slug> <version>`、`adopt <slug> <version> [--repo <scope>]`、`promote <slug> <3\|4> [--repo <scope>]`。 |
| `board` | `upsert --kind <kind> --status <status> --title <title>`，写入看板项。 |
| `worker` | `dispatch --repo-path <path> --task "<spec>"`、`status [work_id]`、`stop <work_id>`、`keep <work_id> <terminal_id>`、`reap`、`consume-reply <work_id> <terminal_id>`。 |
| `run` | `status [run_id] [--bot <id>] [--status <status>]`、`answer <Q#\|question_id> (--choice <value> \| --text <text>) [--version <n>]`、`cancel <run_id\|dispatch_id>`。 |
| `run-task` | `--skill <slug> --repo-path <path>`，可选 `--repo-scope <scope>`、`--prompt <text>` 和 `--implementer-cmd <cmd>`。 |
| `mcp` | 启动 stdio MCP 服务。 |
| `reply` | `--kind <done\|question\|escalation> --text <text>` 或用 `--text-file <path\|->` 读文件或标准输入，`read-answer <event_id>` 读取答案。 |
| `setup` | `[--app-home <path>] [--bin <path>]`，清理旧版 Herdr 程序和模板注册项。 |

### 本机 HTTP 与 WebSocket

daemon 监听 `127.0.0.1`，端口和 Human Token 从当前状态目录的 `endpoint.json` 读取。`GET /v1/health` 可直接探测，其余 HTTP 接口使用 `Authorization: Bearer <token>`。下表接口默认要求 Human Token，`GET /v1/orca/runs` 也接受作用域内的 Bot Token。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/v1/health` | 健康检查。 |
| GET | `/v1/models` | 当前三维选择、智能体目录和生效推理强度。 |
| POST | `/v1/models/select` | 部分更新三维选择。 |
| GET | `/v1/chat/events` | 按 `chat_id`、`after_seq` 读取会话事件。 |
| GET | `/v1/chat/approvals` | 按 `chat_id` 拉取待审批队列快照与水位（`last_seq`），用于启动与重连恢复（仅限 Human Token）。 |
| POST | `/v1/chat/approvals/decide` | 提交 `allow_once` / `allow_session` / `deny` 审批决策（仅限 Human Token）。 |
| GET | `/v1/permissions` | 读取指定 Bot（默认 `main`）的 `permission_mode`、`approval_timeout_ms`、`extra_allowed_tools` 与支持引擎（仅限 Human Token）。 |
| POST | `/v1/permissions` | 原子更新并持久化 `[model].permission_mode`（`none` / `ask` / `auto`，仅限 Human Token）。 |
| POST | `/v1/chat/send`、`/v1/chat/cancel` | 提交消息或中断当前轮。发送时可按轮提供 `provider`、`model`、`effort`。 |
| GET | `/v1/orca/board`、`/v1/orca/runs` | 看板快照、Run 列表及详情。 |
| POST | `/v1/orca/items/action`、`/v1/orca/runs/answer`、`/v1/orca/runs/cancel` | 处理看板项、提交问题答案及取消编排。 |
| POST | `/v1/threads/open`、`/v1/threads/stop`、`/v1/threads/close` | 打开、停止、关闭或归档 Chat Thread。 |
| POST | `/v1/worker/keep`、`/v1/projects/sync` | 保留 Worker 终端、同步项目索引。 |
| POST | `/v1/corrections`、`/v1/proposals/action` | 提交用户纠偏、处理提案。 |
| GET | `/v1/stats`、`/v1/summary` | 自进化统计及摘要。 |
| WS | `/v1/ws` | 鉴权、订阅、流式收发和控制。 |

`POST /v1/models/select` 可发送 `{"patch":{"effort":"high"}}` 来只改推理强度，也兼容平铺的 `provider`、`model`、`effort`。可在外层指定 `bot_id` 或 `source_chat_id`，两者同时传入时会校验会话归属。返回 `ok`、`bot_id`、完整 `active` 和 `effective_effort`。HTTP 请求中的默认档位写作 `""`。

连接 `ws://127.0.0.1:<port>/v1/ws` 后，首帧发送 `{"type":"auth","token":"<token>","chat_id":"default","after_seq":0}`。鉴权成功后可发送 `subscribe`、`chat_send`、`chat_cancel` 等帧。`chat_send` 提供 `client_msg_id` 和 `text`，也可提供三维覆盖字段。`auth_ok`、`subscribed` 携带 `active_model`，`event` 帧送达流式回复、`tool_approval_request` / `tool_approval_resolved` 审批事件及 `system_notice` 等会话事件。

### Worker 沙箱与文件协议

调度器用 Herdr Core 启动独立终端，经 `hc-bot-wrap` 在隔离的 Git 工作树和本次 attempt 目录中运行 Worker。Worker 通过 `HC_BOT_ATTEMPT_DIR` 找到自己的投递目录。`hc-bot reply --kind done|question|escalation` 将完成结果、问题或升级写成 `ev.<event_id>.json`，可用 `--choice <value>` 重复传入选项。RunSupervisor 扫描事件并更新 Run。答案写入同一目录的 `answer.<event_id>.json`，Worker 可以执行 `hc-bot reply read-answer <event_id>` 读取。

`hooks/claude-hook.sh`、`hooks/codex-hook.sh`、`hooks/agy-hook.sh` 是运行在宿主侧的记忆采集入口。它们通过 `python3` 把 stdin 的 JSON 事件发给 `botd.sock`，Worker 双向问答使用上面的文件协议。

## 常见故障排查

### TUI 显示 `local` 或连接不到 daemon

先用 `hc-bot daemon status` 确认健康状态，以及 TUI 和 daemon 是否读取了同一个状态目录。`daemon start` 发现同一状态目录已有健康实例时会复用它。怀疑启动的是旧检出目录时，用下面的命令核对进程的入口路径和 PID，再按顺序执行 `hc-bot daemon stop`、`hc-bot daemon start` 并重开 TUI。后台启动超时时，可在无运行实例的情况下执行 `hc-bot daemon run` 查看前台报错。

```bash
ps -axo pid,command | grep -E '[h]c-bot(\.ts)? daemon run'
```

### `/model` 改了但回复仍使用旧模型，或推理强度与预期不一致

检查是否通过 `HERDR_BOT_MODEL` 覆盖了 `main` 的启动后端，或启动 TUI 时传了 `--provider` 和 `--model`。调整对应的启动环境或参数，以当前检出目录重启 daemon，再用 `/model` 查看启动来源、当前选择和生效值。Gateway 的 `effort_mode = "off"` 和 Gemini CLI 都采用引擎默认推理强度，其余降级见[流程 A](#流程-a--独立设置智能体模型和推理强度)。

### 关闭或归档 Chat Thread 失败，或返回 `404`

Home Chat 可停止，尝试强制归档会返回 `400 cannot_archive_home_chat`。关闭普通会话时若收到 `404 not_found`，检查 daemon 是否来自包含 `POST /v1/threads/close` 的当前检出目录，并确认客户端使用相同状态目录下的 endpoint。

### 非 `main` Bot 找不到 Claude 或 Codex，或者提示缺少 API Key

用 `[agents.<id>].argv` 指定可执行文件的绝对路径，在 `[model.env]` 或 `[agents.<id>.env]` 提供所需凭证。使用网关则在该 Bot 的 `[gateway]` 设置地址和密钥来源。`allow_shell_launcher` 只控制 `main` 的登录 shell 探测。修改启动器或网关配置后，重启 daemon 再用 `/model` 核对。

### Worker 的问题未出现，或 `/answer` 后没有恢复

用 `/run <run_id>` 核对问题状态和所属会话，并用 `hc-bot daemon status` 确认 supervisor 在线。答案显示 `pending_delivery` 时，启动同一状态目录的 daemon 等待补投。检查 Worker 是否仍属于本次 attempt。已 Keep 的终端由人工接管，即使答案文件写入也不会自动唤醒，可在该终端用 `hc-bot reply read-answer <event_id>` 查看。若 Done 先被结算，以已有结果为准。

## 开发与测试

在仓库根目录执行。

```bash
bun test
bun run typecheck
```

用 `bun run daemon` 前台启动 daemon 查看日志。

- [技术设计](TECHNICAL_DESIGN.md)
- [实施计划](IMPLEMENTATION_PLAN.md)
