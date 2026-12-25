use std::path::{Path, PathBuf};

use herdr_bot_protocol::{
    ApprovalDecision, BoardBotEntry, ChatEnsureRequest, ChatEventRecord, ChatThreadSummary,
    ChatTurnRecord, DaemonClient, DecideApprovalRequest, EvolutionStatsReport, ModelCatalog,
    ModelSelection, ModelSelectionPatch, OrcaBoardResponse, OrcaItemActionRequest, PermissionMode,
    ProtocolError, RunAnswerRequest, RunCancelRequest, RunSnapshotView, SelectModelRequest,
    SetPermissionModeRequest, ToolApprovalRequestPayload, WorkerDispatchRequest, WorkerKeepRequest,
};
use ratatui::style::Style;
use ratatui::text::{Line, Span};

use crate::editor::{RepoCandidate, SpaceCandidate, TerminalCandidate};
use crate::files::{EditTarget, FilePickerRequest};
use crate::markdown::{extract_last_code_block, render_markdown};
use crate::text::{
    Palette, display_width, osc_52_copy, single_line, strip_vt, truncate_display_width,
    turn_separator_lines, wrap_styled_line,
};
use crate::thinking::ThinkingMode;

pub const OSC_52_MAX_BYTES: usize = 74_994;

pub const CLEAR_CONTEXT_NOTICE: &str =
    "── Context cleared · started a fresh session (memory & running jobs kept) ──";
pub const CLEAR_IN_PROGRESS_MSG: &str = "Turn in progress. Run /stop first, then /clear.";

