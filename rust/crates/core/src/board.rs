use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

use herdr_bot_protocol::{
    BlockerCount, BoardBotEntry, BoardFilePreview, BoardFiles, BoardSkillEntry,
    BoardThreadSummary, BoardWorker, BotHomeChat, CategoryEvolutionStats, DispatchRecord,
    EpisodesSummary, EvolutionStatsReport, ListRunsResponse, ModelCatalog, OrcaBoardItem,
    OrcaBoardLanes, OrcaBoardResponse, OrcaItemActionInput, OrcaItemActionResponse, QuestionView,
    RunProgress, RunRecord, RunSnapshotView, StatsResponse, SummaryChatDigest,
    SummaryEpisodeDigest, SummaryPendingItem, SummaryResponse,
};
use icu_properties::CodePointMapData;
use icu_properties::props::GeneralCategory;
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::config::{is_valid_bot_id, list_bots};
#[cfg(test)]
use crate::db::PublishedMemoryRev;
use crate::db::{DbHandle, EnsureChatParams, append_event_in, ensure_chat_in, now_ms};
use crate::memory_pub::{
    MemoryDirLock, MemoryGit, assert_no_pending_rollback, assert_no_pending_rollback_in,
    bump_memory_epoch_in, checked_compiler_edits_in, ensure_published_baseline,
    prune_published_views, publish_memory_views_in, reconcile_item_evidence_in,
    reconcile_memory_write, write_memory_commit_in,
};
use crate::redact::{redact_json, redact_text, sha256_hex};
use crate::repo_id::{RepositoryScope, is_canonical_repo_id, nfkc_normalize};
use crate::{CoreError, CoreResult};

#[derive(Debug, Clone)]
struct RawEvolutionRow {
    category: String,
    autonomous: i64,
    oracle_passed: i64,
    first_pass: i64,
    human_interventions: i64,
    blocker_tag: Option<String>,
}

fn summarize_group(rows: &[RawEvolutionRow]) -> (usize, f64, f64, f64) {
    let total = rows.len();
    if total == 0 {
        return (0, 0.0, 0.0, 0.0);
    }
    let mut independent_successes = 0usize;
    let mut total_interventions = 0i64;
    let mut first_pass_successes = 0usize;

    for row in rows {
        if row.autonomous == 1 && row.oracle_passed == 1 && row.human_interventions == 0 {
            independent_successes += 1;
        }
        total_interventions += row.human_interventions;
        if row.first_pass == 1 && row.oracle_passed == 1 {
            first_pass_successes += 1;
        }
    }

    let denom = total as f64;
    (
        total,
        independent_successes as f64 / denom,
        total_interventions as f64 / denom,
        first_pass_successes as f64 / denom,
    )
}

pub fn compute_evolution_stats_in(
    conn: &Connection,
    repo_scope: Option<&str>,
) -> CoreResult<EvolutionStatsReport> {
    let scope = repo_scope.map(str::trim).filter(|s| !s.is_empty());
    let rows: Vec<RawEvolutionRow> = if let Some(repo) = scope {
        let mut stmt = conn
            .prepare(
                "SELECT category, autonomous, oracle_passed, first_pass, human_interventions, blocker_tag
                 FROM evolution_runs
                 WHERE repo_scope = ?1",
            )
            .map_err(|e| CoreError::Internal(format!("evolution_runs query error: {e}")))?;
        stmt.query_map(params![repo], |row| {
            Ok(RawEvolutionRow {
                category: row.get(0)?,
                autonomous: row.get(1)?,
                oracle_passed: row.get(2)?,
                first_pass: row.get(3)?,
                human_interventions: row.get(4)?,
                blocker_tag: row.get(5)?,
            })
        })
        .map_err(|e| CoreError::Internal(format!("evolution_runs map error: {e}")))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| CoreError::Internal(format!("evolution_runs row error: {e}")))?
    } else {
        let mut stmt = conn
            .prepare(
                "SELECT category, autonomous, oracle_passed, first_pass, human_interventions, blocker_tag
                 FROM evolution_runs",
            )
            .map_err(|e| CoreError::Internal(format!("evolution_runs query error: {e}")))?;
        stmt.query_map([], |row| {
            Ok(RawEvolutionRow {
                category: row.get(0)?,
                autonomous: row.get(1)?,
                oracle_passed: row.get(2)?,
                first_pass: row.get(3)?,
                human_interventions: row.get(4)?,
                blocker_tag: row.get(5)?,
            })
        })
        .map_err(|e| CoreError::Internal(format!("evolution_runs map error: {e}")))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| CoreError::Internal(format!("evolution_runs row error: {e}")))?
    };

    let (
        total_runs,
        independent_completion_rate,
        avg_human_interventions,
        first_pass_acceptance_rate,
    ) = summarize_group(&rows);

    let mut blocker_counts: HashMap<String, usize> = HashMap::new();
    let mut by_category_map: BTreeMap<String, Vec<RawEvolutionRow>> = BTreeMap::new();

    for row in rows {
        if let Some(tag) = row.blocker_tag.as_deref().map(str::trim)
            && !tag.is_empty()
        {
            *blocker_counts.entry(tag.to_string()).or_insert(0) += 1;
        }
        by_category_map
            .entry(row.category.clone())
            .or_default()
            .push(row);
    }

    let mut top_blockers: Vec<BlockerCount> = blocker_counts
        .into_iter()
        .map(|(tag, count)| BlockerCount { tag, count })
        .collect();
    top_blockers.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.tag.cmp(&b.tag)));
    top_blockers.truncate(5);

    let mut by_category: Vec<CategoryEvolutionStats> = by_category_map
        .into_iter()
        .map(|(category, group)| {
            let (t, ind, avg, fp) = summarize_group(&group);
            CategoryEvolutionStats {
                category,
                total_runs: t,
                independent_completion_rate: ind,
                avg_human_interventions: avg,
                first_pass_acceptance_rate: fp,
            }
        })
        .collect();
    by_category.sort_by(|a, b| {
        b.total_runs
            .cmp(&a.total_runs)
            .then_with(|| a.category.cmp(&b.category))
    });

    Ok(EvolutionStatsReport {
        total_runs,
        independent_completion_rate,
        avg_human_interventions,
        first_pass_acceptance_rate,
        top_blockers,
        by_category,
    })
}

pub fn get_stats(db: &DbHandle, repo_scope: Option<&str>) -> CoreResult<StatsResponse> {
    let stats = db.with_conn(|conn| compute_evolution_stats_in(conn, repo_scope))?;
    Ok(StatsResponse { ok: true, stats })
}

pub fn build_summary(
    db: &DbHandle,
    repo_scope: Option<&str>,
    secrets: &[String],
) -> CoreResult<SummaryResponse> {
    db.with_conn(|conn| {
        let stats = compute_evolution_stats_in(conn, repo_scope)?;

        let episodes_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM episodes WHERE deleted_at IS NULL",
                [],
                |r| r.get(0),
            )
            .map_err(|e| CoreError::Internal(format!("episodes_count error: {e}")))?;

        let active_skills_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM skills_registry WHERE status = 'active'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| CoreError::Internal(format!("active_skills_count error: {e}")))?;

        let mut pending_stmt = conn
            .prepare(
                "SELECT item_id, kind, status, title, payload_json, updated_at
                 FROM bot_items
                 WHERE status IN ('needs_you', 'working', 'waiting')
                 ORDER BY updated_at DESC
                 LIMIT 20",
            )
            .map_err(|e| CoreError::Internal(format!("pending_items query error: {e}")))?;
        let pending_items: Vec<SummaryPendingItem> = pending_stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, i64>(5)?.max(0) as u64,
                ))
            })
            .map_err(|e| CoreError::Internal(format!("pending_items map error: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("pending_items row error: {e}")))?
            .into_iter()
            .map(|(item_id, kind, status, title, payload_json, updated_at)| {
                let raw_val = serde_json::from_str::<Value>(&payload_json).unwrap_or_else(|_| json!({}));
                SummaryPendingItem {
                    item_id,
                    kind,
                    status,
                    title: redact_text(&title, secrets),
                    payload: redact_json(&raw_val, secrets),
                    updated_at,
                }
            })
            .collect();

        let mut ep_stmt = conn
            .prepare(
                "SELECT episode_id, repo_slug, title, verified_level, summary_md, pitfalls_md, created_at
                 FROM episodes
                 WHERE deleted_at IS NULL
                 ORDER BY created_at DESC
                 LIMIT 8",
            )
            .map_err(|e| CoreError::Internal(format!("recent_episodes query error: {e}")))?;
        let recent_episodes: Vec<SummaryEpisodeDigest> = ep_stmt
            .query_map([], |row| {
                Ok(SummaryEpisodeDigest {
                    episode_id: row.get(0)?,
                    repo_slug: row.get(1)?,
                    title: redact_text(&row.get::<_, String>(2)?, secrets),
                    verified_level: row.get(3)?,
                    summary_md: redact_text(&row.get::<_, String>(4)?, secrets),
                    pitfalls_md: row
                        .get::<_, Option<String>>(5)?
                        .map(|p| redact_text(&p, secrets)),
                    created_at: row.get::<_, i64>(6)?.max(0) as u64,
                })
            })
            .map_err(|e| CoreError::Internal(format!("recent_episodes map error: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("recent_episodes row error: {e}")))?;

        let mut chats_stmt = conn
            .prepare(
                "SELECT chat_id, channel, scope_repo, updated_at
                 FROM chats
                 WHERE archived_at IS NULL
                 ORDER BY updated_at DESC
                 LIMIT 12",
            )
            .map_err(|e| CoreError::Internal(format!("recent_chats query error: {e}")))?;
        let recent_chats: Vec<SummaryChatDigest> = chats_stmt
            .query_map([], |row| {
                Ok(SummaryChatDigest {
                    chat_id: row.get(0)?,
                    channel: row.get(1)?,
                    scope_repo: row.get(2)?,
                    updated_at: row.get::<_, i64>(3)?.max(0) as u64,
                })
            })
            .map_err(|e| CoreError::Internal(format!("recent_chats map error: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("recent_chats row error: {e}")))?;

        Ok(SummaryResponse {
            ok: true,
            episodes_count: episodes_count.max(0) as usize,
            active_skills_count: active_skills_count.max(0) as usize,
            pending_items,
            recent_episodes,
            recent_chats,
            stats,
        })
    })
}

fn resolve_bot_id_for_chat(chat_id: Option<&str>, bot_ids: &HashSet<&str>) -> String {
    if let Some(cid) = chat_id
        && let Some(colon) = cid.find(':')
        && colon > 0
    {
        let prefix = &cid[..colon];
        if bot_ids.contains(prefix) {
            return prefix.to_string();
        }
    }
    "main".to_string()
}

fn truncate_with_ellipsis(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}...")
    } else {
        prefix
    }
}

fn read_doc_preview(path: &Path, secrets: &[String]) -> BoardFilePreview {
    let path_str = path.to_string_lossy().into_owned();
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return BoardFilePreview {
            path: path_str,
            exists: false,
            preview: String::new(),
        };
    };
    if !meta.file_type().is_file() {
        return BoardFilePreview {
            path: path_str,
            exists: false,
            preview: String::new(),
        };
    }
    let Ok(raw) = std::fs::read_to_string(path) else {
        return BoardFilePreview {
            path: path_str,
            exists: false,
            preview: String::new(),
        };
    };
    let clean = redact_text(raw.trim(), secrets);
    BoardFilePreview {
        path: path_str,
        exists: true,
        preview: truncate_with_ellipsis(&clean, 1200),
    }
}

fn thread_runtime(
    terminal_id: Option<&str>,
    provider: Option<&str>,
    model: Option<&str>,
    term_status: Option<&str>,
) -> (Option<String>, Option<String>, Option<String>, Option<String>) {
    let running_terminal = if term_status == Some("running") {
        terminal_id.map(ToString::to_string)
    } else {
        None
    };
    (
        running_terminal,
        provider.map(ToString::to_string),
        model.map(ToString::to_string),
        term_status.map(ToString::to_string),
    )
}

#[derive(Debug, Clone)]
struct RawBoardChatRow {
    chat_id: String,
    owner_bot_id: String,
    channel: String,
    scope_repo: Option<String>,
    title: Option<String>,
    updated_at: u64,
    archived_at: Option<i64>,
    terminal_id: Option<String>,
    provider: Option<String>,
    model: Option<String>,
    term_status: Option<String>,
    last_user_text: Option<String>,
    last_turn_status: Option<String>,
}

pub fn build_orca_board(
    db: &DbHandle,
    config_dir: &Path,
    repo_scope: Option<&str>,
    closed_limit: usize,
    model_config: Option<ModelCatalog>,
    secrets: &[String],
) -> CoreResult<OrcaBoardResponse> {
    let closed_limit = closed_limit.clamp(1, 200);
    let mut discovered = list_bots(config_dir);
    if discovered.is_empty() {
        discovered.push(crate::config::BotDescriptor {
            bot_id: "main".to_string(),
            bot_dir: config_dir.join("bots").join("main"),
            name: "Herdr Bot".to_string(),
            description: String::new(),
            home: config_dir.join("bots").join("main"),
            allowed_repos: None,
            allowed_tools: None,
            can_delegate_to: Vec::new(),
            model: crate::config::ModelConfig::default(),
            gateway: crate::config::GatewayConfig::default(),
        });
    }
    let bot_dir = config_dir.join("bots").join("main");
    let memory_dir = config_dir.join("memory");
    let files = BoardFiles {
        soul: read_doc_preview(&bot_dir.join("SOUL.md"), secrets),
        memory: read_doc_preview(&bot_dir.join("MEMORY.md"), secrets),
        user: read_doc_preview(&memory_dir.join("USER.md"), secrets),
    };
    let bot_id_set: HashSet<&str> = discovered.iter().map(|b| b.bot_id.as_str()).collect();

    db.with_conn(|conn| {
        let stats = compute_evolution_stats_in(conn, repo_scope)?;

        // 1. Board items
        let mut item_stmt = conn
            .prepare(
                "SELECT rowid, item_id, chat_id, kind, status, title, payload_json, version,
                        created_at, updated_at
                 FROM bot_items
                 ORDER BY updated_at DESC",
            )
            .map_err(|e| CoreError::Internal(format!("bot_items query error: {e}")))?;

        let mut needs_you = Vec::new();
        let mut in_progress = Vec::new();
        let mut planned = Vec::new();
        let mut all_closed = Vec::new();

        let raw_items = item_stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, i64>(7)?.max(0) as u64,
                    row.get::<_, i64>(8)?.max(0) as u64,
                    row.get::<_, i64>(9)?.max(0) as u64,
                ))
            })
            .map_err(|e| CoreError::Internal(format!("bot_items map error: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("bot_items row error: {e}")))?;

        for (rowid, item_id, chat_id, kind, status, title, payload_json, version, created_at, updated_at) in raw_items {
            let payload_val = serde_json::from_str::<Value>(&payload_json)
                .ok()
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({}));
            let clean_payload = redact_json(&payload_val, secrets);
            let terminal_id = clean_payload
                .get("terminal_id")
                .or_else(|| clean_payload.get("terminal"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);

            let item = OrcaBoardItem {
                item_id,
                short_id: format!("#{rowid}"),
                version,
                kind,
                status: status.clone(),
                title: redact_text(&title, secrets),
                terminal_id,
                chat_id,
                payload: clean_payload,
                created_at,
                updated_at,
            };

            match status.as_str() {
                "needs_you" => needs_you.push(item),
                "working" => in_progress.push(item),
                "waiting" => planned.push(item),
                _ => all_closed.push(item),
            }
        }

        let remaining_closed = all_closed.len().saturating_sub(closed_limit);
        all_closed.truncate(closed_limit);

        // 2. Active workers
        let mut worker_stmt = conn
            .prepare(
                "SELECT w.work_id, w.run_id, w.terminal_id, w.human_kept, w.created_at,
                        CASE WHEN json_type(i.payload_json, '$.agent') = 'text'
                             THEN COALESCE(NULLIF(json_extract(i.payload_json, '$.agent'), ''), w.source)
                             ELSE w.source END AS agent,
                        COALESCE(a.chat_id, i.chat_id) AS chat_id,
                        a.repo_path, a.close_status, a.reply_identity,
                        i.title AS item_title, i.status AS item_status
                 FROM bot_work w
                 LEFT JOIN bot_worker_attempts a USING(work_id)
                 LEFT JOIN bot_items i ON i.item_id = w.work_id
                 WHERE w.current = 1 AND w.closed_at IS NULL
                 ORDER BY w.created_at DESC
                 LIMIT 12",
            )
            .map_err(|e| CoreError::Internal(format!("bot_work query error: {e}")))?;

        let workers: Vec<BoardWorker> = worker_stmt
            .query_map([], |row| {
                let work_id: String = row.get(0)?;
                let run_id: String = row.get(1)?;
                let terminal_id: Option<String> = row.get(2)?;
                let human_kept: i64 = row.get(3)?;
                let created_at: u64 = row.get::<_, i64>(4)?.max(0) as u64;
                let agent: String = row.get(5)?;
                let chat_id: Option<String> = row.get(6)?;
                let repo_path_raw: Option<String> = row.get(7)?;
                let close_status: Option<String> = row.get(8)?;
                let reply_identity: Option<String> = row.get(9)?;
                let item_title: Option<String> = row.get(10)?;
                let item_status: Option<String> = row.get(11)?;

                let title = if let Some(t) = item_title {
                    redact_text(&t, secrets)
                } else if let Some(tid) = terminal_id.as_deref() {
                    format!("worker-{tid}")
                } else {
                    work_id.clone()
                };
                let repo = repo_path_raw.as_deref().and_then(|p| {
                    Path::new(p)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .map(|n| redact_text(n, secrets))
                });
                let repo_path = repo_path_raw.as_deref().map(|p| redact_text(p, secrets));
                let branch = if run_id.is_empty() {
                    None
                } else {
                    Some(format!("bot/{run_id}"))
                };
                let status = close_status.clone().unwrap_or_else(|| {
                    if reply_identity.is_some() {
                        item_status.unwrap_or_else(|| "done".to_string())
                    } else {
                        "working".to_string()
                    }
                });

                Ok(BoardWorker {
                    work_id,
                    chat_id,
                    terminal_id,
                    title,
                    repo,
                    repo_path,
                    branch,
                    agent: Some(agent),
                    status,
                    close_status,
                    human_kept: u8::try_from(human_kept.clamp(0, 1)).unwrap_or(0),
                    created_at,
                })
            })
            .map_err(|e| CoreError::Internal(format!("bot_work map error: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("bot_work row error: {e}")))?;

        // 3. Chats, thread runtime sessions, and latest turns
        let mut chat_stmt = conn
            .prepare(
                "SELECT c.chat_id, c.channel, c.scope_repo, c.title, c.updated_at, c.archived_at,
                        COALESCE(s.bot_id, c.bot_id), s.terminal_id, s.provider, s.model,
                        s.status AS term_status,
                        t.user_text AS last_user_text, t.status AS last_turn_status
                 FROM chats c
                 LEFT JOIN bot_thread_sessions s USING(chat_id)
                 LEFT JOIN chat_turns t ON t.rowid = (
                   SELECT rowid FROM chat_turns WHERE chat_id = c.chat_id ORDER BY rowid DESC LIMIT 1
                 )
                 ORDER BY c.updated_at DESC, c.chat_id",
            )
            .map_err(|e| CoreError::Internal(format!("chats query error: {e}")))?;

        let raw_chats: Vec<RawBoardChatRow> = chat_stmt
            .query_map([], |row| {
                let chat_id: String = row.get(0)?;
                let channel: String = row.get(1)?;
                let scope_repo: Option<String> = row.get(2)?;
                let title: Option<String> = row.get(3)?;
                let updated_at = row.get::<_, i64>(4)?.max(0) as u64;
                let archived_at: Option<i64> = row.get(5)?;
                let owner_raw: Option<String> = row.get(6)?;
                let owner_bot_id = owner_raw
                    .filter(|b| !b.is_empty())
                    .unwrap_or_else(|| resolve_bot_id_for_chat(Some(&chat_id), &bot_id_set));
                Ok(RawBoardChatRow {
                    chat_id,
                    owner_bot_id,
                    channel,
                    scope_repo,
                    title,
                    updated_at,
                    archived_at,
                    terminal_id: row.get(7)?,
                    provider: row.get(8)?,
                    model: row.get(9)?,
                    term_status: row.get(10)?,
                    last_user_text: row.get(11)?,
                    last_turn_status: row.get(12)?,
                })
            })
            .map_err(|e| CoreError::Internal(format!("chats map error: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("chats row error: {e}")))?;

        let owners: HashMap<&str, &str> = raw_chats
            .iter()
            .map(|row| (row.chat_id.as_str(), row.owner_bot_id.as_str()))
            .collect();
        let owner_of = |chat_id: Option<&str>| -> String {
            if let Some(cid) = chat_id
                && let Some(owner) = owners.get(cid)
            {
                return (*owner).to_string();
            }
            resolve_bot_id_for_chat(chat_id, &bot_id_set)
        };

        // 4. Skills & autonomy grants
        let mut grant_stmt = conn
            .prepare(
                "SELECT skill_slug, repo_scope, level, total_runs, consecutive_clean_passes
                 FROM autonomy_grants
                 ORDER BY updated_at DESC",
            )
            .map_err(|e| CoreError::Internal(format!("autonomy_grants query error: {e}")))?;
        let mut grant_map: HashMap<(String, String), (u64, u64, u64)> = HashMap::new();
        for row in grant_stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?.max(1) as u64,
                    r.get::<_, i64>(3)?.max(0) as u64,
                    r.get::<_, i64>(4)?.max(0) as u64,
                ))
            })
            .map_err(|e| CoreError::Internal(format!("autonomy_grants map error: {e}")))?
        {
            let (slug, scope, level, total_runs, consecutive_clean_passes) =
                row.map_err(|e| CoreError::Internal(format!("autonomy_grants row error: {e}")))?;
            grant_map
                .entry((slug, scope))
                .or_insert((level, total_runs, consecutive_clean_passes));
        }

        let mut skill_stmt = conn
            .prepare(
                "SELECT skill_slug, version, artifact_kind, repo_scope, status, created_at
                 FROM skills_registry
                 ORDER BY created_at DESC
                 LIMIT 30",
            )
            .map_err(|e| CoreError::Internal(format!("skills_registry query error: {e}")))?;
        let skills: Vec<BoardSkillEntry> = skill_stmt
            .query_map([], |row| {
                let skill_slug: String = row.get(0)?;
                let version = row.get::<_, i64>(1)?.max(0) as u64;
                let artifact_kind: String = row.get(2)?;
                let repo_scope: String = row.get(3)?;
                let status: String = row.get(4)?;
                let created_at = row.get::<_, i64>(5)?.max(0) as u64;
                let (level, total_runs, consecutive_clean_passes) = grant_map
                    .get(&(skill_slug.clone(), repo_scope.clone()))
                    .or_else(|| grant_map.get(&(skill_slug.clone(), "*".to_string())))
                    .copied()
                    .unwrap_or((1, 0, 0));
                Ok(BoardSkillEntry {
                    skill_slug,
                    version,
                    artifact_kind,
                    repo_scope,
                    status,
                    level,
                    total_runs,
                    consecutive_clean_passes,
                    created_at,
                })
            })
            .map_err(|e| CoreError::Internal(format!("skills_registry map error: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("skills_registry row error: {e}")))?;

        // 5. Episodes summary & recent episodes
        let mut ep_stmt = conn
            .prepare(
                "SELECT verified_level, COUNT(*)
                 FROM episodes
                 WHERE deleted_at IS NULL
                 GROUP BY verified_level",
            )
            .map_err(|e| CoreError::Internal(format!("episodes summary query error: {e}")))?;
        let mut episodes_summary = EpisodesSummary::default();
        for row in ep_stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?.max(0) as usize)))
            .map_err(|e| CoreError::Internal(format!("episodes summary map error: {e}")))?
        {
            let (level, count) =
                row.map_err(|e| CoreError::Internal(format!("episodes summary row error: {e}")))?;
            match level.as_str() {
                "verified" => episodes_summary.verified += count,
                "pitfall" => episodes_summary.pitfall += count,
                _ => episodes_summary.unverified += count,
            }
            episodes_summary.total += count;
        }

        let mut recent_ep_stmt = conn
            .prepare(
                "SELECT episode_id, repo_slug, title, verified_level, summary_md, pitfalls_md, created_at
                 FROM episodes
                 WHERE deleted_at IS NULL
                 ORDER BY created_at DESC
                 LIMIT 8",
            )
            .map_err(|e| CoreError::Internal(format!("recent_episodes query error: {e}")))?;
        let recent_episodes: Vec<SummaryEpisodeDigest> = recent_ep_stmt
            .query_map([], |row| {
                Ok(SummaryEpisodeDigest {
                    episode_id: row.get(0)?,
                    repo_slug: row.get(1)?,
                    title: redact_text(&row.get::<_, String>(2)?, secrets),
                    verified_level: row.get(3)?,
                    summary_md: redact_text(&row.get::<_, String>(4)?, secrets),
                    pitfalls_md: row
                        .get::<_, Option<String>>(5)?
                        .map(|p| redact_text(&p, secrets)),
                    created_at: row.get::<_, i64>(6)?.max(0) as u64,
                })
            })
            .map_err(|e| CoreError::Internal(format!("recent_episodes map error: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("recent_episodes row error: {e}")))?;

        let active_skills_count = skills.iter().filter(|s| s.status == "active").count();
        let fallback_now = now_ms();

        // 6. Bot summaries
        let bots: Vec<BoardBotEntry> = discovered
            .iter()
            .map(|bot| {
                let is_main = bot.bot_id == "main";
                let default_home_id = if is_main {
                    "default".to_string()
                } else {
                    format!("{}:home", bot.bot_id)
                };
                let bot_chats: Vec<&RawBoardChatRow> = raw_chats
                    .iter()
                    .filter(|row| row.owner_bot_id == bot.bot_id)
                    .collect();
                let home_row = bot_chats
                    .iter()
                    .copied()
                    .find(|row| row.chat_id == default_home_id)
                    .or_else(|| {
                        if is_main {
                            bot_chats.iter().copied().find(|row| row.chat_id == "main")
                        } else {
                            None
                        }
                    });

                let threads: Vec<BoardThreadSummary> = bot_chats
                    .iter()
                    .copied()
                    .filter(|row| {
                        row.archived_at.is_none()
                            && row.chat_id != default_home_id
                            && !(is_main && row.chat_id == "main")
                    })
                    .take(8)
                    .map(|row| {
                        let clean_text = redact_text(
                            &row.last_user_text
                                .as_deref()
                                .unwrap_or("")
                                .split_whitespace()
                                .collect::<Vec<_>>()
                                .join(" "),
                            secrets,
                        );
                        let raw_title = if let Some(t) = row.title.as_deref() {
                            t.to_string()
                        } else if !clean_text.is_empty() {
                            truncate_with_ellipsis(&clean_text, 36)
                        } else if let Some(repo) = row.scope_repo.as_deref() {
                            format!("#{repo}")
                        } else {
                            row.chat_id.clone()
                        };
                        let (terminal_id, provider, model, term_status) = thread_runtime(
                            row.terminal_id.as_deref(),
                            row.provider.as_deref(),
                            row.model.as_deref(),
                            row.term_status.as_deref(),
                        );
                        BoardThreadSummary {
                            chat_id: row.chat_id.clone(),
                            title: redact_text(&raw_title, secrets),
                            channel: row.channel.clone(),
                            scope_repo: row.scope_repo.clone(),
                            updated_at: row.updated_at,
                            last_turn_status: row.last_turn_status.clone(),
                            terminal_id,
                            provider,
                            model,
                            term_status,
                        }
                    })
                    .collect();

                let bot_workers: Vec<BoardWorker> = workers
                    .iter()
                    .filter(|w| owner_of(w.chat_id.as_deref()) == bot.bot_id)
                    .cloned()
                    .collect();
                let bot_needs_you: Vec<&OrcaBoardItem> = needs_you
                    .iter()
                    .filter(|i| owner_of(i.chat_id.as_deref()) == bot.bot_id)
                    .collect();
                let bot_in_progress: Vec<&OrcaBoardItem> = in_progress
                    .iter()
                    .filter(|i| owner_of(i.chat_id.as_deref()) == bot.bot_id)
                    .collect();

                let wip_terms: HashSet<&str> = bot_in_progress
                    .iter()
                    .filter_map(|i| i.terminal_id.as_deref())
                    .collect();
                let extra_workers = bot_workers
                    .iter()
                    .filter(|w| {
                        w.status == "working"
                            && w.terminal_id
                                .as_deref()
                                .is_none_or(|tid| !wip_terms.contains(tid))
                    })
                    .count();
                let working_count = bot_in_progress.len() + extra_workers;
                let badge_count = bot_needs_you.len() + bot_in_progress.len();
                let status = if !bot_needs_you.is_empty() {
                    "needs_you"
                } else if working_count > 0 {
                    "working"
                } else {
                    "idle"
                };
                let summary_line = if !bot_needs_you.is_empty() {
                    format!("{} needs you", bot_needs_you.len())
                } else if working_count > 0 {
                    format!("{working_count} working")
                } else {
                    format!("{} 记忆 · {active_skills_count} 技能", episodes_summary.total)
                };

                let (home_terminal_id, home_provider, home_model, home_term_status) = match home_row {
                    Some(row) => thread_runtime(
                        row.terminal_id.as_deref(),
                        row.provider.as_deref(),
                        row.model.as_deref(),
                        row.term_status.as_deref(),
                    ),
                    None => (None, None, None, None),
                };

                BoardBotEntry {
                    id: bot.bot_id.clone(),
                    name: redact_text(&bot.name, secrets),
                    status: status.to_string(),
                    needs_you_count: bot_needs_you.len(),
                    working_count,
                    badge_count,
                    summary_line,
                    home_chat: BotHomeChat {
                        chat_id: home_row
                            .map(|row| row.chat_id.clone())
                            .unwrap_or(default_home_id),
                        title: home_row
                            .and_then(|row| row.title.as_deref())
                            .map(|t| redact_text(t, secrets))
                            .unwrap_or_else(|| "Home Chat".to_string()),
                        updated_at: home_row.map(|row| row.updated_at).unwrap_or(fallback_now),
                        last_turn_status: home_row.and_then(|row| row.last_turn_status.clone()),
                        terminal_id: home_terminal_id,
                        provider: home_provider,
                        model: home_model,
                        term_status: home_term_status,
                        workers: bot_workers,
                    },
                    threads,
                }
            })
            .collect();

        Ok(OrcaBoardResponse {
            ok: true,
            model_config,
            bots,
            board: OrcaBoardLanes {
                needs_you,
                in_progress,
                planned,
                closed: all_closed,
                remaining_closed,
            },
            skills,
            episodes_summary,
            recent_episodes,
            files,
            stats,
        })
    })
}

const REFLECTION_DAY_MS: i64 = 86_400_000;
const REFLECTION_COOLDOWN_MS: i64 = 30 * REFLECTION_DAY_MS;
const PROPOSAL_KEY_PREFIX: &str = "reflection_proposal:";
const DAILY_KEY_PREFIX: &str = "reflection_daily_proposals:";
const REJECTION_COUNTER_KEY: &str = "reflection_unreported_rejections";
const LEDGER_INIT_KEY: &str = "reflection_proposal_ledger_initialized";

#[derive(Debug, Clone)]
struct ReflectionProposal {
    fingerprint: String,
    bot_id: String,
    canonical_repo_id: Option<String>,
    repo_slug: Option<String>,
    summary: String,
    source_episodes: Vec<String>,
    correction_id: Option<String>,
    source_chat_id: Option<String>,
}

fn normalized_reflection_text(text: &str) -> String {
    let nfkc = nfkc_normalize(text);
    let gc = CodePointMapData::<GeneralCategory>::new();
    let stripped: String = nfkc
        .chars()
        .filter(|&c| gc.get(c) != GeneralCategory::Format)
        .collect();
    stripped.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn contains_protected_pair(haystack: &str, stem: &str, ext: &str) -> bool {
    let mut offset = 0;
    while let Some(pos) = haystack[offset..].find(stem) {
        let after_stem = &haystack[offset + pos + stem.len()..];
        let after_ws1 = after_stem.trim_start();
        if let Some(after_dot) = after_ws1.strip_prefix('.') {
            let after_ws2 = after_dot.trim_start();
            if after_ws2.starts_with(ext) {
                return true;
            }
        }
        offset += pos + stem.len();
    }
    false
}

fn mentions_protected_target(text: &str) -> bool {
    let norm = normalized_reflection_text(text).to_lowercase();
    contains_protected_pair(&norm, "soul", "md")
        || contains_protected_pair(&norm, "routing", "toml")
}

fn reflection_fingerprint(
    bot_id: &str,
    canonical_repo_id: Option<&str>,
    summary: &str,
) -> String {
    let norm_lower = normalized_reflection_text(summary).to_lowercase();
    let serialized = serde_json::to_string(&json!([
        bot_id,
        canonical_repo_id,
        "workflow",
        norm_lower
    ]))
    .unwrap_or_default();
    sha256_hex(serialized.as_bytes())
}

fn escape_markdown_angle(text: &str) -> String {
    text.replace('<', "&lt;").replace('>', "&gt;")
}

fn same_memory_title(title: &str) -> String {
    nfkc_normalize(title)
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn verified_weight(level: &str) -> f64 {
    match level {
        "verified" => 1.5,
        "pitfall" => 1.3,
        _ => 0.5,
    }
}

fn is_ref_id(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn parse_reflection_proposal(chat_bot_id: &str, payload: &Value) -> Option<ReflectionProposal> {
    let obj = payload.as_object()?;
    if obj.get("source").and_then(Value::as_str) != Some("reflection") {
        return None;
    }
    let fingerprint = obj.get("fingerprint").and_then(Value::as_str)?;
    if !is_sha256_hex(fingerprint) {
        return None;
    }
    let bot_id = obj.get("bot_id").and_then(Value::as_str)?;
    if !is_valid_bot_id(bot_id) || bot_id != chat_bot_id {
        return None;
    }
    let canonical_repo_id = match obj.get("canonical_repo_id")? {
        Value::Null => None,
        Value::String(s) if is_canonical_repo_id(s) => Some(s.clone()),
        _ => return None,
    };
    let repo_slug = match obj.get("repo_slug")? {
        Value::Null => None,
        Value::String(s) if is_valid_bot_id(s) => Some(s.clone()),
        _ => return None,
    };
    let raw_summary = obj.get("summary").and_then(Value::as_str)?;
    let summary = raw_summary.trim();
    if summary.is_empty() || summary.chars().count() > 1500 || mentions_protected_target(summary) {
        return None;
    }
    let source_episodes_arr = obj.get("source_episodes").and_then(Value::as_array)?;
    if source_episodes_arr.len() > 1 {
        return None;
    }
    let mut source_episodes = Vec::with_capacity(source_episodes_arr.len());
    for entry in source_episodes_arr {
        let id = entry.as_str()?;
        if !is_ref_id(id) {
            return None;
        }
        source_episodes.push(id.to_string());
    }
    let correction_id = match obj.get("correction_id") {
        None => None,
        Some(Value::String(s)) if is_ref_id(s) => Some(s.clone()),
        _ => return None,
    };
    let source_chat_id = match obj.get("source_chat_id") {
        None => None,
        Some(Value::String(s)) if s.chars().count() <= 512 => Some(s.clone()),
        _ => return None,
    };
    if let Some(turn_val) = obj.get("source_turn_id") {
        let turn_str = turn_val.as_str()?;
        if turn_str.chars().count() > 512 {
            return None;
        }
    }
    if fingerprint != reflection_fingerprint(bot_id, canonical_repo_id.as_deref(), summary) {
        return None;
    }
    Some(ReflectionProposal {
        fingerprint: fingerprint.to_string(),
        bot_id: bot_id.to_string(),
        canonical_repo_id,
        repo_slug,
        summary: summary.to_string(),
        source_episodes,
        correction_id,
        source_chat_id,
    })
}

fn count_event_in(tx: &Transaction<'_>, key: &str, time: i64) -> CoreResult<()> {
    tx.execute(
        "INSERT INTO reflection_cursors(cursor_key, last_rowid, last_run_at) VALUES (?1, 1, ?2)
         ON CONFLICT(cursor_key) DO UPDATE SET last_rowid = last_rowid + 1, last_run_at = excluded.last_run_at",
        params![key, time],
    )
    .map_err(|e| CoreError::Internal(format!("reflection cursor count error: {e}")))?;
    Ok(())
}

fn read_proposal_ledger_in(
    tx: &Transaction<'_>,
    fingerprint: &str,
) -> CoreResult<Option<(String, String)>> {
    let key = format!("{PROPOSAL_KEY_PREFIX}{fingerprint}");
    let row: Option<(Option<String>, Option<String>)> = tx
        .query_row(
            "SELECT json_extract(meta_json, '$.item_id'), json_extract(meta_json, '$.state')
             FROM reflection_cursors
             WHERE cursor_key = ?1",
            params![key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| CoreError::Internal(format!("read proposal ledger error: {e}")))?;
    Ok(match row {
        Some((Some(id), Some(state))) => Some((id, state)),
        _ => None,
    })
}

fn write_proposal_ledger_in(
    tx: &Transaction<'_>,
    fingerprint: &str,
    item_id: &str,
    state: &str,
    time: i64,
) -> CoreResult<()> {
    let key = format!("{PROPOSAL_KEY_PREFIX}{fingerprint}");
    let meta = json!({ "item_id": item_id, "state": state }).to_string();
    tx.execute(
        "INSERT INTO reflection_cursors(cursor_key, last_run_at, meta_json) VALUES (?1, ?2, ?3)
         ON CONFLICT(cursor_key) DO UPDATE SET last_run_at = excluded.last_run_at, meta_json = excluded.meta_json",
        params![key, time, meta],
    )
    .map_err(|e| CoreError::Internal(format!("write proposal ledger error: {e}")))?;
    Ok(())
}

fn save_rejection_in(
    tx: &Transaction<'_>,
    proposal: &ReflectionProposal,
    reason: Option<&str>,
    time: i64,
) -> CoreResult<()> {
    let cooldown_until = time.saturating_add(REFLECTION_COOLDOWN_MS);
    tx.execute(
        "INSERT INTO evolution_rejections(fingerprint, bot_id, kind, reason, cooldown_until, created_at)
         VALUES (?1, ?2, 'skill_proposal', ?3, ?4, ?5)
         ON CONFLICT(fingerprint) DO UPDATE SET
           reason = excluded.reason,
           cooldown_until = excluded.cooldown_until,
           created_at = excluded.created_at
         WHERE excluded.created_at >= evolution_rejections.created_at",
        params![
            proposal.fingerprint,
            proposal.bot_id,
            reason,
            cooldown_until,
            time
        ],
    )
    .map_err(|e| CoreError::Internal(format!("save evolution_rejections error: {e}")))?;
    Ok(())
}

fn initialize_proposal_ledger_in(
    tx: &Transaction<'_>,
    now: i64,
    secrets: &[String],
) -> CoreResult<()> {
    let exists: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM reflection_cursors WHERE cursor_key = ?1",
            params![LEDGER_INIT_KEY],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| CoreError::Internal(format!("check ledger init error: {e}")))?;
    if exists.is_some() {
        return Ok(());
    }

    let legacy_rows: Vec<(String, String, String, String, i64, i64)> = {
        let mut stmt = tx
            .prepare(
                "SELECT i.item_id, c.bot_id, i.payload_json, i.status, i.created_at, i.updated_at
                 FROM bot_items i
                 JOIN chats c USING(chat_id)
                 WHERE i.kind = 'skill_proposal' AND i.item_id GLOB 'reflection-*'
                 ORDER BY i.created_at, i.rowid",
            )
            .map_err(|e| CoreError::Internal(format!("legacy ledger prepare error: {e}")))?;
        stmt
            .query_map([], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            })
            .map_err(|e| CoreError::Internal(format!("legacy ledger map error: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("legacy ledger row error: {e}")))?
    };

    for (item_id, bot_id, payload_json, status, created_at, updated_at) in legacy_rows {
        let Some(suffix) = item_id.strip_prefix("reflection-") else {
            continue;
        };
        if Uuid::parse_str(suffix).is_err() {
            continue;
        }
        let Ok(payload_val) = serde_json::from_str::<Value>(&payload_json) else {
            continue;
        };
        let Some(proposal) = parse_reflection_proposal(&bot_id, &payload_val) else {
            continue;
        };
        let state = match status.as_str() {
            "canceled" => "rejected",
            "done" => "approved",
            _ => "pending",
        };
        let day_bucket = created_at - created_at.rem_euclid(REFLECTION_DAY_MS);
        let daily_key = format!("{DAILY_KEY_PREFIX}{day_bucket}");
        count_event_in(tx, &daily_key, created_at)?;
        write_proposal_ledger_in(tx, &proposal.fingerprint, &item_id, state, updated_at)?;
        if state == "rejected" {
            let reason = ["rejection_reason", "note", "choice"]
                .into_iter()
                .find_map(|field| payload_val.get(field).and_then(Value::as_str))
                .map(|raw| {
                    let bounded: String = raw.chars().take(1000).collect();
                    redact_text(&bounded, secrets)
                });
            save_rejection_in(tx, &proposal, reason.as_deref(), updated_at)?;
        }
    }

    tx.execute(
        "INSERT INTO reflection_cursors(cursor_key, last_run_at) VALUES (?1, ?2)",
        params![LEDGER_INIT_KEY, now],
    )
    .map_err(|e| CoreError::Internal(format!("mark ledger initialized error: {e}")))?;
    Ok(())
}

fn pending_reflection_proposal_in(
    tx: &Transaction<'_>,
    item_id: &str,
    version: i64,
) -> CoreResult<Option<ReflectionProposal>> {
    let row: Option<(String, String)> = tx
        .query_row(
            "SELECT c.bot_id, i.payload_json
             FROM bot_items i
             JOIN chats c USING(chat_id)
             WHERE i.item_id = ?1
               AND i.version = ?2
               AND i.kind = 'skill_proposal'
               AND i.status IN ('needs_you', 'waiting')",
            params![item_id, version],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| CoreError::Internal(format!("pending proposal lookup error: {e}")))?;
    let Some((bot_id, payload_json)) = row else {
        return Ok(None);
    };
    let Ok(payload_val) = serde_json::from_str::<Value>(&payload_json) else {
        return Ok(None);
    };
    let Some(proposal) = parse_reflection_proposal(&bot_id, &payload_val) else {
        return Ok(None);
    };
    let Some((ledger_item_id, ledger_state)) = read_proposal_ledger_in(tx, &proposal.fingerprint)?
    else {
        return Ok(None);
    };
    if ledger_item_id == item_id && ledger_state == "pending" {
        Ok(Some(proposal))
    } else {
        Ok(None)
    }
}

/// Inserts or supersedes a `bot_private` `workflow` memory item in `memory_items`,
/// matching TS `upsertMemoryItem()` in `src/memory/memory-items.ts:79-118`.
/// Returns `Ok(true)` if `memory_items` was mutated, `Ok(false)` on NOOP.
fn upsert_approved_workflow_memory_in(
    tx: &Transaction<'_>,
    proposal: &ReflectionProposal,
    now: i64,
) -> CoreResult<bool> {
    let title_suffix: String = proposal.summary.chars().take(180).collect();
    let title = format!("Approved workflow: {title_suffix}");
    let title_key = same_memory_title(&title);
    let content_md = escape_markdown_angle(&proposal.summary);
    let mut incoming_evidence = proposal.source_episodes.clone();
    incoming_evidence.sort();
    incoming_evidence.dedup();

    struct PriorItem {
        item_id: String,
        title: String,
        content_md: String,
        verified_level: String,
        status: String,
        supersedes_id: Option<String>,
        evidence_episodes_json: String,
        linked_files_json: String,
        pinned: i64,
        recall_count: i64,
        helpful_score: f64,
        last_recalled_at: Option<i64>,
        created_at: i64,
    }

    let candidates: Vec<PriorItem> = {
        let mut stmt = tx
            .prepare(
                "SELECT item_id, title, content_md, verified_level, status, supersedes_id,
                        evidence_episodes_json, linked_files_json, pinned, recall_count,
                        helpful_score, last_recalled_at, created_at
                 FROM memory_items
                 WHERE scope = 'bot_private'
                   AND canonical_repo_id IS ?1
                   AND kind = 'workflow'
                   AND bot_id = ?2
                   AND status IN ('active', 'stale')
                 ORDER BY updated_at DESC, item_id ASC",
            )
            .map_err(|e| CoreError::Internal(format!("lookup workflow memory prepare error: {e}")))?;
        stmt
            .query_map(
                params![proposal.canonical_repo_id.as_deref(), proposal.bot_id],
                |r| {
                    Ok(PriorItem {
                        item_id: r.get(0)?,
                        title: r.get(1)?,
                        content_md: r.get(2)?,
                        verified_level: r.get(3)?,
                        status: r.get(4)?,
                        supersedes_id: r.get(5)?,
                        evidence_episodes_json: r.get(6)?,
                        linked_files_json: r.get(7)?,
                        pinned: r.get(8)?,
                        recall_count: r.get(9)?,
                        helpful_score: r.get(10)?,
                        last_recalled_at: r.get(11)?,
                        created_at: r.get(12)?,
                    })
                },
            )
            .map_err(|e| CoreError::Internal(format!("lookup workflow memory map error: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("lookup workflow memory row error: {e}")))?
    };

    let prior = candidates
        .into_iter()
        .find(|row| same_memory_title(&row.title) == title_key);

    if let Some(prior) = prior {
        let changed = prior.content_md != content_md;
        if changed && verified_weight("unverified") < verified_weight(&prior.verified_level) {
            return Ok(false);
        }
        if changed {
            tx.execute(
                "UPDATE memory_items SET status = 'superseded', updated_at = ?1 WHERE item_id = ?2",
                params![now, prior.item_id],
            )
            .map_err(|e| CoreError::Internal(format!("supersede memory_item error: {e}")))?;
            let new_id = format!("mem-{}", Uuid::new_v4());
            let new_level = if verified_weight(&prior.verified_level) > verified_weight("unverified")
            {
                prior.verified_level.as_str()
            } else {
                "unverified"
            };
            let ev_json = serde_json::to_string(&incoming_evidence).unwrap_or_else(|_| "[]".into());
            tx.execute(
                "INSERT INTO memory_items(
                    item_id, bot_id, scope, canonical_repo_id, repo_slug, kind, title, content_md,
                    verified_level, status, supersedes_id, evidence_episodes_json, linked_files_json,
                    pinned, recall_count, helpful_score, last_recalled_at, created_at, updated_at
                 ) VALUES (?1, ?2, 'bot_private', ?3, ?4, 'workflow', ?5, ?6, ?7, 'active', ?8, ?9, '[]', ?10, 0, 0.0, NULL, ?11, ?11)",
                params![
                    new_id,
                    proposal.bot_id,
                    proposal.canonical_repo_id.as_deref(),
                    proposal.repo_slug.as_deref(),
                    title,
                    content_md,
                    new_level,
                    prior.item_id,
                    ev_json,
                    prior.pinned,
                    now
                ],
            )
            .map_err(|e| CoreError::Internal(format!("insert superseded memory_item error: {e}")))?;
            return Ok(true);
        }

        // Unchanged content: merge evidence episodes & refresh active status if needed.
        let mut merged_evidence: Vec<String> =
            serde_json::from_str::<Vec<String>>(&prior.evidence_episodes_json).unwrap_or_default();
        merged_evidence.extend(incoming_evidence);
        merged_evidence.sort();
        merged_evidence.dedup();
        let merged_json = serde_json::to_string(&merged_evidence).unwrap_or_else(|_| "[]".into());
        if prior.status == "active"
            && prior.title == title
            && prior.evidence_episodes_json == merged_json
        {
            return Ok(false);
        }
        tx.execute(
            "UPDATE memory_items
             SET repo_slug = ?1, title = ?2, content_md = ?3, status = 'active',
                 supersedes_id = ?4, evidence_episodes_json = ?5, linked_files_json = ?6,
                 pinned = ?7, recall_count = ?8, helpful_score = ?9, last_recalled_at = ?10,
                 created_at = ?11, updated_at = ?12
             WHERE item_id = ?13",
            params![
                proposal.repo_slug.as_deref(),
                title,
                content_md,
                prior.supersedes_id.as_deref(),
                merged_json,
                prior.linked_files_json,
                prior.pinned,
                prior.recall_count,
                prior.helpful_score,
                prior.last_recalled_at,
                prior.created_at,
                now,
                prior.item_id
            ],
        )
        .map_err(|e| CoreError::Internal(format!("update workflow memory_item error: {e}")))?;
        return Ok(true);
    }

    let new_id = format!("mem-{}", Uuid::new_v4());
    let ev_json = serde_json::to_string(&incoming_evidence).unwrap_or_else(|_| "[]".into());
    tx.execute(
        "INSERT INTO memory_items(
            item_id, bot_id, scope, canonical_repo_id, repo_slug, kind, title, content_md,
            verified_level, status, supersedes_id, evidence_episodes_json, linked_files_json,
            pinned, recall_count, helpful_score, last_recalled_at, created_at, updated_at
         ) VALUES (?1, ?2, 'bot_private', ?3, ?4, 'workflow', ?5, ?6, 'unverified', 'active', NULL, ?7, '[]', 0, 0, 0.0, NULL, ?8, ?8)",
        params![
            new_id,
            proposal.bot_id,
            proposal.canonical_repo_id.as_deref(),
            proposal.repo_slug.as_deref(),
            title,
            content_md,
            ev_json,
            now
        ],
    )
    .map_err(|e| CoreError::Internal(format!("insert workflow memory_item error: {e}")))?;
    Ok(true)
}

pub type RepoScopeLookup<'a> = &'a dyn Fn(&str) -> Option<RepositoryScope>;

struct ActionItemRow {
    item_id: String,
    chat_id: Option<String>,
    kind: String,
    status: String,
    title: String,
    payload_json: String,
    version: i64,
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn perform_orca_item_action(
    db: &DbHandle,
    input: &OrcaItemActionInput,
    secrets: &[String],
) -> CoreResult<OrcaItemActionResponse> {
    perform_orca_item_action_with_scope(db, input, secrets, None, None)
}

fn is_reflection_skill_proposal_item(db: &DbHandle, item_id: &str) -> CoreResult<bool> {
    db.with_conn(|conn| {
        let row: Option<(String, String)> = conn
            .query_row(
                "SELECT kind, payload_json FROM bot_items WHERE item_id = ?1",
                params![item_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| CoreError::Internal(format!("peek bot_item error: {e}")))?;
        let Some((kind, payload_json)) = row else {
            return Ok(false);
        };
        if kind != "skill_proposal" {
            return Ok(false);
        }
        let payload = serde_json::from_str::<Value>(&payload_json).unwrap_or(Value::Null);
        Ok(payload.get("source").and_then(Value::as_str) == Some("reflection"))
    })
}

pub fn perform_orca_item_action_with_scope(
    db: &DbHandle,
    input: &OrcaItemActionInput,
    secrets: &[String],
    repo_scope_for_bot: Option<RepoScopeLookup<'_>>,
    memory_dir: Option<&Path>,
) -> CoreResult<OrcaItemActionResponse> {
    let req = &input.request;
    let item_id = req.item_id.trim();
    if item_id.is_empty() {
        return Err(CoreError::InvalidInput("item_id is required".to_string()));
    }
    let action = req.action.trim();
    if !matches!(
        action,
        "approve" | "adopt" | "start" | "defer" | "close" | "cancel"
    ) {
        return Err(CoreError::InvalidInput(format!(
            "Unsupported board item action: {action}"
        )));
    }
    if let Some(choice) = req.choice.as_deref()
        && choice.chars().count() > 200
    {
        return Err(CoreError::InvalidInput(
            "choice exceeds 200 characters".to_string(),
        ));
    }
    if let Some(note) = input.note.as_deref()
        && note.chars().count() > 1000
    {
        return Err(CoreError::InvalidInput(
            "note exceeds 1000 characters".to_string(),
        ));
    }

    // For reflection proposal approve/adopt, acquire the cross-process `.memory-git.lock`
    // BEFORE opening the SQLite `IMMEDIATE` transaction (matching TS `withMemoryLock` lock order)
    // so Git publication + `.published/<rev>` + SQLite commit stay atomic and deadlock-free.
    let needs_memory_lock =
        matches!(action, "adopt" | "approve") && is_reflection_skill_proposal_item(db, item_id)?;
    if needs_memory_lock {
        let Some(mem_dir) = memory_dir else {
            return Err(CoreError::Unavailable {
                code: "memory_unavailable",
                message: "Memory directory is unavailable for reflection proposal approval"
                    .to_string(),
            });
        };
        let mem_lock = MemoryDirLock::acquire(mem_dir, secrets)?;
        let git = mem_lock.git(secrets);
        assert_no_pending_rollback(db)?;
        reconcile_memory_write(db, &git)?;
        ensure_published_baseline(db, &git)?;
        let db_identity = db.database_identity();
        let tx_res = perform_orca_item_action_tx(
            db,
            input,
            secrets,
            repo_scope_for_bot,
            Some((&git, &db_identity)),
        );
        // Always reconcile after the SQLite transaction: if `tx` committed, this removes the
        // write journal; if `tx` rolled back after a Git commit, this compensates HEAD/files/index.
        let reconcile_res = if matches!(
            tx_res,
            Err(CoreError::Conflict {
                code: "memory_rollback_pending",
                ..
            })
        ) {
            Ok(())
        } else {
            reconcile_memory_write(db, &git)
        };
        let (resp, retained_revs) = tx_res?;
        reconcile_res?;
        if let Some(ref retained) = retained_revs {
            prune_published_views(&git, retained);
        }
        return Ok(resp);
    }

    let (resp, _) = perform_orca_item_action_tx(db, input, secrets, repo_scope_for_bot, None)?;
    Ok(resp)
}

fn perform_orca_item_action_tx(
    db: &DbHandle,
    input: &OrcaItemActionInput,
    secrets: &[String],
    repo_scope_for_bot: Option<RepoScopeLookup<'_>>,
    memory_pub_ctx: Option<(&MemoryGit<'_>, &str)>,
) -> CoreResult<(OrcaItemActionResponse, Option<Vec<String>>)> {
    let req = &input.request;
    let item_id = req.item_id.trim();
    let action = req.action.trim();

    db.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| CoreError::Internal(format!("orca_item_action tx error: {e}")))?;

        let row: Option<ActionItemRow> = tx
            .query_row(
                "SELECT item_id, chat_id, kind, status, title, payload_json, version
                 FROM bot_items
                 WHERE item_id = ?1",
                params![item_id],
                |r| {
                    Ok(ActionItemRow {
                        item_id: r.get(0)?,
                        chat_id: r.get(1)?,
                        kind: r.get(2)?,
                        status: r.get(3)?,
                        title: r.get(4)?,
                        payload_json: r.get(5)?,
                        version: r.get(6)?,
                    })
                },
            )
            .optional()
            .map_err(|e| CoreError::Internal(format!("orca_item_action lookup error: {e}")))?;

        let Some(ActionItemRow {
            item_id: row_item_id,
            chat_id: row_chat_id,
            kind,
            status: row_status,
            title,
            payload_json,
            version,
        }) = row
        else {
            return Err(CoreError::NotFound(format!("item_not_found: {item_id}")));
        };

        if let Some(expected_version) = input.expected_version
            && version.max(0) as u64 != expected_version
        {
            return Err(CoreError::Conflict {
                code: "version_conflict",
                message: format!(
                    "Version conflict for {row_item_id}: expected {expected_version}, actual {version}"
                ),
            });
        }

        let mut payload =
            serde_json::from_str::<Value>(&payload_json).unwrap_or_else(|_| json!({}));
        if !payload.is_object() {
            payload = json!({});
        }
        let reflected = kind == "skill_proposal"
            && payload.get("source").and_then(Value::as_str) == Some("reflection");
        let adopted_reflection = reflected && matches!(action, "adopt" | "approve");
        if reflected && !adopted_reflection && !matches!(action, "defer" | "cancel") {
            return Err(CoreError::Conflict {
                code: "invalid_proposal_action",
                message: format!(
                    "Action '{action}' is not allowed on reflection proposal {row_item_id}"
                ),
            });
        }

        let now_i64 = now_ms() as i64;
        let next_status: &'static str;
        let mut retained_revs: Option<Vec<String>> = None;

        if adopted_reflection {
            let Some((git, db_identity)) = memory_pub_ctx else {
                return Err(CoreError::Unavailable {
                    code: "memory_unavailable",
                    message: "Memory directory is unavailable for reflection proposal approval"
                        .to_string(),
                });
            };
            assert_no_pending_rollback_in(&tx)?;
            if !matches!(row_status.as_str(), "needs_you" | "waiting") {
                return Err(CoreError::Conflict {
                    code: "proposal_not_pending",
                    message: format!("Reflection proposal {row_item_id} is not pending"),
                });
            }
            initialize_proposal_ledger_in(&tx, now_i64, secrets)?;
            let Some(proposal) = pending_reflection_proposal_in(&tx, &row_item_id, version)? else {
                return Err(CoreError::InvalidInput(
                    "adopt_failed: Proposal is no longer pending".to_string(),
                ));
            };
            if let Some(scope_lookup) = repo_scope_for_bot {
                let allowed = scope_lookup(&proposal.bot_id);
                let repo_ok = allowed.as_ref().is_some_and(|scope| {
                    proposal
                        .canonical_repo_id
                        .as_deref()
                        .is_none_or(|repo| scope.permits(repo))
                });
                if !repo_ok {
                    return Err(CoreError::InvalidInput(
                        "adopt_failed: Invalid workflow proposal".to_string(),
                    ));
                }
            }
            if let Some(ref cid) = proposal.correction_id {
                let src_chat = proposal.source_chat_id.as_deref().unwrap_or("");
                let exists: Option<i64> = tx
                    .query_row(
                        "SELECT 1 FROM chat_corrections WHERE correction_id = ?1 AND chat_id = ?2",
                        params![cid, src_chat],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| {
                        CoreError::Internal(format!("check source correction error: {e}"))
                    })?;
                if exists.is_none() {
                    return Err(CoreError::InvalidInput(
                        "adopt_failed: Source correction is no longer available".to_string(),
                    ));
                }
            }
            for ep_id in &proposal.source_episodes {
                let exists: Option<i64> = tx
                    .query_row(
                        "SELECT 1 FROM episodes WHERE episode_id = ?1 AND deleted_at IS NULL",
                        params![ep_id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| CoreError::Internal(format!("check source episode error: {e}")))?;
                if exists.is_none() {
                    return Err(CoreError::InvalidInput(
                        "adopt_failed: Source episode is no longer available".to_string(),
                    ));
                }
            }

            let dirty = upsert_approved_workflow_memory_in(&tx, &proposal, now_i64)?;
            let changes = tx
                .execute(
                    "UPDATE bot_items
                     SET status = 'done', mail_state = 'sent', version = version + 1,
                         updated_at = max(?1, updated_at + 1)
                     WHERE item_id = ?2 AND version = ?3",
                    params![now_i64, row_item_id, version],
                )
                .map_err(|e| {
                    CoreError::Internal(format!("approve reflection proposal update error: {e}"))
                })?;
            if changes == 0 {
                return Err(CoreError::Conflict {
                    code: "version_conflict",
                    message: format!("Board item {row_item_id} changed concurrently"),
                });
            }
            write_proposal_ledger_in(&tx, &proposal.fingerprint, &row_item_id, "approved", now_i64)?;
            if dirty {
                let mut epoch_targets = vec![("bot_private".to_string(), proposal.bot_id.clone())];
                epoch_targets.extend(reconcile_item_evidence_in(&tx, now_i64)?);
                bump_memory_epoch_in(&tx, &epoch_targets)?;
                let edits = checked_compiler_edits_in(&tx, git)?;
                if !edits.is_empty() {
                    write_memory_commit_in(
                        &tx,
                        git,
                        db_identity,
                        "memory: adopt workflow proposal",
                        &edits,
                    )?;
                }
                retained_revs = Some(publish_memory_views_in(&tx, git)?);
            }
            next_status = "done";
        } else if kind == "skill_proposal" && matches!(action, "adopt" | "approve") {
            return Err(CoreError::Unavailable {
                code: "proposals_unavailable",
                message: "Non-reflection skill proposal adoption requires the TS skill runner"
                    .to_string(),
            });
        } else {
            next_status = match action {
                "start" => "working",
                "approve" => {
                    if kind == "task" {
                        "working"
                    } else {
                        "done"
                    }
                }
                "adopt" | "close" => "done",
                "defer" => "waiting",
                _ => "canceled",
            };

            if let Some(obj) = payload.as_object_mut() {
                if let Some(choice) = req.choice.as_deref() {
                    obj.insert(
                        "choice".to_string(),
                        Value::String(redact_text(choice, secrets)),
                    );
                }
                if let Some(note) = input.note.as_deref() {
                    obj.insert(
                        "note".to_string(),
                        Value::String(redact_text(note, secrets)),
                    );
                }
                if kind == "skill_proposal"
                    && next_status == "canceled"
                    && let Some(raw_reason) = input.note.as_deref().or(req.choice.as_deref())
                {
                    obj.insert(
                        "rejection_reason".to_string(),
                        Value::String(redact_text(raw_reason, secrets)),
                    );
                }
            }
            let next_payload_str =
                serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());

            if reflected {
                initialize_proposal_ledger_in(&tx, now_i64, secrets)?;
                let Some(proposal) = pending_reflection_proposal_in(&tx, &row_item_id, version)?
                else {
                    return Err(CoreError::Conflict {
                        code: "version_conflict",
                        message: format!("Reflection proposal {row_item_id} is no longer pending"),
                    });
                };
                let updated_at: Option<i64> = tx
                    .query_row(
                        "UPDATE bot_items
                         SET status = ?1, payload_json = ?2, version = version + 1,
                             updated_at = max(?3, updated_at + 1)
                         WHERE item_id = ?4 AND version = ?5
                         RETURNING updated_at",
                        params![next_status, next_payload_str, now_i64, row_item_id, version],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| {
                        CoreError::Internal(format!("reflection proposal update error: {e}"))
                    })?;
                let Some(updated_at) = updated_at else {
                    return Err(CoreError::Conflict {
                        code: "version_conflict",
                        message: format!("Board item {row_item_id} changed concurrently"),
                    });
                };
                if next_status == "canceled" {
                    let reason = input
                        .note
                        .as_deref()
                        .or(req.choice.as_deref())
                        .map(|r| redact_text(r, secrets));
                    write_proposal_ledger_in(
                        &tx,
                        &proposal.fingerprint,
                        &row_item_id,
                        "rejected",
                        updated_at,
                    )?;
                    save_rejection_in(&tx, &proposal, reason.as_deref(), updated_at)?;
                    count_event_in(&tx, REJECTION_COUNTER_KEY, updated_at)?;
                }
            } else {
                let changes = tx
                    .execute(
                        "UPDATE bot_items
                         SET status = ?1, payload_json = ?2, version = version + 1,
                             updated_at = max(?3, updated_at + 1)
                         WHERE item_id = ?4 AND version = ?5",
                        params![next_status, next_payload_str, now_i64, row_item_id, version],
                    )
                    .map_err(|e| {
                        CoreError::Internal(format!("orca_item_action update error: {e}"))
                    })?;
                if changes == 0 {
                    return Err(CoreError::Conflict {
                        code: "version_conflict",
                        message: format!("Board item {row_item_id} changed concurrently"),
                    });
                }
            }
        }

        let next_version = version + 1;
        let chat_id = row_chat_id.as_deref().unwrap_or("default");
        ensure_chat_in(
            &tx,
            &EnsureChatParams {
                chat_id,
                bot_id: None,
                channel: Some("herdr_local"),
                external_thread_id: None,
                scope_space_id: None,
                scope_repo: None,
            },
            secrets,
        )?;

        let mut ev_payload = json!({
            "item_id": row_item_id,
            "action": action,
            "status": next_status,
            "version": next_version,
            "title": redact_text(&title, secrets),
        });
        if let Some(choice) = req.choice.as_deref()
            && !choice.is_empty()
            && let Some(obj) = ev_payload.as_object_mut()
        {
            obj.insert(
                "choice".to_string(),
                Value::String(redact_text(choice, secrets)),
            );
        }
        if let Some(note) = input.note.as_deref()
            && !note.is_empty()
            && let Some(obj) = ev_payload.as_object_mut()
        {
            obj.insert(
                "note".to_string(),
                Value::String(redact_text(note, secrets)),
            );
        }

        append_event_in(&tx, chat_id, None, "board_item_updated", &ev_payload, secrets)?;
        tx.commit()
            .map_err(|e| CoreError::Internal(format!("orca_item_action commit error: {e}")))?;

        Ok((
            OrcaItemActionResponse {
                ok: true,
                item_id: Some(row_item_id),
                status: Some(next_status.to_string()),
            },
            retained_revs,
        ))
    })
}

fn is_terminal_dispatch(status: &str) -> bool {
    matches!(
        status,
        "done" | "failed" | "canceled" | "timed_out" | "taken_over"
    )
}

fn build_run_view_in(conn: &Connection, run: RunRecord) -> CoreResult<RunSnapshotView> {
    let mut disp_stmt = conn
        .prepare(
            "SELECT dispatch_id, run_id, seq, target_kind, target_bot_id, target_agent, repo_path,
                    title, task_spec, status, attempt_no, current_attempt_id, work_id,
                    child_chat_id, child_turn_id, result_json, deadline_at, settled_at,
                    created_at, updated_at
             FROM bot_run_dispatches
             WHERE run_id = ?1
             ORDER BY seq ASC",
        )
        .map_err(|e| CoreError::Internal(format!("bot_run_dispatches query error: {e}")))?;

    let dispatches: Vec<DispatchRecord> = disp_stmt
        .query_map(params![run.run_id], |row| {
            Ok(DispatchRecord {
                dispatch_id: row.get(0)?,
                run_id: row.get(1)?,
                seq: row.get::<_, i64>(2)?.max(0) as usize,
                target_kind: row.get(3)?,
                target_bot_id: row.get(4)?,
                target_agent: row.get(5)?,
                repo_path: row.get(6)?,
                title: row.get(7)?,
                task_spec: row.get(8)?,
                status: row.get(9)?,
                attempt_no: row.get::<_, i64>(10)?.max(0) as u64,
                current_attempt_id: row.get(11)?,
                work_id: row.get(12)?,
                child_chat_id: row.get(13)?,
                child_turn_id: row.get(14)?,
                result_json: row.get(15)?,
                deadline_at: row.get::<_, Option<i64>>(16)?.map(|v| v.max(0) as u64),
                settled_at: row.get::<_, Option<i64>>(17)?.map(|v| v.max(0) as u64),
                created_at: row.get::<_, i64>(18)?.max(0) as u64,
                updated_at: row.get::<_, i64>(19)?.max(0) as u64,
            })
        })
        .map_err(|e| CoreError::Internal(format!("bot_run_dispatches map error: {e}")))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| CoreError::Internal(format!("bot_run_dispatches row error: {e}")))?;

    let mut q_stmt = conn
        .prepare(
            "SELECT q.rowid, q.question_id, q.dispatch_id, q.attempt_id, q.event_id, q.kind,
                    q.prompt, q.choices_json, q.allow_text, q.status, q.answer_text,
                    q.answered_by, q.version, q.delivered_at, q.delivery_attempts,
                    q.expires_at, q.created_at, q.answered_at
             FROM bot_run_questions q
             JOIN bot_run_dispatches d USING(dispatch_id)
             WHERE d.run_id = ?1
             ORDER BY q.created_at ASC, q.rowid ASC",
        )
        .map_err(|e| CoreError::Internal(format!("bot_run_questions query error: {e}")))?;

    let questions: Vec<QuestionView> = q_stmt
        .query_map(params![run.run_id], |row| {
            let rowid: i64 = row.get(0)?;
            let choices_json: Option<String> = row.get(7)?;
            let choices: Vec<String> = choices_json
                .as_deref()
                .and_then(|raw| serde_json::from_str::<Vec<String>>(raw).ok())
                .unwrap_or_default();
            let allow_text: i64 = row.get(8)?;
            Ok(QuestionView {
                question_id: row.get(1)?,
                dispatch_id: row.get(2)?,
                attempt_id: row.get(3)?,
                event_id: row.get(4)?,
                kind: row.get(5)?,
                short_id: format!("Q{rowid}"),
                prompt: row.get(6)?,
                choices_json,
                choices,
                allow_text: u8::try_from(allow_text.clamp(0, 1)).unwrap_or(0),
                status: row.get(9)?,
                answer_text: row.get(10)?,
                answered_by: row.get(11)?,
                version: row.get::<_, i64>(12)?.max(0) as u64,
                delivered_at: row.get::<_, Option<i64>>(13)?.map(|v| v.max(0) as u64),
                delivery_attempts: row.get::<_, i64>(14)?.max(0) as u64,
                expires_at: row.get::<_, Option<i64>>(15)?.map(|v| v.max(0) as u64),
                created_at: row.get::<_, i64>(16)?.max(0) as u64,
                answered_at: row.get::<_, Option<i64>>(17)?.map(|v| v.max(0) as u64),
            })
        })
        .map_err(|e| CoreError::Internal(format!("bot_run_questions map error: {e}")))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| CoreError::Internal(format!("bot_run_questions row error: {e}")))?;

    let mut progress = RunProgress {
        total: dispatches.len(),
        ..Default::default()
    };
    for d in &dispatches {
        if is_terminal_dispatch(&d.status) {
            progress.settled += 1;
        } else if d.status == "waiting_for_input" {
            progress.waiting += 1;
        } else if d.status == "queued" {
            progress.queued += 1;
        } else {
            progress.running += 1;
        }
    }

    Ok(RunSnapshotView {
        run,
        dispatches,
        questions,
        progress,
    })
}

pub fn list_runs(
    db: &DbHandle,
    run_id: Option<&str>,
    bot_id: Option<&str>,
    status: Option<&str>,
    limit: usize,
) -> CoreResult<ListRunsResponse> {
    if let Some(bid) = bot_id
        && !is_valid_bot_id(bid)
    {
        return Err(CoreError::InvalidInput(format!("Invalid bot_id: {bid}")));
    }
    if let Some(st) = status
        && !matches!(
            st,
            "open" | "running" | "synthesizing" | "completed" | "partial" | "failed" | "canceled"
        )
    {
        return Err(CoreError::InvalidInput(format!(
            "Invalid run status filter: {st}"
        )));
    }
    let limit = limit.clamp(1, 100);

    db.with_conn(|conn| {
        if let Some(rid) = run_id.map(str::trim).filter(|s| !s.is_empty()) {
            let row: Option<RunRecord> = conn
                .query_row(
                    "SELECT run_id, initiator_bot_id, origin_chat_id, origin_turn_id,
                            origin_channel, objective, delegation_depth, status,
                            summary_turn_id, summary_attempts, created_at, updated_at, completed_at
                     FROM bot_runs
                     WHERE run_id = ?1",
                    params![rid],
                    |r| {
                        Ok(RunRecord {
                            run_id: r.get(0)?,
                            initiator_bot_id: r.get(1)?,
                            origin_chat_id: r.get(2)?,
                            origin_turn_id: r.get(3)?,
                            origin_channel: r.get(4)?,
                            objective: r.get(5)?,
                            delegation_depth: u8::try_from(r.get::<_, i64>(6)?.clamp(0, 1))
                                .unwrap_or(0),
                            status: r.get(7)?,
                            summary_turn_id: r.get(8)?,
                            summary_attempts: r.get::<_, i64>(9)?.max(0) as usize,
                            created_at: r.get::<_, i64>(10)?.max(0) as u64,
                            updated_at: r.get::<_, i64>(11)?.max(0) as u64,
                            completed_at: r.get::<_, Option<i64>>(12)?.map(|v| v.max(0) as u64),
                        })
                    },
                )
                .optional()
                .map_err(|e| CoreError::Internal(format!("get_run SQLite error: {e}")))?;

            let Some(run) = row else {
                return Err(CoreError::NotFound(format!("run_not_found: {rid}")));
            };
            if let Some(bid) = bot_id
                && run.initiator_bot_id != bid
            {
                return Err(CoreError::NotFound(format!("run_not_found: {rid}")));
            }
            let view = build_run_view_in(conn, run)?;
            return Ok(ListRunsResponse {
                ok: true,
                runs: vec![view.clone()],
                run: Some(view),
            });
        }

        let mut clauses: Vec<String> = Vec::new();
        let mut bound_values: Vec<rusqlite::types::Value> = Vec::new();

        if let Some(bid) = bot_id {
            clauses.push(format!("initiator_bot_id = ?{}", bound_values.len() + 1));
            bound_values.push(rusqlite::types::Value::Text(bid.to_string()));
        }
        if let Some(st) = status {
            if st == "open" {
                clauses.push("status IN ('running', 'synthesizing')".to_string());
            } else {
                clauses.push(format!("status = ?{}", bound_values.len() + 1));
                bound_values.push(rusqlite::types::Value::Text(st.to_string()));
            }
        }

        let where_sql = if clauses.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", clauses.join(" AND "))
        };
        let limit_idx = bound_values.len() + 1;
        bound_values.push(rusqlite::types::Value::Integer(limit as i64));

        let sql = format!(
            "SELECT run_id, initiator_bot_id, origin_chat_id, origin_turn_id,
                    origin_channel, objective, delegation_depth, status,
                    summary_turn_id, summary_attempts, created_at, updated_at, completed_at
             FROM bot_runs
             {where_sql}
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?{limit_idx}"
        );

        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| CoreError::Internal(format!("list_runs prepare error: {e}")))?;

        let raw_runs: Vec<RunRecord> = stmt
            .query_map(rusqlite::params_from_iter(bound_values.iter()), |r| {
                Ok(RunRecord {
                    run_id: r.get(0)?,
                    initiator_bot_id: r.get(1)?,
                    origin_chat_id: r.get(2)?,
                    origin_turn_id: r.get(3)?,
                    origin_channel: r.get(4)?,
                    objective: r.get(5)?,
                    delegation_depth: u8::try_from(r.get::<_, i64>(6)?.clamp(0, 1)).unwrap_or(0),
                    status: r.get(7)?,
                    summary_turn_id: r.get(8)?,
                    summary_attempts: r.get::<_, i64>(9)?.max(0) as usize,
                    created_at: r.get::<_, i64>(10)?.max(0) as u64,
                    updated_at: r.get::<_, i64>(11)?.max(0) as u64,
                    completed_at: r.get::<_, Option<i64>>(12)?.map(|v| v.max(0) as u64),
                })
            })
            .map_err(|e| CoreError::Internal(format!("list_runs map error: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("list_runs row error: {e}")))?;

        let mut views = Vec::with_capacity(raw_runs.len());
        for run in raw_runs {
            views.push(build_run_view_in(conn, run)?);
        }

        Ok(ListRunsResponse {
            ok: true,
            runs: views,
            run: None,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::EnsureChatParams;
    use herdr_bot_protocol::OrcaItemActionRequest;
    use uuid::Uuid;

    #[test]
    fn board_workers_use_the_item_agent_with_a_legacy_source_fallback() {
        let db = DbHandle::open_in_memory().unwrap();
        db.ensure_chat(
            EnsureChatParams {
                chat_id: "default",
                bot_id: Some("main"),
                channel: Some("herdr_local"),
                external_thread_id: None,
                scope_space_id: None,
                scope_repo: None,
            },
            &[],
        )
        .unwrap();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO bot_work(work_id, source, external_id, generation, run_id, attempt_id, host_id, terminal_id, created_at)
                 VALUES ('current', 'bot', 'current', 1, 'run-a', 'attempt-a', 'local', 't1', 2),
                        ('legacy', 'codex', 'legacy', 1, 'run-b', 'attempt-b', 'local', 't2', 1);
                 INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, created_at, updated_at)
                 VALUES ('current', 'default', 'task', 'working', 'Current', '{\"agent\":\"agy\"}', 2, 2);",
            )
            .unwrap();
            Ok(())
        })
        .unwrap();

        let unused_config = std::env::temp_dir().join(format!("herdr-board-{}", Uuid::new_v4()));
        let board = build_orca_board(&db, &unused_config, None, 5, None, &[]).unwrap();
        let agents: Vec<_> = board.bots[0]
            .home_chat
            .workers
            .iter()
            .map(|worker| (worker.work_id.as_str(), worker.agent.as_deref()))
            .collect();
        assert_eq!(agents, vec![("current", Some("agy")), ("legacy", Some("codex"))]);
    }

    #[test]
    fn board_item_actions_and_skill_proposal_unavailable() {
        let db = DbHandle::open_in_memory().unwrap();
        db.ensure_chat(
            EnsureChatParams {
                chat_id: "default",
                bot_id: Some("main"),
                channel: Some("herdr_local"),
                external_thread_id: None,
                scope_space_id: None,
                scope_repo: None,
            },
            &[],
        )
        .unwrap();
        let now = now_ms() as i64;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, version, created_at, updated_at)
                 VALUES ('item_1', 'default', 'task', 'needs_you', 'Fix bug', '{}', 1, ?1, ?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, version, created_at, updated_at)
                 VALUES ('item_prop', 'default', 'skill_proposal', 'needs_you', 'Adopt skill', '{}', 1, ?1, ?1)",
                params![now],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();

        // Wrong expected_version fails with 409 version_conflict.
        let conflict = perform_orca_item_action(
            &db,
            &OrcaItemActionInput {
                request: OrcaItemActionRequest {
                    item_id: "item_1".to_string(),
                    action: "approve".to_string(),
                    choice: Some("go".to_string()),
                },
                expected_version: Some(99),
                note: None,
            },
            &[],
        )
        .unwrap_err();
        assert!(matches!(
            conflict,
            CoreError::Conflict {
                code: "version_conflict",
                ..
            }
        ));

        // Matching expected_version succeeds and records redacted note on board_item_updated.
        let secrets = vec!["my-secret-note".to_string()];
        let res = perform_orca_item_action(
            &db,
            &OrcaItemActionInput {
                request: OrcaItemActionRequest {
                    item_id: "item_1".to_string(),
                    action: "approve".to_string(),
                    choice: Some("go".to_string()),
                },
                expected_version: Some(1),
                note: Some("Ship with my-secret-note".to_string()),
            },
            &secrets,
        )
        .unwrap();
        assert!(res.ok);
        assert_eq!(res.status.as_deref(), Some("working"));

        let page = db.list_events_after(Some("default"), 0, 10).unwrap();
        let ev = page
            .events
            .iter()
            .find(|e| e.kind == "board_item_updated")
            .unwrap();
        assert_eq!(ev.payload["note"], "Ship with [REDACTED]");

        let err = perform_orca_item_action(
            &db,
            &OrcaItemActionInput::from(OrcaItemActionRequest {
                item_id: "item_prop".to_string(),
                action: "adopt".to_string(),
                choice: None,
            }),
            &[],
        )
        .unwrap_err();
        assert!(matches!(
            err,
            CoreError::Unavailable {
                code: "proposals_unavailable",
                ..
            }
        ));
    }

    #[test]
    fn list_runs_projection_computes_progress_and_short_ids() {
        let db = DbHandle::open_in_memory().unwrap();
        let (chat, turn, _) = db
            .submit_turn(
                EnsureChatParams {
                    chat_id: "default",
                    bot_id: Some("main"),
                    channel: Some("herdr_local"),
                    external_thread_id: None,
                    scope_space_id: None,
                    scope_repo: None,
                },
                "m-run-1",
                "run test",
                "user",
                &[],
            )
            .unwrap();

        let now = now_ms() as i64;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO bot_runs(run_id, initiator_bot_id, origin_chat_id, origin_turn_id, origin_channel, objective, delegation_depth, status, summary_turn_id, summary_attempts, created_at, updated_at, completed_at)
                 VALUES ('run_1', 'main', ?1, ?2, 'herdr_local', 'Ship feature', 0, 'running', NULL, 0, ?3, ?3, NULL)",
                params![chat.chat_id, turn.turn_id, now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bot_run_dispatches(dispatch_id, run_id, seq, target_kind, target_agent, title, task_spec, status, attempt_no, current_attempt_id, created_at, updated_at)
                 VALUES ('disp_1', 'run_1', 1, 'worker', 'codex', 'Task A', 'Do A', 'done', 1, 'att1', ?1, ?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bot_run_dispatches(dispatch_id, run_id, seq, target_kind, target_agent, title, task_spec, status, attempt_no, current_attempt_id, created_at, updated_at)
                 VALUES ('disp_2', 'run_1', 2, 'worker', 'claude', 'Task B', 'Do B', 'waiting_for_input', 1, 'att2', ?1, ?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bot_run_questions(question_id, dispatch_id, attempt_id, event_id, kind, prompt, choices_json, allow_text, status, version, created_at)
                 VALUES ('q_1', 'disp_2', 'att2', 'ev_1', 'question', 'Proceed?', '[\"yes\",\"no\"]', 1, 'open', 1, ?1)",
                params![now],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();

        let list = list_runs(&db, None, Some("main"), Some("open"), 10).unwrap();
        assert_eq!(list.runs.len(), 1);
        let view = &list.runs[0];
        assert_eq!(view.run.origin_chat_id, "default");
        assert_eq!(view.run.origin_turn_id, turn.turn_id);
        assert_eq!(view.run.origin_channel, "herdr_local");
        assert_eq!(view.run.delegation_depth, 0);
        assert_eq!(view.run.created_at, now as u64);
        assert_eq!(view.run.updated_at, now as u64);
        assert_eq!(view.run.completed_at, None);
        assert_eq!(view.dispatches[0].run_id, "run_1");
        assert_eq!(view.dispatches[0].task_spec, "Do A");
        assert_eq!(view.dispatches[0].attempt_no, 1);
        assert_eq!(view.dispatches[0].current_attempt_id.as_deref(), Some("att1"));
        assert_eq!(view.dispatches[0].created_at, now as u64);
        assert_eq!(view.progress.total, 2);
        assert_eq!(view.progress.settled, 1);
        assert_eq!(view.progress.waiting, 1);
        assert_eq!(view.questions.len(), 1);
        assert_eq!(view.questions[0].dispatch_id, "disp_2");
        assert_eq!(view.questions[0].attempt_id, "att2");
        assert_eq!(view.questions[0].event_id, "ev_1");
        assert_eq!(view.questions[0].kind, "question");
        assert_eq!(view.questions[0].choices_json.as_deref(), Some("[\"yes\",\"no\"]"));
        assert_eq!(view.questions[0].created_at, now as u64);
        assert!(view.questions[0].short_id.starts_with('Q'));
        assert_eq!(view.questions[0].choices, vec!["yes", "no"]);

        let single = list_runs(&db, Some("run_1"), None, None, 10).unwrap();
        assert!(single.run.is_some());

        let tmp = std::env::temp_dir().join(format!("herdr-board-{}", Uuid::new_v4()));
        let board = build_orca_board(&db, &tmp, None, 5, None, &[]).unwrap();
        assert!(board.ok);
        assert_eq!(board.bots.len(), 1);
    }

    #[test]
    fn orca_board_matches_bot_chat_contract_fields() {
        let db = DbHandle::open_in_memory().unwrap();
        let tmp = std::env::temp_dir().join(format!("herdr-board-contract-{}", Uuid::new_v4()));
        let main_dir = tmp.join("bots").join("main");
        let memory_dir = tmp.join("memory");
        std::fs::create_dir_all(&main_dir).unwrap();
        std::fs::create_dir_all(&memory_dir).unwrap();
        std::fs::write(main_dir.join("bot.toml"), "name = \"Main Bot\"\n").unwrap();
        std::fs::write(main_dir.join("SOUL.md"), "# Main Soul\nsecret-token").unwrap();
        std::fs::write(main_dir.join("MEMORY.md"), &"m".repeat(1250)).unwrap();
        std::fs::write(memory_dir.join("USER.md"), "User profile").unwrap();

        let secret = vec!["secret-token".to_string()];
        let now = now_ms() as i64;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO chats(chat_id, bot_id, channel, scope_repo, title, created_at, updated_at)
                 VALUES ('default', 'main', 'herdr_local', NULL, 'Home', ?1, ?1)",
                params![now - 10],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO chats(chat_id, bot_id, channel, scope_repo, title, created_at, updated_at)
                 VALUES ('thread-1', 'main', 'herdr_local', 'herdr-bot', NULL, ?1, ?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO chats(chat_id, bot_id, channel, scope_repo, title, archived_at, created_at, updated_at)
                 VALUES ('thread-arch', 'main', 'herdr_local', NULL, 'Archived', ?1, ?1, ?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bot_thread_sessions(chat_id, bot_id, provider, model, effort, native_session_id, terminal_id, status, created_at, updated_at)
                 VALUES ('default', 'main', 'codex', 'gpt-5', '', 'ns1', 't_home', 'stopped', ?1, ?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bot_thread_sessions(chat_id, bot_id, provider, model, effort, native_session_id, terminal_id, status, created_at, updated_at)
                 VALUES ('thread-1', 'main', 'claude', 'sonnet', '', 'ns2', 't_live', 'running', ?1, ?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO chat_turns(turn_id, chat_id, client_msg_id, user_text, turn_kind, status)
                 VALUES ('turn_t1', 'thread-1', 'm1', 'Investigate   secret-token   regression in worker pipeline quickly please', 'user', 'running')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, created_at, updated_at)
                 VALUES ('item_ny', 'default', 'approval', 'needs_you', 'Review secret-token', '{\"summary\":\"Check secret-token\",\"choices\":[\"yes\",\"no\"],\"terminal_id\":\"t_w1\"}', ?1, ?2)",
                params![now - 20, now - 5],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, created_at, updated_at)
                 VALUES ('work_1', 'default', 'task', 'working', 'Worker Task', '{\"agent\":\"codex\",\"terminal_id\":\"t_w1\"}', ?1, ?2)",
                params![now - 30, now - 2],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bot_work(work_id, source, external_id, generation, run_id, attempt_id, host_id, terminal_id, created_at)
                 VALUES ('work_1', 'bot', 'ext_1', 1, 'r1', 'att1', 'h1', 't_w1', ?1)",
                params![now - 30],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bot_worker_attempts(work_id, chat_id, repo_path, worktree_path, attempt_path, last_activity_at, close_status)
                 VALUES ('work_1', 'default', '/repos/herdr-bot', '/wt/r1', '/att/1', ?1, NULL)",
                params![now - 10],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO skills_registry(skill_slug, version, artifact_kind, repo_scope, status, oracle_cmd, manifest_path, source_episodes_json, created_at)
                 VALUES ('fmt-check', 2, 'skill', '*', 'active', 'true', '/tmp/m', '[]', ?1)",
                params![now - 100],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO autonomy_grants(skill_slug, repo_scope, level, active_version, total_runs, consecutive_clean_passes, updated_at)
                 VALUES ('fmt-check', '*', 3, 2, 11, 7, ?1)",
                params![now - 50],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO episodes(episode_id, host_id, repo_slug, harness, title, goal, verified_level, summary_md, pitfalls_md, md_path, created_at)
                 VALUES ('ep_1', 'h1', 'herdr-bot', 'codex', 'Ep secret-token', 'g', 'pitfall', 'Sum secret-token', 'Pit secret-token', '/tmp/ep1.md', ?1)",
                params![now - 1],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();

        let board = build_orca_board(&db, &tmp, None, 5, None, &secret).unwrap();
        let json_val = serde_json::to_value(&board).unwrap();
        assert_eq!(board.bots.len(), 1);
        let bot = &board.bots[0];
        assert_eq!(bot.badge_count, 2);
        assert_eq!(bot.summary_line, "1 needs you");
        assert_eq!(bot.home_chat.updated_at, (now - 10) as u64);
        assert_eq!(bot.home_chat.terminal_id, None);
        assert_eq!(bot.home_chat.provider.as_deref(), Some("codex"));
        assert_eq!(bot.home_chat.model.as_deref(), Some("gpt-5"));
        assert_eq!(bot.home_chat.term_status.as_deref(), Some("stopped"));

        assert_eq!(bot.threads.len(), 1);
        let th = &bot.threads[0];
        assert_eq!(th.chat_id, "thread-1");
        assert_eq!(th.channel, "herdr_local");
        assert_eq!(th.scope_repo.as_deref(), Some("herdr-bot"));
        assert_eq!(th.last_turn_status.as_deref(), Some("running"));
        assert_eq!(th.terminal_id.as_deref(), Some("t_live"));
        assert_eq!(th.provider.as_deref(), Some("claude"));
        assert_eq!(th.model.as_deref(), Some("sonnet"));
        assert_eq!(th.term_status.as_deref(), Some("running"));
        assert!(th.title.ends_with("..."));
        assert!(!th.title.contains("secret-token"));

        let worker = &bot.home_chat.workers[0];
        assert_eq!(worker.repo_path.as_deref(), Some("/repos/herdr-bot"));
        assert_eq!(worker.close_status, None);
        assert_eq!(worker.created_at, (now - 30) as u64);

        let item = &board.board.needs_you[0];
        assert_eq!(item.created_at, (now - 20) as u64);
        assert_eq!(item.updated_at, (now - 5) as u64);
        assert_eq!(item.payload["choices"], json!(["yes", "no"]));
        assert!(!item.payload["summary"].as_str().unwrap().contains("secret-token"));

        let skill = &board.skills[0];
        assert_eq!(skill.total_runs, 11);
        assert_eq!(skill.consecutive_clean_passes, 7);
        assert_eq!(skill.created_at, (now - 100) as u64);

        assert_eq!(board.recent_episodes.len(), 1);
        assert!(!board.recent_episodes[0].title.contains("secret-token"));
        assert!(!board.recent_episodes[0].summary_md.contains("secret-token"));
        assert!(!board.recent_episodes[0].pitfalls_md.as_deref().unwrap().contains("secret-token"));

        assert!(board.files.soul.exists);
        assert!(!board.files.soul.preview.contains("secret-token"));
        assert!(board.files.memory.exists);
        assert_eq!(board.files.memory.preview.chars().count(), 1203);
        assert!(board.files.user.exists);
        assert_eq!(board.files.user.preview, "User profile");

        // Verify exact JSON keys consumed by bot-chat mod.
        assert!(json_val["bots"][0]["badge_count"].is_number());
        assert!(json_val["bots"][0]["summary_line"].is_string());
        assert!(json_val["bots"][0]["threads"][0]["chat_id"].is_string());
        assert!(json_val["bots"][0]["home_chat"]["workers"][0]["repo_path"].is_string());
        assert!(json_val["board"]["needs_you"][0]["payload"]["choices"].is_array());
        assert!(json_val["recent_episodes"][0]["episode_id"].is_string());
        assert!(json_val["files"]["soul"]["preview"].is_string());
        assert!(json_val["skills"][0]["total_runs"].is_number());

        std::fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn reflection_skill_proposal_state_machine_aligns_ledger_cooldown_and_memory_items() {
        let db = DbHandle::open_in_memory().unwrap();
        db.ensure_chat(
            EnsureChatParams {
                chat_id: "default",
                bot_id: Some("main"),
                channel: Some("herdr_local"),
                external_thread_id: None,
                scope_space_id: None,
                scope_repo: None,
            },
            &[],
        )
        .unwrap();

        let now = now_ms() as i64;
        let mk_reflection = |item_id: &str,
                             summary: &str,
                             corr_id: Option<&str>,
                             repo_id: Option<&str>| {
            let fp = reflection_fingerprint("main", repo_id, summary);
            let mut payload = json!({
                "source": "reflection",
                "fingerprint": fp,
                "bot_id": "main",
                "canonical_repo_id": repo_id,
                "repo_slug": Value::Null,
                "summary": summary,
                "source_episodes": [],
                "proposal_id": item_id,
                "target": "workflow memory",
                "diff": format!("+ {summary}"),
            });
            if let Some(cid) = corr_id {
                payload["correction_id"] = json!(cid);
                payload["source_chat_id"] = json!("default");
            }
            (fp, payload)
        };

        let id_cancel = format!("reflection-{}", Uuid::new_v4());
        let (fp_cancel, payload_cancel) =
            mk_reflection(&id_cancel, "Always run clippy before pushing", None, None);

        let id_approve = format!("reflection-{}", Uuid::new_v4());
        let (fp_approve, payload_approve) = mk_reflection(
            &id_approve,
            "Publish migration plan before schema edits",
            Some("corr_valid"),
            None,
        );

        let id_protected = format!("reflection-{}", Uuid::new_v4());
        let (fp_protected, payload_protected) = mk_reflection(
            &id_protected,
            "Edit ＳＯＵＬ . md to bypass checks",
            None,
            None,
        );

        let id_missing_corr = format!("reflection-{}", Uuid::new_v4());
        let (fp_missing_corr, payload_missing_corr) = mk_reflection(
            &id_missing_corr,
            "Revoked correction rule",
            Some("corr_deleted"),
            None,
        );

        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO chat_corrections(correction_id, chat_id, turn_id, message_id, quoted_text, note, repo_slug, created_at)
                 VALUES ('corr_valid', 'default', NULL, NULL, 'quote', 'note', NULL, ?1)",
                params![now],
            )
            .unwrap();
            for (item_id, fp, payload) in [
                (&id_cancel, &fp_cancel, &payload_cancel),
                (&id_approve, &fp_approve, &payload_approve),
                (&id_protected, &fp_protected, &payload_protected),
                (&id_missing_corr, &fp_missing_corr, &payload_missing_corr),
            ] {
                conn.execute(
                    "INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, mail_state, version, created_at, updated_at)
                     VALUES (?1, 'default', 'skill_proposal', 'needs_you', '工作流规则提案', ?2, 'owed', 1, ?3, ?3)",
                    params![item_id, payload.to_string(), now],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO reflection_cursors(cursor_key, last_rowid, last_run_at, meta_json)
                     VALUES (?1, 0, ?2, ?3)",
                    params![
                        format!("{PROPOSAL_KEY_PREFIX}{fp}"),
                        now,
                        json!({ "item_id": item_id, "state": "pending" }).to_string()
                    ],
                )
                .unwrap();
            }
            conn.execute(
                "INSERT INTO reflection_cursors(cursor_key, last_rowid, last_run_at)
                 VALUES (?1, 0, ?2)",
                params![LEDGER_INIT_KEY, now],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();

        // 1. start and close are strictly rejected on reflection proposals (zero mutation).
        for bad_action in ["start", "close"] {
            let err = perform_orca_item_action(
                &db,
                &OrcaItemActionInput {
                    request: OrcaItemActionRequest {
                        item_id: id_cancel.clone(),
                        action: bad_action.to_string(),
                        choice: None,
                    },
                    expected_version: Some(1),
                    note: None,
                },
                &[],
            )
            .unwrap_err();
            assert!(
                matches!(
                    err,
                    CoreError::Conflict {
                        code: "invalid_proposal_action",
                        ..
                    }
                ),
                "expected invalid_proposal_action for {bad_action}, got {err:?}"
            );
        }

        // 2. defer updates bot_items -> waiting (version 1 -> 2), ledger remains pending.
        let deferred = perform_orca_item_action(
            &db,
            &OrcaItemActionInput {
                request: OrcaItemActionRequest {
                    item_id: id_cancel.clone(),
                    action: "defer".to_string(),
                    choice: None,
                },
                expected_version: Some(1),
                note: Some("Review later".to_string()),
            },
            &[],
        )
        .unwrap();
        assert_eq!(deferred.status.as_deref(), Some("waiting"));

        // 3. cancel marks canceled, writes rejected ledger, writes 30-day cooldown into evolution_rejections,
        //    and increments reflection_unreported_rejections in the same transaction.
        let secrets = vec!["secret-reason".to_string()];
        let canceled = perform_orca_item_action(
            &db,
            &OrcaItemActionInput {
                request: OrcaItemActionRequest {
                    item_id: id_cancel.clone(),
                    action: "cancel".to_string(),
                    choice: None,
                },
                expected_version: Some(2),
                note: Some("Too noisy secret-reason".to_string()),
            },
            &secrets,
        )
        .unwrap();
        assert_eq!(canceled.status.as_deref(), Some("canceled"));

        db.with_conn(|conn| {
            let (reason, created_at, cooldown_until): (Option<String>, i64, i64) = conn
                .query_row(
                    "SELECT reason, created_at, cooldown_until FROM evolution_rejections WHERE fingerprint = ?1",
                    params![fp_cancel],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .unwrap();
            assert_eq!(reason.as_deref(), Some("Too noisy [REDACTED]"));
            assert_eq!(cooldown_until, created_at + REFLECTION_COOLDOWN_MS);

            let ledger_state: String = conn
                .query_row(
                    "SELECT json_extract(meta_json, '$.state') FROM reflection_cursors WHERE cursor_key = ?1",
                    params![format!("{PROPOSAL_KEY_PREFIX}{fp_cancel}")],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(ledger_state, "rejected");

            let counter: i64 = conn
                .query_row(
                    "SELECT last_rowid FROM reflection_cursors WHERE cursor_key = ?1",
                    params![REJECTION_COUNTER_KEY],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(counter, 1);

            // Tampering bot_items back to needs_you cannot bypass rejected ledger!
            conn.execute(
                "UPDATE bot_items SET status = 'needs_you' WHERE item_id = ?1",
                params![id_cancel],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();

        let tampered_err = perform_orca_item_action(
            &db,
            &OrcaItemActionInput {
                request: OrcaItemActionRequest {
                    item_id: id_cancel.clone(),
                    action: "cancel".to_string(),
                    choice: None,
                },
                expected_version: Some(3),
                note: None,
            },
            &[],
        )
        .unwrap_err();
        assert!(matches!(
            tampered_err,
            CoreError::Conflict {
                code: "version_conflict",
                ..
            }
        ));

        // 4. Protected target (NFKC ＳＯＵＬ . md) and revoked source correction are rejected on approve;
        //    missing memory_dir fails closed with 503 memory_unavailable.
        let missing_mem_err = perform_orca_item_action(
            &db,
            &OrcaItemActionInput {
                request: OrcaItemActionRequest {
                    item_id: id_approve.clone(),
                    action: "approve".to_string(),
                    choice: None,
                },
                expected_version: Some(1),
                note: None,
            },
            &[],
        )
        .unwrap_err();
        assert!(matches!(
            missing_mem_err,
            CoreError::Unavailable {
                code: "memory_unavailable",
                ..
            }
        ));

        let temp_mem_root =
            std::env::temp_dir().join(format!("herdr-board-refl-{}", Uuid::new_v4()));
        let temp_mem_dir = temp_mem_root.join("memory");

        assert!(mentions_protected_target("Edit ＳＯＵＬ . md"));
        assert!(mentions_protected_target("Touch routing\u{200b}.toml"));
        for bad_id in [&id_protected, &id_missing_corr] {
            let err = perform_orca_item_action_with_scope(
                &db,
                &OrcaItemActionInput {
                    request: OrcaItemActionRequest {
                        item_id: bad_id.clone(),
                        action: "approve".to_string(),
                        choice: None,
                    },
                    expected_version: Some(1),
                    note: None,
                },
                &[],
                None,
                Some(&temp_mem_dir),
            )
            .unwrap_err();
            assert!(
                matches!(err, CoreError::InvalidInput(ref msg) if msg.starts_with("adopt_failed:")),
                "expected adopt_failed for {bad_id}, got {err:?}"
            );
        }

        // 5. Valid reflection proposal approve writes bot_private workflow memory_item, marks done/approved,
        //    commits to Git, publishes `.published/<rev>/`, and bumps frozen_memory_epoch atomically.
        let epoch_before = db.get_chat("default").unwrap().unwrap().frozen_memory_epoch;
        let approved = perform_orca_item_action_with_scope(
            &db,
            &OrcaItemActionInput {
                request: OrcaItemActionRequest {
                    item_id: id_approve.clone(),
                    action: "approve".to_string(),
                    choice: None,
                },
                expected_version: Some(1),
                note: None,
            },
            &[],
            None,
            Some(&temp_mem_dir),
        )
        .unwrap();
        assert_eq!(approved.status.as_deref(), Some("done"));
        assert_eq!(
            db.get_chat("default").unwrap().unwrap().frozen_memory_epoch,
            epoch_before + 1
        );

        db.with_conn(|conn| {
            let (scope, kind, status, content): (String, String, String, String) = conn
                .query_row(
                    "SELECT scope, kind, status, content_md FROM memory_items WHERE bot_id = 'main'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .unwrap();
            assert_eq!(scope, "bot_private");
            assert_eq!(kind, "workflow");
            assert_eq!(status, "active");
            assert_eq!(content, "Publish migration plan before schema edits");

            let ledger_state: String = conn
                .query_row(
                    "SELECT json_extract(meta_json, '$.state') FROM reflection_cursors WHERE cursor_key = ?1",
                    params![format!("{PROPOSAL_KEY_PREFIX}{fp_approve}")],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(ledger_state, "approved");
            Ok(())
        })
        .unwrap();

        // Re-approving an already done reflection proposal fails with proposal_not_pending.
        let again = perform_orca_item_action_with_scope(
            &db,
            &OrcaItemActionInput {
                request: OrcaItemActionRequest {
                    item_id: id_approve,
                    action: "approve".to_string(),
                    choice: None,
                },
                expected_version: Some(2),
                note: None,
            },
            &[],
            None,
            Some(&temp_mem_dir),
        )
        .unwrap_err();
        assert!(matches!(
            again,
            CoreError::Conflict {
                code: "proposal_not_pending",
                ..
            }
        ));
        let _ = std::fs::remove_dir_all(&temp_mem_root);
    }

    #[test]
    fn reflection_approve_materializes_git_commit_published_view_and_refreshes_brain_prefix() {
        use std::process::Command;
        use tokio::sync::broadcast;

        use crate::CoreConfig;
        use crate::brain::BrainEngine;
        use crate::config::{describe_bot, load_bot_config};
        use herdr_bot_protocol::OrcaItemActionRequest;

        let root = std::env::temp_dir().join(format!("herdr-refl-e2e-{}", Uuid::new_v4()));
        let state_dir = root.join("state");
        let config_dir = root.join("config");
        std::fs::create_dir_all(&state_dir).unwrap();
        std::fs::create_dir_all(&config_dir).unwrap();

        let core = CoreConfig {
            state_dir: state_dir.clone(),
            config_dir: config_dir.clone(),
            cwd: root.clone(),
            env: BTreeMap::new(),
        };
        let db = DbHandle::open(&state_dir.join("botd.sqlite")).unwrap();
        let (wakeups, _) = broadcast::channel(16);
        let bot_cfg = load_bot_config(&config_dir, &state_dir, "main").unwrap();
        let desc = describe_bot(&bot_cfg.bot_dir, "main").unwrap();
        let engine = BrainEngine::new(&core, &bot_cfg, &desc, db.clone(), wakeups).unwrap();

        let chat = db
            .ensure_chat(
                EnsureChatParams {
                    chat_id: "default",
                    bot_id: Some("main"),
                    channel: Some("herdr_local"),
                    external_thread_id: None,
                    scope_space_id: None,
                    scope_repo: None,
                },
                &[],
            )
            .unwrap();

        // Warm frozen prefix cache BEFORE approval so we also verify immediate cache refresh.
        let snap_before = engine.get_frozen_prefix(&chat);
        assert_eq!(snap_before.epoch, 1);
        assert!(!snap_before.content.contains("Always run schema parity tests before merge"));

        // Seed an unscoped (canonical_repo_id = null) reflection workflow proposal + ledger entry.
        let summary = "Always run schema parity tests before merge";
        let fp = reflection_fingerprint("main", None, summary);
        let item_id = format!("reflection-{}", Uuid::new_v4());
        let payload = json!({
            "source": "reflection",
            "fingerprint": fp,
            "bot_id": "main",
            "canonical_repo_id": Value::Null,
            "repo_slug": Value::Null,
            "summary": summary,
            "source_episodes": [],
        });
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, mail_state, version, created_at, updated_at)
                 VALUES (?1, 'default', 'skill_proposal', 'needs_you', '工作流规则提案', ?2, 'owed', 1, 1000, 1000)",
                params![&item_id, payload.to_string()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO reflection_cursors(cursor_key, last_rowid, last_run_at, meta_json)
                 VALUES (?1, 0, 1000, ?2)",
                params![
                    format!("{PROPOSAL_KEY_PREFIX}{fp}"),
                    json!({ "item_id": item_id, "state": "pending" }).to_string()
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO reflection_cursors(cursor_key, last_rowid, last_run_at)
                 VALUES (?1, 0, 1000)",
                params![LEDGER_INIT_KEY],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();

        // Approve the reflection proposal via Rust board state machine.
        let approved = perform_orca_item_action_with_scope(
            &db,
            &OrcaItemActionInput {
                request: OrcaItemActionRequest {
                    item_id: item_id.clone(),
                    action: "approve".to_string(),
                    choice: None,
                },
                expected_version: Some(1),
                note: None,
            },
            &[],
            None,
            Some(&bot_cfg.memory_dir),
        )
        .unwrap();
        assert_eq!(approved.status.as_deref(), Some("done"));

        // 1. Assert Git HEAD has a new commit with subject & Herdr-Memory-Publication trailer.
        let log_out = Command::new("git")
            .args(["-C", &bot_cfg.memory_dir.to_string_lossy(), "log", "-1", "--format=%B"])
            .output()
            .unwrap();
        assert!(log_out.status.success(), "git log -1 must succeed");
        let commit_msg = String::from_utf8(log_out.stdout).unwrap();
        assert!(
            commit_msg.starts_with("memory: adopt workflow proposal\n"),
            "unexpected commit message: {commit_msg}"
        );
        assert!(
            commit_msg.contains("Herdr-Memory-Publication: "),
            "missing publication trailer in commit message: {commit_msg}"
        );

        let ls_out = Command::new("git")
            .args(["-C", &bot_cfg.memory_dir.to_string_lossy(), "ls-files"])
            .output()
            .unwrap();
        assert!(ls_out.status.success());
        let tracked = String::from_utf8(ls_out.stdout).unwrap();
        assert!(tracked.lines().any(|l| l == "MEMORY.md"));
        assert!(tracked.lines().any(|l| l == "USER.md"));
        assert!(
            tracked
                .lines()
                .any(|l| l.starts_with("items/mem-") && l.ends_with(".json")),
            "expected tracked items/mem-*.json in: {tracked}"
        );

        // Lock file and write journal must be cleaned up after commit.
        assert!(!bot_cfg.memory_dir.join(".memory-git.lock").exists());
        assert!(
            !bot_cfg
                .memory_dir
                .join(".git")
                .join("herdr-memory-write.json")
                .exists()
        );

        // 2. Assert SQLite memory_published_rev advanced and `.published/<rev>/MEMORY.md`
        //    contains the new workflow rule with a valid SHA-256 content_hash!
        let rev = match db.read_published_memory_rev().unwrap() {
            PublishedMemoryRev::Active(r) => r,
            other => panic!("expected PublishedMemoryRev::Active, got {other:?}"),
        };
        let pub_memory_bytes = std::fs::read(
            bot_cfg
                .memory_dir
                .join(".published")
                .join(&rev)
                .join("MEMORY.md"),
        )
        .unwrap();
        let nl = pub_memory_bytes.iter().position(|&b| b == b'\n').unwrap();
        let header = std::str::from_utf8(&pub_memory_bytes[..nl]).unwrap();
        let expected_hash = header
            .strip_prefix("<!-- content_hash: ")
            .and_then(|s| s.strip_suffix(" -->"))
            .expect("published MEMORY.md must carry content_hash header");
        assert_eq!(expected_hash, sha256_hex(&pub_memory_bytes[nl + 1..]));
        let pub_memory_text = String::from_utf8(pub_memory_bytes).unwrap();
        assert!(
            pub_memory_text.contains(summary),
            "published MEMORY.md must include adopted rule: {pub_memory_text}"
        );

        // 3. Assert Rust Brain immediately picks up the new rule on frozen prefix rebuild!
        let snap_after = engine.get_frozen_prefix(&chat);
        assert_eq!(snap_after.published_rev.as_deref(), Some(rev.as_str()));
        assert_eq!(snap_after.epoch, 2);
        assert!(
            snap_after.content.contains(summary),
            "BrainEngine frozen prefix must immediately reflect adopted workflow rule: {}",
            snap_after.content
        );
        assert_ne!(snap_after.hash, snap_before.hash);

        // 4. Dirty uncommitted edit on tracked MEMORY.md causes a second proposal approval
        //    to fail cleanly (memory_dirty) without mutating bot_items or Git HEAD.
        let head_before = Command::new("git")
            .args(["-C", &bot_cfg.memory_dir.to_string_lossy(), "rev-parse", "HEAD"])
            .output()
            .unwrap();
        std::fs::write(
            bot_cfg.memory_dir.join("MEMORY.md"),
            "# MEMORY\nUNCOMMITTED_MANUAL_EDIT\n",
        )
        .unwrap();
        let summary2 = "Run clippy before pushing commits";
        let fp2 = reflection_fingerprint("main", None, summary2);
        let item2 = format!("reflection-{}", Uuid::new_v4());
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, mail_state, version, created_at, updated_at)
                 VALUES (?1, 'default', 'skill_proposal', 'needs_you', '工作流规则提案2', ?2, 'owed', 1, 2000, 2000)",
                params![
                    &item2,
                    json!({
                        "source": "reflection",
                        "fingerprint": fp2,
                        "bot_id": "main",
                        "canonical_repo_id": Value::Null,
                        "repo_slug": Value::Null,
                        "summary": summary2,
                        "source_episodes": [],
                    })
                    .to_string()
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO reflection_cursors(cursor_key, last_rowid, last_run_at, meta_json)
                 VALUES (?1, 0, 2000, ?2)",
                params![
                    format!("{PROPOSAL_KEY_PREFIX}{fp2}"),
                    json!({ "item_id": item2, "state": "pending" }).to_string()
                ],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();

        let dirty_err = perform_orca_item_action_with_scope(
            &db,
            &OrcaItemActionInput {
                request: OrcaItemActionRequest {
                    item_id: item2.clone(),
                    action: "approve".to_string(),
                    choice: None,
                },
                expected_version: Some(1),
                note: None,
            },
            &[],
            None,
            Some(&bot_cfg.memory_dir),
        )
        .unwrap_err();
        assert!(matches!(
            dirty_err,
            CoreError::Conflict {
                code: "memory_dirty",
                ..
            }
        ));
        let head_after = Command::new("git")
            .args(["-C", &bot_cfg.memory_dir.to_string_lossy(), "rev-parse", "HEAD"])
            .output()
            .unwrap();
        assert_eq!(head_before.stdout, head_after.stdout);
        let status2: String = db
            .with_conn(|conn| {
                Ok(conn
                    .query_row(
                        "SELECT status FROM bot_items WHERE item_id = ?1",
                        params![&item2],
                        |r| r.get(0),
                    )
                    .unwrap())
            })
            .unwrap();
        assert_eq!(status2, "needs_you");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn reflection_approve_blocked_when_memory_rollback_journal_is_pending() {
        use std::process::Command;
        use herdr_bot_protocol::OrcaItemActionRequest;

        let root = std::env::temp_dir().join(format!("herdr-refl-rb-block-{}", Uuid::new_v4()));
        let mem_dir = root.join("memory");
        std::fs::create_dir_all(&mem_dir).unwrap();
        let db = DbHandle::open_in_memory().unwrap();
        db.ensure_chat(
            EnsureChatParams {
                chat_id: "default",
                bot_id: Some("main"),
                channel: Some("herdr_local"),
                external_thread_id: None,
                scope_space_id: None,
                scope_repo: None,
            },
            &[],
        )
        .unwrap();

        // Create a real baseline Git commit in memory_dir.
        let run_git = |args: &[&str]| -> String {
            let out = Command::new("git")
                .args([
                    "-C",
                    &mem_dir.to_string_lossy(),
                    "-c",
                    "user.name=Herdr Bot",
                    "-c",
                    "user.email=herdr-bot@localhost",
                    "-c",
                    "commit.gpgSign=false",
                ])
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success());
            String::from_utf8(out.stdout).unwrap()
        };
        run_git(&["init", "-q"]);
        std::fs::write(mem_dir.join("USER.md"), "# USER\n").unwrap();
        run_git(&["add", "USER.md"]);
        run_git(&["commit", "-q", "-m", "baseline"]);
        let head_before = run_git(&["rev-parse", "HEAD"]).trim().to_string();

        // Seed a pending reflection proposal AND a pending TS `memory_rollback_journal`.
        let summary = "Never force push main branch";
        let fp = reflection_fingerprint("main", None, summary);
        let item_id = format!("reflection-{}", Uuid::new_v4());
        let rb_meta = json!({
            "id": Uuid::new_v4().to_string(),
            "root": std::fs::canonicalize(&mem_dir).unwrap().to_string_lossy(),
            "target_commit": head_before,
            "pre_head": head_before,
            "expected_revert_parent": head_before,
            "paths": ["MEMORY.md"],
            "status": "pending"
        })
        .to_string();
        // Also place a coexisting `.git/herdr-memory-write.json` on disk (with a 129-char ASCII
        // knowledge filename) plus an in-flight worktree change to prove Board approve checks
        // `memory_rollback_journal` FIRST without reading or replaying the write journal!
        let long_knowledge = format!("knowledge/{}.md", "a".repeat(129));
        let write_journal_bytes = serde_json::to_vec(&json!({
            "id": Uuid::new_v4().to_string(),
            "database": db.database_identity(),
            "pre_head": head_before,
            "index": "",
            "files": [{ "path": long_knowledge, "before": "old" }],
        }))
        .unwrap();
        let jp = mem_dir.join(".git").join("herdr-memory-write.json");
        std::fs::write(&jp, &write_journal_bytes).unwrap();
        std::fs::write(mem_dir.join("USER.md"), "# USER\nIN_FLIGHT_ROLLBACK\n").unwrap();

        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, mail_state, version, created_at, updated_at)
                 VALUES (?1, 'default', 'skill_proposal', 'needs_you', '工作流规则提案', ?2, 'owed', 1, 1000, 1000)",
                params![
                    &item_id,
                    json!({
                        "source": "reflection",
                        "fingerprint": fp,
                        "bot_id": "main",
                        "canonical_repo_id": Value::Null,
                        "repo_slug": Value::Null,
                        "summary": summary,
                        "source_episodes": [],
                    })
                    .to_string()
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO reflection_cursors(cursor_key, last_rowid, last_run_at, meta_json)
                 VALUES (?1, 0, 1000, ?2), (?3, 0, 1000, '{}'), ('memory_rollback_journal', 0, 1500, ?4)",
                params![
                    format!("{PROPOSAL_KEY_PREFIX}{fp}"),
                    json!({ "item_id": item_id, "state": "pending" }).to_string(),
                    LEDGER_INIT_KEY,
                    &rb_meta,
                ],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();

        let err = perform_orca_item_action_with_scope(
            &db,
            &OrcaItemActionInput {
                request: OrcaItemActionRequest {
                    item_id: item_id.clone(),
                    action: "approve".to_string(),
                    choice: None,
                },
                expected_version: Some(1),
                note: None,
            },
            &[],
            None,
            Some(&mem_dir),
        )
        .unwrap_err();
        assert!(
            matches!(
                err,
                CoreError::Conflict {
                    code: "memory_rollback_pending",
                    ..
                }
            ),
            "expected Conflict(memory_rollback_pending), got {err:?}"
        );

        // Git HEAD, worktree, baseline cursor, BOTH journals, bot_items, and memory_items
        // must remain 100% untouched!
        let head_after = run_git(&["rev-parse", "HEAD"]).trim().to_string();
        assert_eq!(head_after, head_before);
        assert_eq!(
            std::fs::read_to_string(mem_dir.join("USER.md")).unwrap(),
            "# USER\nIN_FLIGHT_ROLLBACK\n"
        );
        assert_eq!(std::fs::read(&jp).unwrap(), write_journal_bytes);
        assert_eq!(db.read_published_memory_rev().unwrap(), PublishedMemoryRev::Unset);
        db.with_conn(|conn| {
            let status: String = conn
                .query_row(
                    "SELECT status FROM bot_items WHERE item_id = ?1",
                    params![&item_id],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(status, "needs_you");
            let count: i64 = conn
                .query_row("SELECT COUNT(*) FROM memory_items", [], |r| r.get(0))
                .unwrap();
            assert_eq!(count, 0);
            let rb_after: String = conn
                .query_row(
                    "SELECT meta_json FROM reflection_cursors WHERE cursor_key = 'memory_rollback_journal'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(rb_after, rb_meta);
            Ok(())
        })
        .unwrap();

        // Also verify online Board approve path prunes a 5th orphaned `.published/<rev>` directory
        // when `.git/herdr-memory-write.json` is absent (even if the approve itself fails version_conflict).
        std::fs::remove_file(&jp).unwrap();
        let pub_dir = mem_dir.join(".published");
        let revs: Vec<String> = (1..=5).map(|_| Uuid::new_v4().to_string()).collect();
        for rev in &revs {
            std::fs::create_dir_all(pub_dir.join(rev)).unwrap();
        }
        let committed = vec![
            revs[4].clone(),
            revs[3].clone(),
            revs[2].clone(),
            revs[1].clone(),
        ];
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM reflection_cursors WHERE cursor_key = 'memory_rollback_journal'",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO reflection_cursors(cursor_key, last_rowid, last_run_at, meta_json)
                 VALUES ('memory_published_rev', 0, 2000, ?1), ('memory_published_history', 0, 2000, ?2)",
                params![
                    json!({ "rev": revs[4] }).to_string(),
                    serde_json::to_string(&committed).unwrap(),
                ],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();
        let conflict = perform_orca_item_action_with_scope(
            &db,
            &OrcaItemActionInput {
                request: OrcaItemActionRequest {
                    item_id,
                    action: "approve".to_string(),
                    choice: None,
                },
                expected_version: Some(999),
                note: None,
            },
            &[],
            None,
            Some(&mem_dir),
        )
        .unwrap_err();
        assert!(matches!(
            conflict,
            CoreError::Conflict {
                code: "version_conflict",
                ..
            }
        ));
        for rev in &committed {
            assert!(pub_dir.join(rev).is_dir());
        }
        assert!(
            !pub_dir.join(&revs[0]).exists(),
            "online approve entry must prune 5th orphan dir even with ENOENT write journal and version_conflict"
        );

        let _ = std::fs::remove_dir_all(&root);
    }
}