pub const HELP_TEXT: &str = "\
Commands
  /board             Show Needs you, In progress, Planned and Closed
  /act <approve|start|defer|close|cancel> <#shortId|itemId> [choice]
  /workers           List active and recent Workers
  /runs [open|all]           List orchestration runs for this bot
  /run <run_id>              Show run dispatches and questions
  /answer <Q#|qid> <reply>   Answer a worker question (choice # or text)
  /keep <work_id|#N>         Keep a worker terminal and prevent reaping
  /cancel <run_id|disp_id>   Cancel a run or dispatch (kept workers stay)
  /recall [query]    Recall pitfalls and search memory for this repo
  /skills            List skills and their autonomy levels
  /stats             Show evolution stats
  /backfill [days]   Import local agent history (default 14 days)
  /new [thread]      Open a new thread
  /clear             Clear current session context (keeps memory & running jobs)
  /home              Switch back to this bot's Home Chat
  /threads [all]     List threads for this bot (numbered #1, #2, ...)
  /switch <id|#N>    Switch to another thread and load recent history
  /model             Show or switch agent, model and effort
  /agent <id>        Switch agents and restore its saved model
  /effort <level>    Set reasoning effort (or default)
  /dispatch [agent] <repo_or_path> <task...>
  /thinking [summary|on|off] Show or toggle thinking mode (default: summary)
  /approve [once|session]    Approve pending tool request (or press y / a)
  /deny [reason...]          Deny pending tool request (or press n)
  /permission [none|ask|auto]  Show or set tool approval mode (main bot, Claude)
  /copy [reply|code] Copy latest reply or last code block to clipboard
  /files [path]      Browse files with yazi and insert selected paths
  /edit [path]       Edit a file or draft in an external editor
  Ctrl+O             Open the file picker from the current draft
  Ctrl+G             Edit the current draft in an external editor
  @file:<path>       Complete a workspace path (Enter or Tab to browse directories)
  /stop              Cancel the current reply
  /help              Show available commands
  /exit              Exit Herdr Bot TUI
  Ctrl+L             Clear terminal screen locally (keeps session context)";

const MODEL_USAGE: &[&str] = &[
    "/model agent <id>  或  /agent <id>",
    "/model model <name|default>  或  /model set <name|default>",
    "/model effort <low|medium|high|xhigh|max|default>  或  /effort <level|default>",
    "/model reset",
    "/model <agent> [model] [effort]",
];

const KNOWN_PROVIDERS: &[&str] = &[
    "auto",
    "gateway",
    "claude",
    "claude-carbon",
    "codex",
    "agy",
    "gemini",
    "deterministic",
];

const WORKER_AGENTS: &[&str] = &["codex", "claude", "claude-carbon", "agy", "gemini"];

fn unquote_path_arg(path: &str) -> Option<&str> {
    match path.chars().next() {
        Some(quote @ ('\'' | '"')) => path[quote.len_utf8()..].strip_suffix(quote),
        _ => Some(path),
    }
}

pub fn parse_files_command(input: &str) -> Option<FilePickerRequest> {
    let mut parts = input.trim().splitn(2, char::is_whitespace);
    if parts.next()? != "/files" {
        return None;
    }
    let start_path = parts.next().map(|path| {
        let path = path.trim();
        unquote_path_arg(path).unwrap_or(path).to_owned()
    });
    Some(FilePickerRequest { start_path })
}

pub fn parse_edit_command(input: &str) -> Option<Result<EditTarget, String>> {
    if input.contains(['\n', '\r']) {
        return None;
    }
    let mut parts = input.trim().splitn(2, char::is_whitespace);
    if parts.next()? != "/edit" {
        return None;
    }
    let Some(path) = parts.next() else {
        return Some(Ok(EditTarget::Draft));
    };
    Some(
        unquote_path_arg(path.trim())
            .filter(|path| !path.is_empty())
            .map(|path| EditTarget::File(path.to_owned()))
            .ok_or_else(|| {
                "Usage: /edit [path] (use matching quotes around a nonempty path)".to_owned()
            }),
    )
}

pub fn normalize_provider(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed == "antigravity" {
        "agy".to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn normalize_effort(raw: &str) -> Option<String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "default" | "auto" | "none" | "-" => Some(String::new()),
        "low" | "medium" | "high" | "xhigh" | "max" => Some(raw.trim().to_ascii_lowercase()),
        _ => None,
    }
}

pub fn parse_model_patch(command: &str, arg: &str) -> Result<ModelSelectionPatch, String> {
    let trimmed = arg.trim();
    match command {
        "/agent" => {
            let p = normalize_provider(trimmed);
            if !KNOWN_PROVIDERS.contains(&p.as_str()) {
                return Err(format!(
                    "Usage: {}. Run /model for available agents.",
                    MODEL_USAGE[0]
                ));
            }
            Ok(ModelSelectionPatch {
                provider: Some(p),
                model: None,
                effort: None,
            })
        }
        "/effort" => {
            let eff =
                normalize_effort(trimmed).ok_or_else(|| format!("Usage: {}", MODEL_USAGE[2]))?;
            Ok(ModelSelectionPatch {
                provider: None,
                model: None,
                effort: Some(eff),
            })
        }
        "/model" => {
            let mut split = trimmed.splitn(2, char::is_whitespace);
            let sub = split.next().unwrap_or("").trim();
            let val = split.next().unwrap_or("").trim();
            match sub {
                "agent" => parse_model_patch("/agent", val),
                "effort" => parse_model_patch("/effort", val),
                "model" | "set" => {
                    if val.is_empty() {
                        return Err(format!("Usage: {}", MODEL_USAGE[1]));
                    }
                    let model = if val == "default" || val == "-" {
                        String::new()
                    } else {
                        val.to_string()
                    };
                    Ok(ModelSelectionPatch {
                        provider: None,
                        model: Some(model),
                        effort: None,
                    })
                }
                "reset" => {
                    if !val.is_empty() {
                        return Err(format!("Usage: {}", MODEL_USAGE[3]));
                    }
                    Ok(ModelSelectionPatch {
                        provider: Some("auto".to_string()),
                        model: Some(String::new()),
                        effort: Some(String::new()),
                    })
                }
                _ => {
                    let provider = normalize_provider(sub);
                    if !KNOWN_PROVIDERS.contains(&provider.as_str()) {
                        return Err(format!(
                            "Usage: {}. Run /model for available agents.",
                            MODEL_USAGE[0]
                        ));
                    }
                    if val.is_empty() {
                        return Ok(ModelSelectionPatch {
                            provider: Some(provider),
                            model: None,
                            effort: None,
                        });
                    }
                    let tokens: Vec<&str> = val.split_whitespace().collect();
                    if tokens.len() == 2
                        && let Some(eff) = normalize_effort(tokens[1])
                    {
                        let model = if tokens[0] == "default" || tokens[0] == "-" {
                            String::new()
                        } else {
                            tokens[0].to_string()
                        };
                        return Ok(ModelSelectionPatch {
                            provider: Some(provider),
                            model: Some(model),
                            effort: Some(eff),
                        });
                    }
                    let model = if val == "default" || val == "-" {
                        String::new()
                    } else {
                        val.to_string()
                    };
                    Ok(ModelSelectionPatch {
                        provider: Some(provider),
                        model: Some(model),
                        effort: None,
                    })
                }
            }
        }
        _ => Err(format!("Unknown model command: {command}")),
    }
}

pub enum CommandOutcome {
    Print(Vec<Line<'static>>),
    ModelSelected {
        active: ModelSelection,
        catalog: Option<Box<ModelCatalog>>,
        lines: Vec<Line<'static>>,
    },
    ModelSynced {
        active: ModelSelection,
        catalog: Option<Box<ModelCatalog>>,
        lines: Vec<Line<'static>>,
    },
    BoardRefreshed {
        terminals: Vec<TerminalCandidate>,
        lines: Vec<Line<'static>>,
    },
    ClearContext {
        chat_id: String,
        last_seq: u64,
    },
    ThreadsListed {
        thread_ids: Vec<String>,
        lines: Vec<Line<'static>>,
    },
    SwitchThread {
        chat_id: String,
        bot_id: String,
        scope_repo: Option<String>,
        last_seq: u64,
        turns: Vec<ChatTurnRecord>,
        lines: Vec<Line<'static>>,
    },
    SetThinking {
        mode: ThinkingMode,
        lines: Vec<Line<'static>>,
    },
    CancelTurn,
    Exit,
}

pub fn home_chat_id_for_bot(bot_id: &str) -> String {
    if bot_id.is_empty() || bot_id == "main" {
        "default".to_string()
    } else {
        format!("{bot_id}:home")
    }
}

pub fn last_reply_md_from_turns(turns: &[ChatTurnRecord]) -> Option<String> {
    turns
        .iter()
        .rev()
        .find(|t| t.turn_kind == "user" && t.status == "succeeded")
        .and_then(|t| t.reply_md.as_deref())
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

pub fn format_threads_list(
    bot_id: &str,
    current_chat_id: &str,
    threads: &[ChatThreadSummary],
    include_archived: bool,
    width: usize,
) -> String {
    if threads.is_empty() {
        return format!("Threads ({bot_id}): none. Use /new to create a thread.");
    }
    let header = if include_archived {
        format!("Threads ({bot_id}, including archived):")
    } else {
        format!("Threads ({bot_id}):")
    };
    let mut lines = vec![header];
    let preview_width = width.saturating_sub(8).max(20);
    for (idx, t) in threads.iter().enumerate() {
        let num = idx + 1;
        let marker = if t.chat_id == current_chat_id {
            "*"
        } else {
            " "
        };
        let mut tags = Vec::new();
        if t.is_home {
            tags.push("home".to_string());
        }
        if t.archived_at.is_some() {
            tags.push("archived".to_string());
        }
        if t.context_epoch > 1 {
            tags.push(format!("epoch {}", t.context_epoch));
        }
        if let Some(repo) = t.scope_repo.as_deref().filter(|s| !s.is_empty()) {
            tags.push(format!("repo:{repo}"));
        }
        let tag_str = if tags.is_empty() {
            String::new()
        } else {
            format!(" [{}]", tags.join(" · "))
        };
        let title_str = t
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != t.chat_id)
            .map(|title| format!(" — {}", single_line(title)))
            .unwrap_or_default();
        lines.push(format!(
            "{marker} #{num:<2} {}{tag_str}{title_str}",
            t.chat_id
        ));
        if let Some(preview) = t
            .last_turn_preview
            .as_deref()
            .map(single_line)
            .filter(|s| !s.is_empty())
        {
            lines.push(format!(
                "      {}",
                truncate_display_width(&preview, preview_width)
            ));
        }
    }
    lines
        .push("  Use /switch <#N|chat_id> to switch, or /home to return to Home Chat.".to_string());
    lines.join("\n")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CopyOutcome {
    pub osc52_seq: Option<String>,
    pub message: Line<'static>,
}

/// Prepares a local `/copy [reply|code]` action using OSC 52, truncating safely on a UTF-8
/// character boundary whenever the payload exceeds `OSC_52_MAX_BYTES`.
pub fn prepare_copy_command(
    arg: &str,
    last_reply_md: Option<&str>,
    palette: Palette,
) -> CopyOutcome {
    let mode = arg.trim().to_ascii_lowercase();
    let copy_code = match mode.as_str() {
        "" | "reply" => false,
        "code" => true,
        _ => {
            return CopyOutcome {
                osc52_seq: None,
                message: Line::from(Span::styled(
                    "Usage: /copy [reply|code]".to_string(),
                    palette.yellow(),
                )),
            };
        }
    };

    let Some(reply) = last_reply_md.filter(|s| !s.is_empty()) else {
        return CopyOutcome {
            osc52_seq: None,
            message: Line::from(Span::styled(
                "暂无可复制的助手回复。".to_string(),
                palette.yellow(),
            )),
        };
    };

    let (raw_content, label) = if copy_code {
        match extract_last_code_block(reply).filter(|s| !s.is_empty()) {
            Some(code) => (code, "最后一段代码"),
            None => {
                return CopyOutcome {
                    osc52_seq: None,
                    message: Line::from(Span::styled(
                        "上一条回复中未找到代码块。".to_string(),
                        palette.yellow(),
                    )),
                };
            }
        }
    } else {
        (reply.to_string(), "回复")
    };

    let orig_bytes = raw_content.len();
    let (payload, truncated) = truncate_utf8_bytes(&raw_content, OSC_52_MAX_BYTES);
    let seq = osc_52_copy(payload);
    if seq.is_empty() {
        return CopyOutcome {
            osc52_seq: None,
            message: Line::from(Span::styled(
                "复制到剪贴板失败（内容为空或超出 OSC 52 上限）。".to_string(),
                palette.red(),
            )),
        };
    }

    let msg = if truncated {
        Line::from(Span::styled(
            format!(
                "✓ 已复制{label}前 {} 字节到剪贴板（原 {} 字节，超出 OSC 52 上限已截断）",
                payload.len(),
                orig_bytes
            ),
            palette.yellow(),
        ))
    } else {
        Line::from(Span::styled(
            format!(
                "✓ 已复制{label}到剪贴板（{} 字符）",
                payload.chars().count()
            ),
            palette.cyan(),
        ))
    };

    CopyOutcome {
        osc52_seq: Some(seq),
        message: msg,
    }
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> (&str, bool) {
    if s.len() <= max_bytes {
        return (s, false);
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    (&s[..end], true)
}

pub struct CommandContext {
    pub client: DaemonClient,
    pub chat_id: String,
    pub bot_id: String,
    pub repo_slug: String,
    pub cwd: PathBuf,
    pub config_dir: PathBuf,
    pub thinking_mode: ThinkingMode,
    pub active_model: ModelSelection,
    pub cached_threads: Vec<String>,
    pub head_approval: Option<ToolApprovalRequestPayload>,
}

pub async fn execute_slash_command(
    ctx: &CommandContext,
    raw_line: &str,
    width: usize,
    palette: Palette,
) -> Result<CommandOutcome, String> {
    let trimmed = raw_line.trim();
    let mut parts = trimmed.splitn(2, char::is_whitespace);
    let cmd = parts.next().unwrap_or("");
    let arg = parts.next().unwrap_or("").trim();

    match cmd {
        "/exit" | "/quit" => Ok(CommandOutcome::Exit),
        "/stop" => Ok(CommandOutcome::CancelTurn),
        "/help" => Ok(CommandOutcome::Print(plain_block(
            HELP_TEXT,
            width,
            palette.plain(),
        ))),
        "/thinking" => {
            if arg.is_empty() {
                return Ok(CommandOutcome::Print(vec![Line::from(format!(
                    "Thinking: {}",
                    ctx.thinking_mode.as_str()
                ))]));
            }
            let mode = ThinkingMode::parse(arg)
                .ok_or_else(|| "Usage: /thinking [summary|on|off]".to_string())?;
            Ok(CommandOutcome::SetThinking {
                mode,
                lines: vec![Line::from(format!("Thinking: {}", mode.as_str()))],
            })
        }
        "/approve" => {
            let decision = match arg.to_ascii_lowercase().as_str() {
                "" | "once" => ApprovalDecision::AllowOnce,
                "session" => ApprovalDecision::AllowSession,
                _ => return Err("Usage: /approve [once|session]".to_string()),
            };
            let Some(req) = ctx.head_approval.as_ref() else {
                return Err("当前没有待审批的工具请求。".to_string());
            };
            if decision == ApprovalDecision::AllowSession && !req.allow_session_supported {
                return Err("此请求不支持本会话放行，请使用 /approve once 或 /deny。".to_string());
            }
            let resp = ctx
                .client
                .decide_approval(&DecideApprovalRequest {
                    chat_id: ctx.chat_id.clone(),
                    approval_id: req.approval_id.clone(),
                    turn_id: (!req.turn_id.is_empty()).then(|| req.turn_id.clone()),
                    decision,
                    message: None,
                })
                .await
                .map_err(|e| format!("审批失败: {e}"))?;
            let text = if resp.already_resolved {
                format!("审批请求 {} 已处理（{}）。", resp.approval_id, resp.decision.as_str())
            } else {
                match decision {
                    ApprovalDecision::AllowSession => {
                        format!("已提交本会话放行：{}", req.tool_name)
                    }
                    _ => format!("已提交允许一次：{}", req.tool_name),
                }
            };
            Ok(CommandOutcome::Print(vec![Line::from(Span::styled(
                text,
                palette.dim(),
            ))]))
        }
        "/deny" => {
            let Some(req) = ctx.head_approval.as_ref() else {
                return Err("当前没有待审批的工具请求。".to_string());
            };
            let message = (!arg.is_empty()).then(|| arg.to_string());
            let resp = ctx
                .client
                .decide_approval(&DecideApprovalRequest {
                    chat_id: ctx.chat_id.clone(),
                    approval_id: req.approval_id.clone(),
                    turn_id: (!req.turn_id.is_empty()).then(|| req.turn_id.clone()),
                    decision: ApprovalDecision::Deny,
                    message,
                })
                .await
                .map_err(|e| format!("拒绝失败: {e}"))?;
            let text = if resp.already_resolved {
                format!("审批请求 {} 已处理（{}）。", resp.approval_id, resp.decision.as_str())
            } else {
                format!("已提交拒绝：{}", req.tool_name)
            };
            Ok(CommandOutcome::Print(vec![Line::from(Span::styled(
                text,
                palette.dim(),
            ))]))
        }
        "/permission" => {
            if arg.is_empty() {
                let perms = ctx
                    .client
                    .get_permissions(Some(&ctx.bot_id))
                    .await
                    .map_err(|e| format!("读取权限模式失败: {e}"))?;
                let providers = if perms.supported_providers.is_empty() {
                    "claude, claude-carbon".to_string()
                } else {
                    perms.supported_providers.join(", ")
                };
                return Ok(CommandOutcome::Print(vec![
                    Line::from(format!(
                        "Permission mode ({}): {}",
                        perms.bot_id,
                        perms.permission_mode.as_str()
                    )),
                    Line::from(Span::styled(
                        format!(
                            "  生效引擎: {providers} · 审批超时: {}s · 免审规则: {} 条",
                            perms.approval_timeout_ms / 1000,
                            perms.extra_allowed_tools.len()
                        ),
                        palette.dim(),
                    )),
                ]));
            }
            let mode = match arg.to_ascii_lowercase().as_str() {
                "ask" => PermissionMode::Ask,
                "auto" => PermissionMode::Auto,
                "none" => PermissionMode::None,
                _ => return Err("Usage: /permission [none|ask|auto]".to_string()),
            };
            let perms = ctx
                .client
                .set_permission_mode(&SetPermissionModeRequest {
                    bot_id: Some(ctx.bot_id.clone()),
                    permission_mode: mode,
                })
                .await
                .map_err(|e| format!("设置权限模式失败: {e}"))?;
            let note = match perms.permission_mode {
                PermissionMode::Ask => {
                    "推荐模式：安全只读自动放行，其余操作走审批并支持前缀级本会话放行（下一轮 Claude/Claude Carbon 生效）。"
                }
                PermissionMode::Auto => {
                    "高自治少弹窗模式（注意：公司网关下可能自动放行写操作/高危命令，下一轮 Claude/Claude Carbon 生效）。"
                }
                PermissionMode::None => {
                    "已切换为无审批模式，已拒绝当前挂起审批并清空本会话放行规则。"
                }
            };
            Ok(CommandOutcome::Print(vec![
                Line::from(format!(
                    "Permission mode ({}): {}",
                    perms.bot_id,
                    perms.permission_mode.as_str()
                )),
                Line::from(Span::styled(format!("  {note}"), palette.dim())),
            ]))
        }
        "/model" if arg.is_empty() => {
            let catalog = ctx
                .client
                .models(Some(&ctx.bot_id))
                .await
                .map_err(|e| e.to_string())?;
            let active = catalog.active.clone();
            let display = if !ctx.active_model.provider.is_empty() {
                &ctx.active_model
            } else {
                &active
            };
            let text = format_model_catalog(&catalog, display);
            Ok(CommandOutcome::ModelSynced {
                active,
                catalog: Some(Box::new(catalog)),
                lines: plain_block(&text, width, palette.plain()),
            })
        }
        "/model" | "/agent" | "/effort" => {
            let patch = parse_model_patch(cmd, arg)?;
            let req = SelectModelRequest {
                patch,
                source_chat_id: Some(ctx.chat_id.clone()),
                bot_id: if ctx.bot_id == "main" {
                    None
                } else {
                    Some(ctx.bot_id.clone())
                },
            };
            let res = ctx
                .client
                .select_model(&req)
                .await
                .map_err(|e| e.to_string())?;
            let active = res
                .active
                .filter(|_| res.ok)
                .ok_or_else(|| "Invalid botd model selection response".to_string())?;
            let catalog = ctx
                .client
                .models(Some(&ctx.bot_id))
                .await
                .ok()
                .map(Box::new);
            let note = res
                .effective_effort
                .and_then(|e| e.note)
                .map(|n| format!("（{n}）"))
                .unwrap_or_default();
            let msg = format!("已切换引擎为 {}{note}", active.engine_label());
            Ok(CommandOutcome::ModelSelected {
                active,
                catalog,
                lines: vec![Line::from(Span::styled(msg, palette.cyan()))],
            })
        }
        "/board" => {
            let board = ctx
                .client
                .orca_board(Some(&ctx.repo_slug))
                .await
                .map_err(|e| e.to_string())?;
            let terminals = extract_terminal_candidates(&board, &ctx.bot_id);
            let text = format_board(&board);
            Ok(CommandOutcome::BoardRefreshed {
                terminals,
                lines: plain_block(&text, width, palette.plain()),
            })
        }
        "/act" => {
            let (verb, target, choice) = parse_act_args(arg)?;
            let item_id = if target.starts_with('#') {
                let board = ctx
                    .client
                    .orca_board(None)
                    .await
                    .map_err(|e| e.to_string())?;
                find_board_item_by_short_id(&board, target)
                    .ok_or_else(|| format!("Item not found: {target}"))?
            } else {
                target.to_string()
            };
            let res = ctx
                .client
                .orca_item_action(&OrcaItemActionRequest {
                    item_id: item_id.clone(),
                    action: verb.to_string(),
                    choice: choice.map(ToOwned::to_owned),
                })
                .await
                .map_err(|e| e.to_string())?;
            if !res.ok {
                return Err("Invalid botd action response".to_string());
            }
            let status = res.status.unwrap_or_else(|| "updated".to_string());
            Ok(CommandOutcome::Print(vec![Line::from(format!(
                "Updated {item_id} -> {status}"
            ))]))
        }
        "/workers" => {
            let board = ctx
                .client
                .orca_board(None)
                .await
                .map_err(|e| e.to_string())?;
            let terminals = extract_terminal_candidates(&board, &ctx.bot_id);
            let text = format_workers(&board, &ctx.bot_id);
            Ok(CommandOutcome::BoardRefreshed {
                terminals,
                lines: plain_block(&text, width, palette.plain()),
            })
        }
        "/skills" => {
            let board = ctx
                .client
                .orca_board(None)
                .await
                .map_err(|e| e.to_string())?;
            let text = format_skills(&board);
            Ok(CommandOutcome::Print(plain_block(
                &text,
                width,
                palette.plain(),
            )))
        }
        "/stats" => {
            let res = ctx
                .client
                .stats(Some(&ctx.repo_slug))
                .await
                .map_err(|e| e.to_string())?;
            let text = format_stats(&res.stats);
            Ok(CommandOutcome::Print(plain_block(
                &text,
                width,
                palette.plain(),
            )))
        }
        "/runs" => {
            let mode = if arg.is_empty() { "open" } else { arg };
            if mode != "open" && mode != "all" {
                return Err("Usage: /runs [open|all]".to_string());
            }
            let status = if mode == "open" { Some("open") } else { None };
            let res = ctx
                .client
                .list_runs(Some(&ctx.bot_id), status, 20)
                .await
                .map_err(|e| e.to_string())?;
            let text = format_run_list(&res.runs, mode);
            Ok(CommandOutcome::Print(plain_block(
                &text,
                width,
                palette.plain(),
            )))
        }
        "/run" => {
            if arg.is_empty() {
                return Err("Usage: /run <run_id>".to_string());
            }
            let view = resolve_run_view(&ctx.client, &ctx.bot_id, arg).await?;
            let text = format_run_detail(&view);
            Ok(CommandOutcome::Print(plain_block(
                &text,
                width,
                palette.plain(),
            )))
        }
        "/answer" => {
            let mut sp = arg.splitn(2, char::is_whitespace);
            let target = sp.next().unwrap_or("").trim();
            let reply = sp.next().unwrap_or("").trim();
            if target.is_empty() || reply.is_empty() {
                return Err("Usage: /answer <Q#|question_id> <choice#|text>".to_string());
            }
            let runs = ctx
                .client
                .list_runs(Some(&ctx.bot_id), Some("open"), 50)
                .await
                .map_err(|e| e.to_string())?;
            let question = runs
                .runs
                .iter()
                .flat_map(|r| r.questions.iter())
                .find(|q| q.short_id.eq_ignore_ascii_case(target) || q.question_id == target)
                .ok_or_else(|| format!("Question not found: {target}"))?;
            if question.status != "open" {
                return Err(format!(
                    "Question {} is already {} (v{}). Run /runs to refresh.",
                    question.short_id, question.status, question.version
                ));
            }
            let req = build_answer_request(question, reply)?;
            let res = ctx
                .client
                .answer_run_question(&req)
                .await
                .map_err(|e| e.to_string())?;
            if !res.ok {
                return Err(res
                    .message
                    .or(res.error)
                    .unwrap_or_else(|| "Failed to submit answer".to_string()));
            }
            let delivery = if res.delivery.as_deref() == Some("written") {
                "delivered to worker"
            } else {
                "queued for delivery"
            };
            Ok(CommandOutcome::Print(vec![Line::from(format!(
                "Answered {} ({delivery}).",
                question.short_id
            ))]))
        }
        "/keep" => {
            if arg.is_empty() {
                return Err("Usage: /keep <work_id|#N>".to_string());
            }
            let board = ctx
                .client
                .orca_board(None)
                .await
                .map_err(|e| e.to_string())?;
            let (work_id, terminal_id) = resolve_worker_ref(&board, arg)
                .ok_or_else(|| format!("Active worker not found or already closed: {arg}"))?;
            let res = ctx
                .client
                .worker_keep(&WorkerKeepRequest {
                    terminal_id: terminal_id.clone(),
                    work_id: Some(work_id.clone()),
                })
                .await
                .map_err(|e| e.to_string())?;
            if !res.ok || res.updated < 1 {
                return Err(format!(
                    "Keep rejected ({})",
                    res.reason
                        .or(res.error)
                        .unwrap_or_else(|| "not_updated".to_string())
                ));
            }
            let ds = res
                .dispatch_status
                .map(|s| format!(" · dispatch={s}"))
                .unwrap_or_default();
            Ok(CommandOutcome::Print(vec![Line::from(format!(
                "Kept {work_id} ({terminal_id}){ds}."
            ))]))
        }
        "/cancel" => {
            if arg.is_empty() {
                return Err("Usage: /cancel <run_id|dispatch_id>".to_string());
            }
            let runs = ctx
                .client
                .list_runs(Some(&ctx.bot_id), None, 50)
                .await
                .map_err(|e| e.to_string())?;
            let is_dispatch = runs
                .runs
                .iter()
                .flat_map(|r| r.dispatches.iter())
                .any(|d| d.dispatch_id == arg);
            let req = if is_dispatch {
                RunCancelRequest::Dispatch {
                    dispatch_id: arg.to_string(),
                }
            } else {
                let run_id = resolve_run_id_prefix(&runs.runs, arg)
                    .ok_or_else(|| format!("Run or dispatch not found: {arg}"))?;
                RunCancelRequest::Run { run_id }
            };
            let res = ctx
                .client
                .cancel_run_or_dispatch(&req)
                .await
                .map_err(|e| e.to_string())?;
            if !res.ok {
                return Err(format!(
                    "Cancel failed: {}",
                    res.error.unwrap_or_else(|| "unknown_error".to_string())
                ));
            }
            if res.status.as_deref() == Some("taken_over") || res.kept == Some(true) {
                return Ok(CommandOutcome::Print(vec![Line::from(format!(
                    "Kept worker preserved as taken_over (not killed): {arg}"
                ))]));
            }
            let kept_note = if res.taken_over_dispatches.is_empty() {
                String::new()
            } else {
                format!(
                    " (preserved kept dispatches: {})",
                    res.taken_over_dispatches.join(", ")
                )
            };
            Ok(CommandOutcome::Print(vec![Line::from(format!(
                "Canceled {arg}{kept_note}."
            ))]))
        }
        "/recall" => {
            let query = if arg.is_empty() { None } else { Some(arg) };
            let res = ctx
                .client
                .memory_recall(&ctx.repo_slug, query, 8, Some(&ctx.bot_id))
                .await
                .map_err(|e| e.to_string())?;
            let text = format_recall(&res);
            Ok(CommandOutcome::Print(plain_block(
                &text,
                width,
                palette.plain(),
            )))
        }
        "/new" => {
            let thread = if arg.is_empty() {
                let ts = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis())
                    .unwrap_or(0);
                let suffix = &uuid::Uuid::new_v4().to_string()[..8];
                format!("chat-{ts}-{suffix}")
            } else {
                arg.to_string()
            };
            let next_chat_id = if !arg.is_empty() || ctx.bot_id != "main" {
                format!("{}:{thread}", ctx.bot_id)
            } else {
                thread
            };
            let home_chat_id = home_chat_id_for_bot(&ctx.bot_id);
            if next_chat_id == home_chat_id
                || next_chat_id.encode_utf16().count() > 128
                || next_chat_id
                    .chars()
                    .any(|ch| ch.is_whitespace() || ch.is_control())
            {
                return Err("Invalid thread name".to_string());
            }
            let ensured = ctx
                .client
                .ensure_chat(&ChatEnsureRequest {
                    chat_id: next_chat_id.clone(),
                    bot_id: Some(ctx.bot_id.clone()),
                    scope_repo: Some(ctx.repo_slug.clone()),
                })
                .await
                .map_err(|e| e.to_string())?;
            if ensured.bot_id != ctx.bot_id {
                return Err(format!(
                    "Thread does not belong to bot {}: {next_chat_id}",
                    ctx.bot_id
                ));
            }
            Ok(CommandOutcome::SwitchThread {
                chat_id: next_chat_id.clone(),
                bot_id: ensured.bot_id,
                scope_repo: Some(ctx.repo_slug.clone()),
                last_seq: ensured.last_seq,
                turns: Vec::new(),
                lines: vec![Line::from(Span::styled(
                    format!("Switched to new thread: {next_chat_id}"),
                    palette.cyan(),
                ))],
            })
        }
        "/clear" => {
            if !arg.is_empty() {
                return Err("Usage: /clear".to_string());
            }
            match ctx.client.chat_clear(Some(&ctx.chat_id)).await {
                Ok(resp) => Ok(CommandOutcome::ClearContext {
                    chat_id: resp.chat_id,
                    last_seq: resp.last_seq,
                }),
                Err(ProtocolError::HttpStatus { status: 409, .. }) => {
                    Err(CLEAR_IN_PROGRESS_MSG.to_string())
                }
                Err(err) => Err(err.to_string()),
            }
        }
        "/home" => {
            if !arg.is_empty() {
                return Err("Usage: /home".to_string());
            }
            let home_chat = home_chat_id_for_bot(&ctx.bot_id);
            let ensured = ctx
                .client
                .ensure_chat(&ChatEnsureRequest {
                    chat_id: home_chat.clone(),
                    bot_id: Some(ctx.bot_id.clone()),
                    scope_repo: None,
                })
                .await
                .map_err(|e| e.to_string())?;
            if ensured.bot_id != ctx.bot_id {
                return Err(format!(
                    "Thread does not belong to bot {}: {home_chat}",
                    ctx.bot_id
                ));
            }
            let snap = ctx
                .client
                .chat_turns(&home_chat, 6)
                .await
                .map_err(|e| e.to_string())?;
            if snap.bot_id != ctx.bot_id {
                return Err(format!(
                    "Thread does not belong to bot {}: {home_chat}",
                    ctx.bot_id
                ));
            }
            let scope_repo = ctx
                .client
                .chat_threads(Some(&ctx.bot_id), true)
                .await
                .ok()
                .and_then(|resp| {
                    resp.threads
                        .into_iter()
                        .find(|t| t.chat_id == home_chat)
                        .and_then(|t| t.scope_repo)
                });
            Ok(CommandOutcome::SwitchThread {
                chat_id: home_chat.clone(),
                bot_id: snap.bot_id,
                scope_repo,
                last_seq: snap.last_seq,
                turns: snap.turns,
                lines: vec![Line::from(Span::styled(
                    format!("Switched to Home Chat: {home_chat}"),
                    palette.cyan(),
                ))],
            })
        }
        "/threads" => {
            let include_archived = match arg {
                "" => false,
                "all" => true,
                _ => return Err("Usage: /threads [all]".to_string()),
            };
            let resp = ctx
                .client
                .chat_threads(Some(&ctx.bot_id), include_archived)
                .await
                .map_err(|e| e.to_string())?;
            let thread_ids = resp.threads.iter().map(|t| t.chat_id.clone()).collect();
            let text = format_threads_list(
                &resp.bot_id,
                &ctx.chat_id,
                &resp.threads,
                include_archived,
                width,
            );
            Ok(CommandOutcome::ThreadsListed {
                thread_ids,
                lines: plain_block(&text, width, palette.plain()),
            })
        }
        "/switch" => {
            if arg.is_empty() {
                return Err("Usage: /switch <chat_id|#N>".to_string());
            }
            let target = resolve_switch_thread(ctx, arg).await?;
            let snap = ctx
                .client
                .chat_turns(&target.chat_id, 6)
                .await
                .map_err(|e| e.to_string())?;
            if snap.chat_id != target.chat_id || snap.bot_id != ctx.bot_id {
                return Err(format!(
                    "Thread does not belong to bot {}: {}",
                    ctx.bot_id, target.chat_id
                ));
            }
            Ok(CommandOutcome::SwitchThread {
                chat_id: target.chat_id.clone(),
                bot_id: snap.bot_id,
                scope_repo: target.scope_repo,
                last_seq: snap.last_seq,
                turns: snap.turns,
                lines: vec![Line::from(Span::styled(
                    format!("Switched to thread: {}", target.chat_id),
                    palette.cyan(),
                ))],
            })
        }
        "/dispatch" => {
            let bot_dir = ctx.config_dir.join("bots").join(&ctx.bot_id);
            let (agent, repo_path, task_spec) = parse_dispatch_args(arg, &bot_dir, &ctx.cwd)?;
            let res = ctx
                .client
                .worker_dispatch(&WorkerDispatchRequest {
                    chat_id: ctx.chat_id.clone(),
                    repo_path,
                    task_spec,
                    agent: Some(agent),
                    title: None,
                })
                .await
                .map_err(|e| e.to_string())?;
            let text = [
                "Worker dispatched".to_string(),
                format!("  work_id: {}", res.work_id),
                format!("  terminal_id: {}", res.terminal_id),
                format!("  branch: {}", res.branch),
                format!("  worktree_path: {}", res.worktree_path),
            ]
            .join("\n");
            let refreshed = ctx.client.orca_board(Some(&ctx.repo_slug)).await.ok();
            if let Some(board) = refreshed {
                return Ok(CommandOutcome::BoardRefreshed {
                    terminals: extract_terminal_candidates(&board, &ctx.bot_id),
                    lines: plain_block(&text, width, palette.plain()),
                });
            }
            Ok(CommandOutcome::Print(plain_block(
                &text,
                width,
                palette.plain(),
            )))
        }
        "/backfill" => {
            let days = arg.parse::<u32>().unwrap_or(14);
            let text = run_backfill_subprocess(days).await?;
            Ok(CommandOutcome::Print(plain_block(
                &text,
                width,
                palette.plain(),
            )))
        }
        _ => Ok(CommandOutcome::Print(vec![Line::from(format!(
            "Unknown command {cmd}. Type /help for available commands."
        ))])),
    }
}

async fn resolve_switch_thread(
    ctx: &CommandContext,
    raw_target: &str,
) -> Result<ChatThreadSummary, String> {
    let target = raw_target.trim();
    if let Some(num_str) = target.strip_prefix('#') {
        let valid_num = !num_str.is_empty()
            && !num_str.starts_with('0')
            && num_str.bytes().all(|b| b.is_ascii_digit());
        let idx = if valid_num {
            num_str.parse::<usize>().ok().filter(|&n| n >= 1)
        } else {
            None
        }
        .ok_or_else(|| "Usage: /switch <chat_id|#N> (run /threads to see numbers)".to_string())?;

        let candidate_id = if let Some(cached) = ctx.cached_threads.get(idx - 1) {
            cached.clone()
        } else {
            let active = ctx
                .client
                .chat_threads(Some(&ctx.bot_id), false)
                .await
                .map_err(|e| e.to_string())?;
            if active.bot_id != ctx.bot_id {
                return Err(format!("Invalid thread owner for bot {}", ctx.bot_id));
            }
            if let Some(found) = active.threads.into_iter().nth(idx - 1) {
                return Ok(found);
            }
            let all = ctx
                .client
                .chat_threads(Some(&ctx.bot_id), true)
                .await
                .map_err(|e| e.to_string())?;
            if all.bot_id != ctx.bot_id {
                return Err(format!("Invalid thread owner for bot {}", ctx.bot_id));
            }
            return all.threads.into_iter().nth(idx - 1).ok_or_else(|| {
                format!("Thread #{idx} not found. Run /threads to list available threads.")
            });
        };

        let all = ctx
            .client
            .chat_threads(Some(&ctx.bot_id), true)
            .await
            .map_err(|e| e.to_string())?;
        if all.bot_id != ctx.bot_id {
            return Err(format!("Invalid thread owner for bot {}", ctx.bot_id));
        }
        return all
            .threads
            .into_iter()
            .find(|t| t.chat_id == candidate_id)
            .ok_or_else(|| format!("Thread not found for bot {}: {candidate_id}", ctx.bot_id));
    }

    if target.is_empty()
        || target.encode_utf16().count() > 128
        || target
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err("Invalid thread id".to_string());
    }

    let all = ctx
        .client
        .chat_threads(Some(&ctx.bot_id), true)
        .await
        .map_err(|e| e.to_string())?;
    if all.bot_id != ctx.bot_id {
        return Err(format!("Invalid thread owner for bot {}", ctx.bot_id));
    }
    all.threads
        .into_iter()
        .find(|t| t.chat_id == target)
        .ok_or_else(|| format!("Thread not found for bot {}: {target}", ctx.bot_id))
}

async fn run_backfill_subprocess(days: u32) -> Result<String, String> {
    let bin = std::env::var("HC_BOT_BIN").unwrap_or_else(|_| "hc-bot".to_string());
    let output = tokio::process::Command::new(&bin)
        .args(["mem", "backfill", "--days", &days.to_string()])
        .output()
        .await
        .map_err(|e| format!("Failed to invoke `{bin} mem backfill`: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("backfill exited with {}", output.status)
        } else {
            stderr
        });
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(&stdout) {
        let files = val.get("files").and_then(|v| v.as_u64()).unwrap_or(0);
        let imported = val.get("imported").and_then(|v| v.as_u64()).unwrap_or(0);
        return Ok(format!(
            "Backfill complete: {files} files, {imported} records imported."
        ));
    }
    Ok(single_line(&stdout))
}

fn parse_act_args(arg: &str) -> Result<(&str, &str, Option<&str>), String> {
    let usage = "Usage: /act <approve|start|defer|close|cancel> <#shortId|itemId> [choice]";
    let mut parts = arg.splitn(3, char::is_whitespace);
    let verb = parts.next().unwrap_or("").trim();
    let target = parts.next().unwrap_or("").trim();
    let choice = parts.next().map(str::trim).filter(|s| !s.is_empty());
    if !matches!(verb, "approve" | "start" | "defer" | "close" | "cancel") || target.is_empty() {
        return Err(usage.to_string());
    }
    Ok((verb, target, choice))
}

fn find_board_item_by_short_id(board: &OrcaBoardResponse, short_id: &str) -> Option<String> {
    board
        .board
        .needs_you
        .iter()
        .chain(board.board.in_progress.iter())
        .chain(board.board.planned.iter())
        .chain(board.board.closed.iter())
        .find(|item| item.short_id == short_id)
        .map(|item| item.item_id.clone())
}

fn resolve_worker_ref(board: &OrcaBoardResponse, reference: &str) -> Option<(String, String)> {
    let target = reference.trim();
    let target_id = if target.starts_with('#') {
        find_board_item_by_short_id(board, target)?
    } else {
        target.to_string()
    };
    board
        .bots
        .iter()
        .flat_map(|b| b.home_chat.workers.iter())
        .find(|w| w.work_id == target_id)
        .and_then(|w| Some((w.work_id.clone(), w.terminal_id.clone()?)))
}

fn resolve_run_id_prefix(runs: &[RunSnapshotView], reference: &str) -> Option<String> {
    if let Some(exact) = runs.iter().find(|r| r.run.run_id == reference) {
        return Some(exact.run.run_id.clone());
    }
    let matches: Vec<&RunSnapshotView> = runs
        .iter()
        .filter(|r| r.run.run_id.starts_with(reference))
        .collect();
    if matches.len() == 1 {
        Some(matches[0].run.run_id.clone())
    } else {
        None
    }
}

async fn resolve_run_view(
    client: &DaemonClient,
    bot_id: &str,
    reference: &str,
) -> Result<RunSnapshotView, String> {
    if let Ok(resp) = client.get_run(reference, Some(bot_id)).await
        && let Some(run) = resp.run
    {
        return Ok(run);
    }
    let list = client
        .list_runs(Some(bot_id), None, 50)
        .await
        .map_err(|e| e.to_string())?;
    let resolved = resolve_run_id_prefix(&list.runs, reference)
        .ok_or_else(|| format!("Run not found: {reference}"))?;
    list.runs
        .into_iter()
        .find(|r| r.run.run_id == resolved)
        .ok_or_else(|| format!("Run not found: {reference}"))
}

fn build_answer_request(
    q: &herdr_bot_protocol::QuestionView,
    raw_reply: &str,
) -> Result<RunAnswerRequest, String> {
    let reply = raw_reply.trim();
    if !q.choices.is_empty()
        && reply.chars().all(|c| c.is_ascii_digit())
        && let Ok(num) = reply.parse::<usize>()
    {
        if num >= 1 && num <= q.choices.len() {
            return Ok(RunAnswerRequest {
                question_id: q.question_id.clone(),
                version: q.version,
                choice: Some(q.choices[num - 1].clone()),
                text: None,
            });
        }
        if q.allow_text == 0 {
            return Err(format!(
                "Invalid choice number {reply}; expected 1..{}",
                q.choices.len()
            ));
        }
    }
    if q.choices.iter().any(|c| c == reply) {
        return Ok(RunAnswerRequest {
            question_id: q.question_id.clone(),
            version: q.version,
            choice: Some(reply.to_string()),
            text: None,
        });
    }
    Ok(RunAnswerRequest {
        question_id: q.question_id.clone(),
        version: q.version,
        choice: None,
        text: Some(reply.to_string()),
    })
}

fn parse_dispatch_args(
    arg: &str,
    bot_dir: &Path,
    cwd: &Path,
) -> Result<(String, String, String), String> {
    let usage = "Usage: /dispatch [agent] <repo_or_path> <task...>";
    let trimmed = arg.trim();
    if trimmed.is_empty() {
        return Err(usage.to_string());
    }
    let first = trimmed.split_whitespace().next().unwrap_or("");
    let (agent, rest) = if WORKER_AGENTS.contains(&first) {
        (first.to_string(), trimmed[first.len()..].trim_start())
    } else {
        ("codex".to_string(), trimmed)
    };

    let (target, task) = split_target_and_task(rest).ok_or_else(|| usage.to_string())?;
    if target.is_empty() || task.trim().is_empty() || target.chars().any(char::is_control) {
        return Err(usage.to_string());
    }

    let mut repo_path = if Path::new(target).is_absolute() {
        PathBuf::from(target)
    } else {
        cwd.join(target)
    };
    if !repo_path.is_dir()
        && let Some(found) = lookup_project_path(bot_dir, target, cwd)
    {
        repo_path = found;
    }
    if !repo_path.is_dir() {
        return Err(format!("Project or directory not found: {target}"));
    }
    let canonical = std::fs::canonicalize(&repo_path).unwrap_or(repo_path);
    Ok((
        agent,
        canonical.to_string_lossy().into_owned(),
        task.to_string(),
    ))
}

fn split_target_and_task(rest: &str) -> Option<(&str, &str)> {
    let bytes = rest.as_bytes();
    if bytes.is_empty() {
        return None;
    }
    if bytes[0] == b'"' || bytes[0] == b'\'' {
        let quote = bytes[0] as char;
        let end = rest[1..].find(quote)? + 1;
        let target = &rest[1..end];
        let after = rest[end + 1..].trim_start();
        if after.is_empty() {
            return None;
        }
        return Some((target, after));
    }
    let mut sp = rest.splitn(2, char::is_whitespace);
    let target = sp.next()?;
    let task = sp.next()?.trim_start();
    if task.is_empty() {
        return None;
    }
    Some((target, task))
}

fn lookup_project_path(bot_dir: &Path, target: &str, cwd: &Path) -> Option<PathBuf> {
    let index = bot_dir.join("projects.md");
    let content = std::fs::read_to_string(index).ok()?;
    for line in content.lines() {
        let Some(after_bullet) = line.strip_prefix("- ") else {
            continue;
        };
        let Some((raw_name, rest)) = after_bullet.split_once(" — `") else {
            continue;
        };
        let Some((raw_path, _)) = rest.split_once('`') else {
            continue;
        };
        let unescaped = unescape_project_name(raw_name.trim());
        if unescaped == target && !raw_path.is_empty() {
            let p = Path::new(raw_path);
            return Some(if p.is_absolute() {
                p.to_path_buf()
            } else {
                cwd.join(p)
            });
        }
    }
    None
}

fn unescape_project_name(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            if let Some(next) = chars.next() {
                out.push(next);
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Loads `@repo:` and `@space:` completion candidates from `<config_dir>/bots/<bot_id>/projects.md`
/// (falling back to `main/projects.md`) merged with the current `repo_slug`.
pub fn load_projects_candidates(
    config_dir: &Path,
    bot_id: &str,
    current_repo: &str,
) -> (Vec<RepoCandidate>, Vec<SpaceCandidate>) {
    let primary = config_dir.join("bots").join(bot_id).join("projects.md");
    let content = std::fs::read_to_string(&primary)
        .or_else(|_| {
            let fallback = config_dir.join("bots").join("main").join("projects.md");
            std::fs::read_to_string(fallback)
        })
        .unwrap_or_default();
    parse_projects_candidates(&content, current_repo)
}

/// Parses `projects.md` lines generated by `ThreadManager::syncProjects`:
/// `- <name> — \`<path>\`[ · branch <branch>][ · Space <space_id>]`
pub fn parse_projects_candidates(
    content: &str,
    current_repo: &str,
) -> (Vec<RepoCandidate>, Vec<SpaceCandidate>) {
    let mut repos: Vec<RepoCandidate> = Vec::new();
    let mut space_repos: Vec<(String, Vec<String>)> = Vec::new();

    for line in content.lines() {
        let Some(after_bullet) = line.strip_prefix("- ") else {
            continue;
        };
        let Some((raw_name, rest)) = after_bullet.split_once(" — `") else {
            continue;
        };
        let Some((raw_path, after_path)) = rest.split_once('`') else {
            continue;
        };
        let name = unescape_project_name(raw_name.trim());
        if name.is_empty() {
            continue;
        }
        let mut branch: Option<String> = None;
        let mut space_id: Option<String> = None;
        for part in after_path.split(" · ") {
            let trimmed = part.trim();
            if let Some(b) = trimmed.strip_prefix("branch ") {
                let unescaped = unescape_project_name(b.trim());
                if !unescaped.is_empty() {
                    branch = Some(unescaped);
                }
            } else if let Some(sp) = trimmed.strip_prefix("Space ") {
                let unescaped = unescape_project_name(sp.trim());
                if !unescaped.is_empty() {
                    space_id = Some(unescaped);
                }
            }
        }

        if !repos.iter().any(|r| r.name == name) {
            let mut detail_parts = Vec::new();
            if let Some(ref b) = branch {
                detail_parts.push(format!("branch {b}"));
            }
            if !raw_path.trim().is_empty() {
                detail_parts.push(raw_path.trim().to_string());
            }
            repos.push(RepoCandidate {
                name: name.clone(),
                detail: detail_parts.join(" · "),
            });
        }

        if let Some(sp) = space_id {
            if let Some((_, list)) = space_repos.iter_mut().find(|(id, _)| id == &sp) {
                if !list.iter().any(|n| n == &name) {
                    list.push(name);
                }
            } else {
                space_repos.push((sp, vec![name]));
            }
        }
    }

    let current = current_repo.trim();
    if !current.is_empty() && !repos.iter().any(|r| r.name == current) {
        repos.insert(
            0,
            RepoCandidate {
                name: current.to_string(),
                detail: "当前仓库".to_string(),
            },
        );
    }

    let spaces = space_repos
        .into_iter()
        .map(|(id, names)| SpaceCandidate {
            id,
            detail: names.join(", "),
        })
        .collect();

    (repos, spaces)
}

/// Extracts `@terminal:` completion candidates from `OrcaBoardResponse` workers
/// (prioritizing the active bot's workers and deduplicating by `terminal_id`).
pub fn extract_terminal_candidates(
    board: &OrcaBoardResponse,
    bot_id: &str,
) -> Vec<TerminalCandidate> {
    let mut out: Vec<TerminalCandidate> = Vec::new();
    let active_first = board
        .bots
        .iter()
        .filter(|b| b.id == bot_id)
        .chain(board.bots.iter().filter(|b| b.id != bot_id));

    for bot in active_first {
        for w in &bot.home_chat.workers {
            let Some(tid) = w
                .terminal_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if out.iter().any(|t| t.id == tid) {
                continue;
            }
            let mut parts = Vec::new();
            let title = single_line(&w.title);
            if !title.is_empty() {
                parts.push(title);
            }
            if let Some(b) = w.branch.as_deref().filter(|s| !s.is_empty()) {
                parts.push(b.to_string());
            }
            if !w.status.is_empty() {
                parts.push(w.status.clone());
            }
            out.push(TerminalCandidate {
                id: tid.to_string(),
                detail: parts.join(" · "),
            });
        }
    }
    out
}

pub fn format_model_catalog(catalog: &ModelCatalog, display_active: &ModelSelection) -> String {
    let active = display_active;
    let active_entry = catalog.providers.iter().find(|p| p.id == active.provider);
    let launch = active_entry.map(format_launch).unwrap_or_default();
    let eff_applied = catalog
        .effective_effort
        .as_ref()
        .map(|e| {
            if e.applied.is_empty() {
                "引擎默认"
            } else {
                e.applied.as_str()
            }
        })
        .unwrap_or("引擎默认");
    let eff_note = catalog
        .effective_effort
        .as_ref()
        .and_then(|e| e.note.as_deref())
        .map(|n| format!("（{n}）"))
        .unwrap_or_default();

    let mut lines = vec![
        format!(
            "Agent {}{}",
            active.provider,
            if launch.is_empty() {
                String::new()
            } else {
                format!(" · {launch}")
            }
        ),
        format!(
            "Model {}",
            if active.model.is_empty() {
                "引擎默认"
            } else {
                &active.model
            }
        ),
        format!(
            "Effort {} · 生效 {eff_applied}{eff_note}",
            if active.effort.is_empty() {
                "引擎默认"
            } else {
                &active.effort
            }
        ),
        "可用智能体".to_string(),
    ];

    for entry in &catalog.providers {
        let status = if entry.installed {
            "ready"
        } else if entry.id == "gateway" {
            "未配置"
        } else {
            "未安装"
        };
        let mut parts = vec![format!("{} [{status}] {}", entry.id, entry.label)];
        let l = format_launch(entry);
        if !l.is_empty() {
            parts.push(l);
        }
        if !entry.models.is_empty() {
            parts.push(entry.models.join(", "));
        }
        let efforts = if entry.supported_efforts.is_empty() {
            "仅默认".to_string()
        } else {
            entry.supported_efforts.join(", ")
        };
        parts.push(format!("推理强度 {efforts}"));
        lines.push(format!("  {}", parts.join(" · ")));
    }

    if !catalog.herdr_unintegrated.is_empty() {
        lines.push("Herdr 已配置，暂未接入".to_string());
        for extra in &catalog.herdr_unintegrated {
            let st = if extra.installed {
                "ready"
            } else {
                "未安装"
            };
            lines.push(format!(
                "  {} [{st}] {} · {}",
                extra.key, extra.name, extra.source
            ));
        }
    }

    lines.push("用法".to_string());
    for u in MODEL_USAGE {
        lines.push(format!("  {u}"));
    }
    lines.join("\n")
}

fn format_launch(entry: &herdr_bot_protocol::ModelCatalogProvider) -> String {
    match (
        entry.launch_source.as_deref().filter(|s| !s.is_empty()),
        entry.display_target.as_deref().filter(|s| !s.is_empty()),
    ) {
        (Some(s), Some(t)) => format!("{s} → {t}"),
        (Some(s), None) => s.to_string(),
        (None, Some(t)) => t.to_string(),
        (None, None) => String::new(),
    }
}

fn format_board(board: &OrcaBoardResponse) -> String {
    let lanes = [
        ("Needs you", &board.board.needs_you, 0usize),
        ("In progress", &board.board.in_progress, 0usize),
        ("Planned", &board.board.planned, 0usize),
        ("Closed", &board.board.closed, board.board.remaining_closed),
    ];
    let mut lines = Vec::new();
    for (label, items, extra) in lanes {
        lines.push(format!("{label} ({})", items.len() + extra));
        if items.is_empty() {
            lines.push("  —".to_string());
        } else {
            for item in items {
                lines.push(format!("  {} {}", item.short_id, single_line(&item.title)));
            }
        }
    }
    if board.board.remaining_closed > 0 {
        lines.push(format!("  Show {} more", board.board.remaining_closed));
    }
    lines.join("\n")
}

fn format_workers(board: &OrcaBoardResponse, bot_id: &str) -> String {
    let bot = board
        .bots
        .iter()
        .find(|b| b.id == bot_id)
        .or_else(|| board.bots.first());
    let Some(bot) = bot else {
        return "No workers.".to_string();
    };
    if bot.home_chat.workers.is_empty() {
        return "No workers.".to_string();
    }
    let mut lines = vec!["Workers".to_string()];
    for w in &bot.home_chat.workers {
        let mut parts = vec![single_line(&w.title)];
        if let Some(b) = w.branch.as_deref().filter(|s| !s.is_empty()) {
            parts.push(b.to_string());
        }
        if let Some(a) = w.agent.as_deref().filter(|s| !s.is_empty()) {
            parts.push(a.to_string());
        }
        parts.push(w.status.clone());
        if let Some(t) = w.terminal_id.as_deref().filter(|s| !s.is_empty()) {
            parts.push(t.to_string());
        }
        lines.push(format!("  - {}", parts.join(" · ")));
    }
    lines.join("\n")
}

fn format_skills(board: &OrcaBoardResponse) -> String {
    if board.skills.is_empty() {
        return "Skills Registry\n  No candidate or active skills registered yet.".to_string();
    }
    let mut lines = vec![format!(
        "Skills Registry ({} shown)",
        board.skills.len().min(20)
    )];
    for sk in board.skills.iter().take(20) {
        lines.push(format!(
            "  - {} v{} [{}] L{} ({}, scope: {})",
            sk.skill_slug, sk.version, sk.status, sk.level, sk.artifact_kind, sk.repo_scope
        ));
    }
    lines.join("\n")
}

fn format_stats(stats: &EvolutionStatsReport) -> String {
    let pct = |v: f64| format!("{}%", (v * 100.0).round() as i64);
    let blockers = if stats.top_blockers.is_empty() {
        "none".to_string()
    } else {
        stats
            .top_blockers
            .iter()
            .map(|b| format!("{}({})", b.tag, b.count))
            .collect::<Vec<_>>()
            .join(", ")
    };
    [
        format!("Evolution Stats ({} runs)", stats.total_runs),
        format!(
            "  Independent completion: {}",
            pct(stats.independent_completion_rate)
        ),
        format!(
            "  First-pass acceptance: {}",
            pct(stats.first_pass_acceptance_rate)
        ),
        format!(
            "  Avg human interventions: {:.2}",
            stats.avg_human_interventions
        ),
        format!("  Top blockers: {blockers}"),
    ]
    .join("\n")
}

fn format_recall(res: &herdr_bot_protocol::MemoryRecallResponse) -> String {
    let mut sections = Vec::new();
    for p in res.pitfalls.iter().take(5) {
        let mut line = format!("  - [{}] {}", p.verified_level, single_line(&p.title));
        if let Some(pm) = p
            .pitfalls_md
            .as_deref()
            .map(single_line)
            .filter(|s| !s.is_empty())
        {
            line.push_str(": ");
            line.push_str(&truncate_display_width(&pm, 100));
        }
        sections.push(line);
    }
    for c in res.user_corrections.iter().take(5) {
        sections.push(format!("  - {}", single_line(c)));
    }
    for ep in res.episodes.iter().take(5) {
        sections.push(format!(
            "  - {} ({}) — {}",
            single_line(&ep.title),
            ep.verified_level,
            truncate_display_width(&single_line(&ep.summary_md), 100)
        ));
    }
    let mut lines = vec![format!("Memory Recall (repo: {})", res.repo_slug)];
    if sections.is_empty() {
        lines.push("  No pitfalls or matching memory episodes found.".to_string());
    } else {
        lines.extend(sections);
    }
    lines.join("\n")
}

fn format_run_list(runs: &[RunSnapshotView], mode: &str) -> String {
    if runs.is_empty() {
        return format!("No {}runs.", if mode == "all" { "" } else { "open " });
    }
    runs.iter()
        .map(|view| {
            let open_qs: Vec<&str> = view
                .questions
                .iter()
                .filter(|q| q.status == "open")
                .map(|q| q.short_id.as_str())
                .collect();
            let q_tag = if open_qs.is_empty() {
                String::new()
            } else {
                format!(" · needs_you({})", open_qs.join(","))
            };
            let obj = truncate_display_width(&single_line(&view.run.objective), 80);
            format!(
                "{} [{}] {}/{} settled (run:{} wait:{} q:{}){q_tag}\n  {obj}",
                view.run.run_id,
                view.run.status,
                view.progress.settled,
                view.progress.total,
                view.progress.running,
                view.progress.waiting,
                view.progress.queued
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn format_run_detail(view: &RunSnapshotView) -> String {
    let mut lines = vec![
        format!(
            "Run {} [{}] · bot={} · {}/{} settled",
            view.run.run_id,
            view.run.status,
            view.run.initiator_bot_id,
            view.progress.settled,
            view.progress.total
        ),
        format!(
            "Objective: {}",
            truncate_display_width(&single_line(&view.run.objective), 240)
        ),
    ];
    if let Some(st) = view.run.summary_turn_id.as_deref() {
        lines.push(format!(
            "Summary turn: {st} (attempts={})",
            view.run.summary_attempts
        ));
    }
    lines.push("Dispatches:".to_string());
    for d in &view.dispatches {
        let target = d.target_agent.as_deref().unwrap_or(&d.target_kind);
        let work = d
            .work_id
            .as_deref()
            .map(|w| format!(" work={w}"))
            .unwrap_or_default();
        let note = d
            .result_json
            .as_deref()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
            .and_then(|v| {
                v.get("text")
                    .or_else(|| v.get("reason"))
                    .and_then(|s| s.as_str())
                    .map(|s| format!(" — {}", truncate_display_width(&single_line(s), 120)))
            })
            .unwrap_or_default();
        lines.push(format!(
            "  #{} {} [{}] {} ({target}){work}{note}",
            d.seq,
            d.dispatch_id,
            d.status,
            single_line(&d.title)
        ));
    }
    if !view.questions.is_empty() {
        lines.push("Questions:".to_string());
        for q in &view.questions {
            let delivery = if q.status == "answered" {
                if q.delivered_at.is_some() {
                    "delivered"
                } else {
                    "pending_delivery"
                }
            } else {
                &q.status
            };
            lines.push(format!(
                "  {} ({}) [{delivery}] v{}: {}",
                q.short_id,
                q.question_id,
                q.version,
                truncate_display_width(&single_line(&q.prompt), 160)
            ));
            if !q.choices.is_empty() {
                let cs: Vec<String> = q
                    .choices
                    .iter()
                    .enumerate()
                    .map(|(i, c)| format!("{}) {}", i + 1, single_line(c)))
                    .collect();
                let extra = if q.allow_text != 0 {
                    " (or free text)"
                } else {
                    ""
                };
                lines.push(format!("    choices: {}{extra}", cs.join(" | ")));
            }
            if q.status == "open" {
                lines.push(format!("    -> /answer {} <choice#|text>", q.short_id));
            }
        }
    }
    lines.join("\n")
}

pub fn format_status_header(
    bot: Option<&BoardBotEntry>,
    chat_id: &str,
    active_model: &ModelSelection,
    episodes_total: usize,
    width: usize,
    palette: Palette,
) -> Vec<Line<'static>> {
    let bot_name = bot
        .map(|b| single_line(&b.name))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Herdr Bot".to_string());
    let needs_you = bot.map(|b| b.needs_you_count).unwrap_or(0);
    let working_workers = bot
        .map(|b| {
            b.home_chat
                .workers
                .iter()
                .filter(|w| w.status == "working")
                .count()
        })
        .unwrap_or(0);

    let line = Line::from(vec![
        Span::styled(format!("{bot_name} TUI"), palette.cyan_bold()),
        Span::styled(" · ", palette.dim()),
        Span::raw(format!("Thread {chat_id}")),
        Span::styled(" · ", palette.dim()),
        Span::styled(active_model.engine_label(), palette.yellow()),
        Span::styled(" · daemon · ", palette.dim()),
        Span::raw(format!("Needs you {needs_you}")),
        Span::styled(" · ", palette.dim()),
        Span::raw(format!("Workers {working_workers}")),
        Span::styled(" · ", palette.dim()),
        Span::raw(format!("记忆 {episodes_total}")),
        Span::styled(" · /model · /runs · /thinking · /help", palette.dim()),
    ]);
    let mut out = wrap_styled_line(&line, width.max(20), "  ", Style::default());
    out.push(Line::from(Span::styled(
        "─".repeat(width.clamp(12, 88)),
        palette.border(),
    )));
    out
}

pub fn format_history_turns(
    turns: &[ChatTurnRecord],
    width: usize,
    palette: Palette,
) -> Vec<Line<'static>> {
    let mut out = Vec::new();
    for turn in turns {
        if turn.status != "succeeded" {
            continue;
        }
        let Some(reply_md) = turn.reply_md.as_deref() else {
            continue;
        };
        if !out.is_empty() {
            out.extend(turn_separator_lines(width, palette));
        }
        if turn.turn_kind == "run_summary" {
            out.push(Line::from(Span::styled(
                "[run 汇总]".to_string(),
                palette.cyan_bold(),
            )));
            out.extend(render_markdown(reply_md, width, palette));
        } else if turn.turn_kind == "bot_delegate" {
            out.push(Line::from(vec![
                Span::styled("[delegate] ".to_string(), palette.cyan()),
                Span::raw(truncate_display_width(&single_line(&turn.user_text), 160)),
            ]));
            out.extend(render_markdown(reply_md, width, palette));
        } else {
            let user_line = Line::from(vec![
                Span::styled("you> ", palette.user_prompt()),
                Span::styled(
                    truncate_display_width(&single_line(&turn.user_text), 200),
                    palette.user_text(),
                ),
            ]);
            out.extend(wrap_styled_line(
                &user_line,
                width.max(12),
                "     ",
                Style::default(),
            ));
            out.push(Line::default());
            let preview = truncate_display_width(&single_line(reply_md), 360);
            let reply_line = Line::from(vec![
                Span::styled("assistant> ", palette.cyan()),
                Span::styled(preview, palette.dim()),
            ]);
            out.extend(wrap_styled_line(
                &reply_line,
                width.max(12),
                "  ",
                palette.dim(),
            ));
        }
    }
    out
}

pub enum AsyncEventRoute {
    NotAsync,
    Ignore,
    Notice {
        lines: Vec<Line<'static>>,
        model_sync: Option<ModelSelection>,
    },
}

pub fn route_async_event(
    event: &ChatEventRecord,
    bot_id: &str,
    width: usize,
    palette: Palette,
) -> AsyncEventRoute {
    let p = &event.payload;
    let turn_kind = p.get("turn_kind").and_then(|v| v.as_str());

    if event.kind == "worker_card"
        && p.get("question_id").and_then(|v| v.as_str()).is_some()
        && p.get("status").and_then(|v| v.as_str()) == Some("needs_you")
    {
        return AsyncEventRoute::Notice {
            lines: format_question_card(p, width, palette),
            model_sync: None,
        };
    }

    if event.kind == "run_summary"
        || (event.kind == "turn_done" && turn_kind == Some("run_summary"))
    {
        let run_id = p.get("run_id").and_then(|v| v.as_str()).unwrap_or("run");
        let short_run = &run_id[..run_id.len().min(18)];
        let mut lines = vec![Line::from(Span::styled(
            format!("[run {short_run} 汇总]"),
            palette.cyan_bold(),
        ))];
        if let Some(reply) = p
            .get("reply_md")
            .or_else(|| p.get("text"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        {
            lines.extend(render_markdown(reply, width, palette));
        } else if let Some(err) = p.get("error").and_then(|v| v.as_str()) {
            lines.push(Line::from(Span::styled(single_line(err), palette.red())));
        }
        return AsyncEventRoute::Notice {
            lines,
            model_sync: None,
        };
    }

    if event.kind == "run_update" {
        let title = p
            .get("title")
            .or_else(|| p.get("dispatch_id"))
            .and_then(|v| v.as_str())
            .map(single_line)
            .unwrap_or_else(|| "dispatch".to_string());
        let status = p
            .get("status")
            .and_then(|v| v.as_str())
            .map(single_line)
            .unwrap_or_else(|| "updated".to_string());
        let summary = p
            .get("summary")
            .and_then(|v| v.as_str())
            .map(|s| truncate_display_width(&single_line(s), 140))
            .unwrap_or_default();
        let mut spans = vec![
            Span::styled("[run] ".to_string(), palette.cyan()),
            Span::raw(format!("{title} · {status}")),
        ];
        if !summary.is_empty() {
            spans.push(Span::styled(format!(" — {summary}"), palette.dim()));
        }
        return AsyncEventRoute::Notice {
            lines: wrap_styled_line(&Line::from(spans), width.max(12), "  ", Style::default()),
            model_sync: None,
        };
    }

    if let Some(tk) = turn_kind
        && tk != "user"
    {
        return AsyncEventRoute::Ignore;
    }

    if event.kind == "system_notice" {
        if let Some(notice_bot) = p.get("bot_id").and_then(|v| v.as_str())
            && notice_bot != bot_id
        {
            return AsyncEventRoute::Ignore;
        }
        let text = p
            .get("text")
            .or_else(|| p.get("message"))
            .and_then(|v| v.as_str())
            .map(single_line)
            .unwrap_or_else(|| "system event".to_string());
        let model_sync = p
            .get("provider")
            .and_then(|v| v.as_str())
            .map(|prov| ModelSelection {
                provider: normalize_provider(prov),
                model: p
                    .get("model")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string(),
                effort: p
                    .get("effort")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string(),
            });
        let line = Line::from(vec![
            Span::styled("[notice] ".to_string(), palette.cyan()),
            Span::raw(text),
        ]);
        return AsyncEventRoute::Notice {
            lines: wrap_styled_line(&line, width.max(12), "  ", Style::default()),
            model_sync,
        };
    }

    if event.kind == "worker_card" {
        let title = p
            .get("title")
            .or_else(|| p.get("work_id"))
            .and_then(|v| v.as_str())
            .map(single_line)
            .unwrap_or_else(|| "Worker".to_string());
        let status = p
            .get("status")
            .and_then(|v| v.as_str())
            .map(single_line)
            .unwrap_or_else(|| "working".to_string());
        let mut meta = vec![title, status];
        if let Some(repo) = p
            .get("repo")
            .or_else(|| p.get("repo_slug"))
            .and_then(|v| v.as_str())
            .map(single_line)
            .filter(|s| !s.is_empty())
        {
            meta.push(repo);
        }
        if let Some(term) = p
            .get("terminal_id")
            .or_else(|| p.get("terminal"))
            .and_then(|v| v.as_str())
            .map(single_line)
            .filter(|s| !s.is_empty())
        {
            meta.push(term);
        }
        let summary = p
            .get("summary")
            .or_else(|| p.get("text"))
            .and_then(|v| v.as_str())
            .map(|s| truncate_display_width(&single_line(s), 160))
            .unwrap_or_default();
        let mut spans = vec![
            Span::styled("[worker] ".to_string(), palette.yellow_bold()),
            Span::raw(meta.join(" · ")),
        ];
        if !summary.is_empty() {
            spans.push(Span::styled(format!(" — {summary}"), palette.dim()));
        }
        return AsyncEventRoute::Notice {
            lines: wrap_styled_line(&Line::from(spans), width.max(12), "  ", Style::default()),
            model_sync: None,
        };
    }

    AsyncEventRoute::NotAsync
}

fn format_question_card(
    p: &serde_json::Value,
    width: usize,
    palette: Palette,
) -> Vec<Line<'static>> {
    let short_id = p
        .get("short_id")
        .or_else(|| p.get("question_id"))
        .and_then(|v| v.as_str())
        .map(single_line)
        .unwrap_or_else(|| "Q?".to_string());
    let title = p
        .get("title")
        .or_else(|| p.get("dispatch_id"))
        .and_then(|v| v.as_str())
        .map(single_line)
        .unwrap_or_else(|| "Worker".to_string());
    let kind = if p.get("kind").and_then(|v| v.as_str()) == Some("escalation") {
        "escalation"
    } else {
        "needs_you"
    };
    let prompt = p
        .get("prompt")
        .or_else(|| p.get("summary"))
        .and_then(|v| v.as_str())
        .map(|s| truncate_display_width(&single_line(s), 400))
        .unwrap_or_default();
    let choices: Vec<String> = p
        .get("choices")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str())
                .map(single_line)
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let allow_text = p.get("allow_text").and_then(|v| v.as_bool()) != Some(false);

    let mut lines = vec![Line::from(vec![
        Span::styled(format!("[{kind}] "), palette.yellow_bold()),
        Span::styled(short_id.clone(), palette.bold()),
        Span::raw(format!(" · {title}")),
    ])];
    if !prompt.is_empty() {
        lines.extend(wrap_styled_line(
            &Line::from(format!("  {prompt}")),
            width.max(12),
            "  ",
            Style::default(),
        ));
    }
    for (idx, choice) in choices.iter().enumerate() {
        lines.push(Line::from(vec![
            Span::raw("  "),
            Span::styled(format!("{}) ", idx + 1), palette.cyan()),
            Span::raw(choice.clone()),
        ]));
    }
    let hint = if !choices.is_empty() {
        if allow_text {
            format!("<1..{}|text>", choices.len())
        } else {
            format!("<1..{}>", choices.len())
        }
    } else {
        "<text>".to_string()
    };
    lines.push(Line::from(Span::styled(
        format!("  Reply: /answer {short_id} {hint}"),
        palette.dim(),
    )));
    lines
}

pub fn plain_block(text: &str, width: usize, style: Style) -> Vec<Line<'static>> {
    let cleaned = strip_vt(text);
    let mut out = Vec::new();
    for raw in cleaned.split('\n') {
        let line = Line::from(Span::styled(raw.to_string(), style));
        if display_width(raw) > width.max(8) {
            out.extend(wrap_styled_line(&line, width.max(8), "  ", style));
        } else {
            out.push(line);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_files_command_with_optional_path_and_balanced_quotes() {
        for (input, expected) in [
            ("  /files \t", None),
            ("/files\t ~/文档/my  dir  ", Some("~/文档/my  dir")),
            (r#"/files "docs/my dir""#, Some("docs/my dir")),
            ("/files ' docs/name ' ", Some(" docs/name ")),
            ("/files '/tmp/don't'", Some("/tmp/don't")),
            ("/files 'unpaired\"", Some("'unpaired\"")),
            (r#"/files """#, Some("")),
        ] {
            assert_eq!(
                parse_files_command(input).unwrap().start_path.as_deref(),
                expected,
                "input {input:?}",
            );
        }
        for input in ["", "/filesfoo", "/files/path", "/file", "echo /files"] {
            assert_eq!(parse_files_command(input), None, "input {input:?}");
        }
    }

    #[test]
    fn parses_edit_command_with_single_line_paths_and_optional_quotes() {
        assert_eq!(parse_edit_command(" /edit\t "), Some(Ok(EditTarget::Draft)));
        for (input, expected) in [
            ("/edit\t docs/my  file.md  ", "docs/my  file.md"),
            (r#"/edit "docs/my file.md""#, "docs/my file.md"),
            (
                "/edit ' docs/don't erase the spaces ' ",
                " docs/don't erase the spaces ",
            ),
            ("/edit docs/don't.md", "docs/don't.md"),
            ("/edit '~'", "~"),
            ("/edit ~/文档/文件.md", "~/文档/文件.md"),
            ("/edit /tmp/file.md", "/tmp/file.md"),
            (r"/edit @file:docs/my\ file.md", r"@file:docs/my\ file.md"),
        ] {
            assert_eq!(
                parse_edit_command(input),
                Some(Ok(EditTarget::File(expected.to_owned()))),
                "input {input:?}",
            );
        }
        for input in [
            r#"/edit """#,
            "/edit ''",
            "/edit '",
            r#"/edit "unclosed"#,
            "/edit 'unclosed\"",
        ] {
            let error = parse_edit_command(input).unwrap().unwrap_err();
            assert!(error.starts_with("Usage: /edit [path]"), "input {input:?}");
        }
        for input in [
            "",
            "/editfoo",
            "/edit/path",
            "echo /edit",
            "/edit\nfile.md",
            "/edit file\n",
            "\n/edit",
            "/edit\rfile",
        ] {
            assert_eq!(parse_edit_command(input), None, "input {input:?}");
        }
    }

    #[test]
    fn help_describes_file_picker_editor_and_workspace_completion() {
        assert!(HELP_TEXT.contains("/files [path]"));
        assert!(HELP_TEXT.contains("Ctrl+O"));
        assert!(HELP_TEXT.contains("/edit [path]"));
        assert!(HELP_TEXT.contains("Ctrl+G"));
        assert!(HELP_TEXT.contains("@file:<path>"));
    }

    #[test]
    fn history_colors_roles_and_separates_only_displayed_turns() {
        let palette = Palette::new(true);
        let turn = |user: &str, reply: &str| ChatTurnRecord {
            turn_kind: "user".into(),
            status: "succeeded".into(),
            user_text: user.into(),
            reply_md: Some(reply.into()),
            ..ChatTurnRecord::default()
        };
        let turns = [
            turn("第一个问题", "第一个回答"),
            ChatTurnRecord {
                status: "interrupted".into(),
                ..turn("跳过", "跳过")
            },
            ChatTurnRecord {
                reply_md: None,
                ..turn("跳过", "跳过")
            },
            turn("第二个问题", "第二个回答"),
        ];
        let lines = format_history_turns(&turns, 80, palette);
        assert_eq!(
            lines
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join("\n"),
            format!(
                "you> 第一个问题\n\nassistant> 第一个回答\n\n{}\n\nyou> 第二个问题\n\nassistant> 第二个回答",
                "┄".repeat(48),
            ),
        );
        assert_eq!(lines[0].spans[0].style, palette.user_prompt());
        assert_eq!(lines[0].spans[1].style, palette.user_text());
        assert_eq!(lines[2].spans[0].style, palette.cyan());
        assert_eq!(lines[2].spans[1].style, palette.dim());
        assert_eq!(lines[4].spans[0].style, palette.turn_separator());

        let plain = format_history_turns(&turns, 80, Palette::new(false));
        assert!(
            plain
                .iter()
                .flat_map(|line| &line.spans)
                .all(|span| span.style == Style::default())
        );
    }

    #[test]
    fn parses_model_agent_and_effort_patches() {
        assert_eq!(
            parse_model_patch("/agent", "antigravity").unwrap(),
            ModelSelectionPatch {
                provider: Some("agy".into()),
                model: None,
                effort: None
            }
        );
        assert_eq!(
            parse_model_patch("/effort", "default").unwrap(),
            ModelSelectionPatch {
                provider: None,
                model: None,
                effort: Some(String::new())
            }
        );
        assert_eq!(
            parse_model_patch("/model", "codex gpt-6.2-sol xhigh").unwrap(),
            ModelSelectionPatch {
                provider: Some("codex".into()),
                model: Some("gpt-6.2-sol".into()),
                effort: Some("xhigh".into())
            }
        );
        assert_eq!(
            parse_model_patch("/model", "reset").unwrap(),
            ModelSelectionPatch {
                provider: Some("auto".into()),
                model: Some(String::new()),
                effort: Some(String::new())
            }
        );
    }

    #[test]
    fn parses_projects_md_repos_and_spaces_with_fallback_repo() {
        let md = "\
# Open Herdr projects

- herdr\\_bot — `/Users/dev/herdr-bot` · branch 模型选择 · Space sp\\_main
- orca — `/Users/dev/orca` · Space sp\\_main
- solo — `/Users/dev/solo` · branch dev
";
        let (repos, spaces) = parse_projects_candidates(md, "current-repo");
        assert_eq!(repos[0].name, "current-repo");
        assert!(
            repos
                .iter()
                .any(|r| r.name == "herdr_bot" && r.detail.contains("模型选择"))
        );
        assert!(repos.iter().any(|r| r.name == "orca"));
        assert!(repos.iter().any(|r| r.name == "solo"));

        assert_eq!(spaces.len(), 1);
        assert_eq!(spaces[0].id, "sp_main");
        assert_eq!(spaces[0].detail, "herdr_bot, orca");
    }

    #[test]
    fn extracts_deduped_terminal_candidates_prioritizing_active_bot() {
        let board = OrcaBoardResponse {
            bots: vec![
                BoardBotEntry {
                    id: "other".into(),
                    home_chat: herdr_bot_protocol::BotHomeChat {
                        workers: vec![herdr_bot_protocol::BoardWorker {
                            terminal_id: Some("t_other".into()),
                            title: "Other task".into(),
                            status: "idle".into(),
                            ..Default::default()
                        }],
                        ..Default::default()
                    },
                    ..Default::default()
                },
                BoardBotEntry {
                    id: "main".into(),
                    home_chat: herdr_bot_protocol::BotHomeChat {
                        workers: vec![
                            herdr_bot_protocol::BoardWorker {
                                terminal_id: Some("t_main".into()),
                                title: "Fix TUI".into(),
                                branch: Some("feat".into()),
                                status: "working".into(),
                                ..Default::default()
                            },
                            herdr_bot_protocol::BoardWorker {
                                terminal_id: Some("t_main".into()),
                                title: "Dup".into(),
                                ..Default::default()
                            },
                        ],
                        ..Default::default()
                    },
                    ..Default::default()
                },
            ],
            ..Default::default()
        };

        let terms = extract_terminal_candidates(&board, "main");
        assert_eq!(terms.len(), 2);
        assert_eq!(terms[0].id, "t_main");
        assert!(terms[0].detail.contains("Fix TUI"));
        assert_eq!(terms[1].id, "t_other");
    }

    #[test]
    fn prepare_copy_command_handles_reply_code_empty_and_utf8_truncation() {
        let palette = Palette::new(false);

        // No reply yet -> clear prompt, no OSC 52.
        let empty = prepare_copy_command("", None, palette);
        assert!(empty.osc52_seq.is_none());
        assert!(empty.message.to_string().contains("暂无可复制"));

        // Invalid subcommand.
        let bad = prepare_copy_command("invalid", Some("hi"), palette);
        assert!(bad.osc52_seq.is_none());
        assert!(bad.message.to_string().contains("Usage: /copy"));

        // Copy full reply.
        let sample_md = "说明：\n```rust\nlet x = 1;\n```\n结尾：\n```sh\necho ok\n```\n";
        let rep = prepare_copy_command("reply", Some(sample_md), palette);
        assert!(
            rep.osc52_seq
                .as_deref()
                .unwrap_or("")
                .starts_with("\x1b]52;c;")
        );
        assert!(rep.message.to_string().contains("已复制回复到剪贴板"));

        // Copy last code block.
        let code = prepare_copy_command("code", Some(sample_md), palette);
        assert!(
            code.osc52_seq
                .as_deref()
                .unwrap_or("")
                .starts_with("\x1b]52;c;")
        );
        assert!(code.message.to_string().contains("已复制最后一段代码"));

        // Copy code when reply has no code blocks.
        let no_code = prepare_copy_command("code", Some("纯文本无代码块"), palette);
        assert!(no_code.osc52_seq.is_none());
        assert!(no_code.message.to_string().contains("未找到代码块"));

        // Oversized UTF-8 CJK payload (> 74_994 bytes) truncates cleanly on char boundary.
        let big = "汉".repeat(30_000); // 90,000 bytes (3 bytes/char)
        let trunc = prepare_copy_command("", Some(&big), palette);
        assert!(
            trunc
                .osc52_seq
                .as_deref()
                .unwrap_or("")
                .starts_with("\x1b]52;c;")
        );
        let msg = trunc.message.to_string();
        assert!(
            msg.contains("超出 OSC 52 上限已截断"),
            "unexpected msg: {msg}"
        );
    }

    #[test]
    fn formats_threads_list_with_numbers_badges_and_cjk_preview_and_home_chat_id() {
        assert_eq!(home_chat_id_for_bot("main"), "default");
        assert_eq!(home_chat_id_for_bot(""), "default");
        assert_eq!(home_chat_id_for_bot("ops"), "ops:home");

        let empty = format_threads_list("main", "default", &[], false, 80);
        assert!(empty.contains("none"));

        let threads = vec![
            ChatThreadSummary {
                chat_id: "default".into(),
                title: None,
                scope_repo: Some("herdr-bot".into()),
                is_home: true,
                context_epoch: 2,
                updated_at: 200,
                archived_at: None,
                last_turn_preview: Some("你好世界这是一段包含中文的长预览消息".into()),
            },
            ChatThreadSummary {
                chat_id: "main:feat-1".into(),
                title: Some("功能开发".into()),
                scope_repo: None,
                is_home: false,
                context_epoch: 1,
                updated_at: 100,
                archived_at: Some(150),
                last_turn_preview: None,
            },
        ];
        let rendered = format_threads_list("main", "default", &threads, true, 60);
        assert!(rendered.contains("including archived"));
        assert!(rendered.contains("* #1  default [home · epoch 2 · repo:herdr-bot]"));
        assert!(rendered.contains("  #2  main:feat-1 [archived] — 功能开发"));
        assert!(rendered.contains("你好世界"));
        assert!(HELP_TEXT.contains("/clear"));
        assert!(HELP_TEXT.contains("/home"));
        assert!(HELP_TEXT.contains("/threads"));
        assert!(HELP_TEXT.contains("/switch"));
        assert!(HELP_TEXT.contains("Ctrl+L"));
    }

    #[tokio::test]
    async fn home_propagates_ensure_error_and_switch_validates_ownership_and_scope_repo() {
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let fail_ensure = Arc::new(AtomicBool::new(true));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let flag = Arc::clone(&fail_ensure);
        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let flag = Arc::clone(&flag);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let Ok(n) = stream.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("");
                    let path = parts.next().unwrap_or("");

                    let (status, body) = if method == "POST" && path == "/v1/chat/ensure" {
                        if flag.load(Ordering::SeqCst) {
                            (
                                "409 Conflict",
                                r#"{"ok":false,"error":"bot_mismatch"}"#.to_string(),
                            )
                        } else {
                            (
                                "200 OK",
                                r#"{"ok":true,"chat_id":"default","bot_id":"main","last_seq":5}"#
                                    .to_string(),
                            )
                        }
                    } else if method == "GET" && path.starts_with("/v1/chat/threads") {
                        (
                            "200 OK",
                            serde_json::json!({
                                "ok": true,
                                "bot_id": "main",
                                "threads": [
                                    {
                                        "chat_id": "default",
                                        "title": null,
                                        "scope_repo": "repo-home",
                                        "is_home": true,
                                        "context_epoch": 1,
                                        "updated_at": 200,
                                        "archived_at": null,
                                        "last_turn_preview": null
                                    },
                                    {
                                        "chat_id": "main:topic-b",
                                        "title": "Topic B",
                                        "scope_repo": "repo-b",
                                        "is_home": false,
                                        "context_epoch": 1,
                                        "updated_at": 150,
                                        "archived_at": null,
                                        "last_turn_preview": "hello"
                                    }
                                ]
                            })
                            .to_string(),
                        )
                    } else if method == "GET" && path.starts_with("/v1/chat/turns") {
                        let chat =
                            if path.contains("main%3Atopic-b") || path.contains("main:topic-b") {
                                "main:topic-b"
                            } else {
                                "default"
                            };
                        (
                            "200 OK",
                            serde_json::json!({
                                "ok": true,
                                "chat_id": chat,
                                "bot_id": "main",
                                "last_seq": 9,
                                "turns": []
                            })
                            .to_string(),
                        )
                    } else {
                        (
                            "404 Not Found",
                            r#"{"ok":false,"error":"not_found"}"#.to_string(),
                        )
                    };

                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let client = DaemonClient::new(herdr_bot_protocol::EndpointFile {
            port,
            token: "test-token".into(),
            pid: 1,
            generation: 1,
        })
        .unwrap();
        let ctx = CommandContext {
            client,
            chat_id: "main:topic-b".into(),
            bot_id: "main".into(),
            repo_slug: "startup-repo".into(),
            cwd: PathBuf::from("/tmp"),
            config_dir: PathBuf::from("/tmp"),
            thinking_mode: ThinkingMode::Summary,
            active_model: ModelSelection::default(),
            cached_threads: vec!["default".into(), "main:topic-b".into()],
            head_approval: None,
        };
        let palette = Palette::new(false);

        // 1. /home propagates ensure_chat error instead of swallowing it.
        let home_err = execute_slash_command(&ctx, "/home", 80, palette)
            .await
            .err()
            .expect("/home must surface ensure_chat error");
        assert!(
            home_err.contains("409") || home_err.contains("bot_mismatch"),
            "got {home_err}"
        );

        // 2. When ensure_chat succeeds, /home returns Home Chat with its scope_repo.
        fail_ensure.store(false, Ordering::SeqCst);
        match execute_slash_command(&ctx, "/home", 80, palette)
            .await
            .expect("/home should succeed")
        {
            CommandOutcome::SwitchThread {
                chat_id,
                bot_id,
                scope_repo,
                last_seq,
                ..
            } => {
                assert_eq!(chat_id, "default");
                assert_eq!(bot_id, "main");
                assert_eq!(scope_repo.as_deref(), Some("repo-home"));
                assert_eq!(last_seq, 9);
            }
            _ => panic!("expected SwitchThread from /home"),
        }

        // 3. /switch rejects nonexistent and foreign-bot threads instead of blind switching.
        let missing_err = execute_slash_command(&ctx, "/switch ops:secret", 80, palette)
            .await
            .err()
            .expect("/switch must reject foreign/missing thread");
        assert!(
            missing_err.contains("Thread not found for bot main"),
            "got {missing_err}"
        );

        // 4. /switch #2 verifies ownership and propagates target thread's scope_repo.
        match execute_slash_command(&ctx, "/switch #2", 80, palette)
            .await
            .expect("/switch #2 should succeed")
        {
            CommandOutcome::SwitchThread {
                chat_id,
                bot_id,
                scope_repo,
                ..
            } => {
                assert_eq!(chat_id, "main:topic-b");
                assert_eq!(bot_id, "main");
                assert_eq!(scope_repo.as_deref(), Some("repo-b"));
            }
            _ => panic!("expected SwitchThread from /switch #2"),
        }

        server.abort();
    }
}
