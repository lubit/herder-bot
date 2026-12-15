use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

use herdr_bot_protocol::{
    BlockerCount, BoardBotEntry, BoardSkillEntry, BoardWorker, BotHomeChat,
    CategoryEvolutionStats, DispatchRecord, EpisodesSummary, EvolutionStatsReport,
    ListRunsResponse, ModelCatalog, OrcaBoardItem, OrcaBoardLanes, OrcaBoardResponse,
    OrcaItemActionInput, OrcaItemActionResponse, QuestionView, RunProgress, RunRecord,
    RunSnapshotView, StatsResponse, SummaryChatDigest, SummaryEpisodeDigest, SummaryPendingItem,
    SummaryResponse,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

use crate::config::{is_valid_bot_id, list_bots};
use crate::db::{DbHandle, EnsureChatParams, append_event_in, ensure_chat_in, now_ms};
use crate::redact::{redact_json, redact_text};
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
    let bot_id_set: HashSet<&str> = discovered.iter().map(|b| b.bot_id.as_str()).collect();

    db.with_conn(|conn| {
        let stats = compute_evolution_stats_in(conn, repo_scope)?;

        // 1. Board items
        let mut item_stmt = conn
            .prepare(
                "SELECT rowid, item_id, chat_id, kind, status, title, payload_json, version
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
                ))
            })
            .map_err(|e| CoreError::Internal(format!("bot_items map error: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("bot_items row error: {e}")))?;

        for (rowid, item_id, chat_id, kind, status, title, payload_json, version) in raw_items {
            let payload_val = serde_json::from_str::<Value>(&payload_json).unwrap_or_else(|_| json!({}));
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

        // 2. Active workers (including `agent` from w.source)
        let mut worker_stmt = conn
            .prepare(
                "SELECT w.work_id, w.run_id, w.terminal_id, w.human_kept, w.source,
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
                let source: String = row.get(4)?;
                let chat_id: Option<String> = row.get(5)?;
                let repo_path: Option<String> = row.get(6)?;
                let close_status: Option<String> = row.get(7)?;
                let reply_identity: Option<String> = row.get(8)?;
                let item_title: Option<String> = row.get(9)?;
                let item_status: Option<String> = row.get(10)?;

                let title = if let Some(t) = item_title {
                    redact_text(&t, secrets)
                } else if let Some(tid) = terminal_id.as_deref() {
                    format!("worker-{tid}")
                } else {
                    work_id.clone()
                };
                let repo = repo_path.as_deref().and_then(|p| {
                    Path::new(p)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .map(|n| redact_text(n, secrets))
                });
                let branch = if run_id.is_empty() {
                    None
                } else {
                    Some(format!("bot/{run_id}"))
                };
                let status = close_status.unwrap_or_else(|| {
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
                    branch,
                    agent: Some(source),
                    status,
                    human_kept: u8::try_from(human_kept.clamp(0, 1)).unwrap_or(0),
                })
            })
            .map_err(|e| CoreError::Internal(format!("bot_work map error: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("bot_work row error: {e}")))?;

        // 3. Chat ownership map
        let mut chat_stmt = conn
            .prepare(
                "SELECT c.chat_id, COALESCE(s.bot_id, c.bot_id), c.title
                 FROM chats c
                 LEFT JOIN bot_thread_sessions s USING(chat_id)
                 ORDER BY c.updated_at DESC, c.chat_id",
            )
            .map_err(|e| CoreError::Internal(format!("chats query error: {e}")))?;

        let raw_chats: Vec<(String, String, Option<String>)> = chat_stmt
            .query_map([], |row| {
                let cid: String = row.get(0)?;
                let bid: Option<String> = row.get(1)?;
                let title: Option<String> = row.get(2)?;
                let resolved_bid = bid
                    .filter(|b| !b.is_empty())
                    .unwrap_or_else(|| resolve_bot_id_for_chat(Some(&cid), &bot_id_set));
                Ok((cid, resolved_bid, title))
            })
            .map_err(|e| CoreError::Internal(format!("chats map error: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("chats row error: {e}")))?;

        let owners: HashMap<&str, &str> = raw_chats
            .iter()
            .map(|(cid, bid, _)| (cid.as_str(), bid.as_str()))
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
            .prepare("SELECT skill_slug, repo_scope, level FROM autonomy_grants ORDER BY updated_at DESC")
            .map_err(|e| CoreError::Internal(format!("autonomy_grants query error: {e}")))?;
        let mut grant_map: HashMap<(String, String), u64> = HashMap::new();
        for row in grant_stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?.max(1) as u64,
                ))
            })
            .map_err(|e| CoreError::Internal(format!("autonomy_grants map error: {e}")))?
        {
            let (slug, scope, level) =
                row.map_err(|e| CoreError::Internal(format!("autonomy_grants row error: {e}")))?;
            grant_map.entry((slug, scope)).or_insert(level);
        }

        let mut skill_stmt = conn
            .prepare(
                "SELECT skill_slug, version, artifact_kind, repo_scope, status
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
                let level = grant_map
                    .get(&(skill_slug.clone(), repo_scope.clone()))
                    .or_else(|| grant_map.get(&(skill_slug.clone(), "*".to_string())))
                    .copied()
                    .unwrap_or(1);
                Ok(BoardSkillEntry {
                    skill_slug,
                    version,
                    artifact_kind,
                    repo_scope,
                    status,
                    level,
                })
            })
            .map_err(|e| CoreError::Internal(format!("skills_registry map error: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("skills_registry row error: {e}")))?;

        // 5. Episodes summary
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
                let home_row = raw_chats
                    .iter()
                    .find(|(cid, bid, _)| bid == &bot.bot_id && cid == &default_home_id)
                    .or_else(|| {
                        if is_main {
                            raw_chats
                                .iter()
                                .find(|(cid, bid, _)| bid == "main" && cid == "main")
                        } else {
                            None
                        }
                    });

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
                let status = if !bot_needs_you.is_empty() {
                    "needs_you"
                } else if working_count > 0 {
                    "working"
                } else {
                    "idle"
                };

                BoardBotEntry {
                    id: bot.bot_id.clone(),
                    name: redact_text(&bot.name, secrets),
                    status: status.to_string(),
                    needs_you_count: bot_needs_you.len(),
                    working_count,
                    home_chat: BotHomeChat {
                        chat_id: home_row
                            .map(|(cid, _, _)| cid.clone())
                            .unwrap_or(default_home_id),
                        title: home_row
                            .and_then(|(_, _, t)| t.as_deref())
                            .map(|t| redact_text(t, secrets))
                            .unwrap_or_else(|| "Home Chat".to_string()),
                        workers: bot_workers,
                    },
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
            stats,
        })
    })
}

pub fn perform_orca_item_action(
    db: &DbHandle,
    input: &OrcaItemActionInput,
    secrets: &[String],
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

    db.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| CoreError::Internal(format!("orca_item_action tx error: {e}")))?;

        let row: Option<(String, Option<String>, String, String, String, i64)> = tx
            .query_row(
                "SELECT item_id, chat_id, kind, title, payload_json, version
                 FROM bot_items
                 WHERE item_id = ?1",
                params![item_id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                    ))
                },
            )
            .optional()
            .map_err(|e| CoreError::Internal(format!("orca_item_action lookup error: {e}")))?;

        let Some((row_item_id, row_chat_id, kind, title, payload_json, version)) = row else {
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

        if kind == "skill_proposal" && matches!(action, "adopt" | "approve") {
            return Err(CoreError::Unavailable {
                code: "proposals_unavailable",
                message: "Skill proposal adoption is not yet enabled in Rust Phase 2 daemon"
                    .to_string(),
            });
        }

        let next_status = match action {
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

        let mut payload = serde_json::from_str::<Value>(&payload_json).unwrap_or_else(|_| json!({}));
        if !payload.is_object() {
            payload = json!({});
        }
        if let Some(choice) = req.choice.as_deref()
            && let Some(obj) = payload.as_object_mut()
        {
            obj.insert(
                "choice".to_string(),
                Value::String(redact_text(choice, secrets)),
            );
        }

        let now = now_ms();
        let next_payload_str = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
        let changes = tx
            .execute(
                "UPDATE bot_items
                 SET status = ?1, payload_json = ?2, version = version + 1, updated_at = ?3
                 WHERE item_id = ?4 AND version = ?5",
                params![next_status, next_payload_str, now as i64, row_item_id, version],
            )
            .map_err(|e| CoreError::Internal(format!("orca_item_action update error: {e}")))?;
        if changes == 0 {
            return Err(CoreError::Conflict {
                code: "version_conflict",
                message: format!("Board item {row_item_id} changed concurrently"),
            });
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

        Ok(OrcaItemActionResponse {
            ok: true,
            item_id: Some(row_item_id),
            status: Some(next_status.to_string()),
        })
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
            "SELECT dispatch_id, seq, target_kind, target_agent, title, status, work_id, result_json
             FROM bot_run_dispatches
             WHERE run_id = ?1
             ORDER BY seq ASC",
        )
        .map_err(|e| CoreError::Internal(format!("bot_run_dispatches query error: {e}")))?;

    let dispatches: Vec<DispatchRecord> = disp_stmt
        .query_map(params![run.run_id], |row| {
            Ok(DispatchRecord {
                dispatch_id: row.get(0)?,
                seq: row.get::<_, i64>(1)?.max(0) as usize,
                target_kind: row.get(2)?,
                target_agent: row.get(3)?,
                title: row.get(4)?,
                status: row.get(5)?,
                work_id: row.get(6)?,
                result_json: row.get(7)?,
            })
        })
        .map_err(|e| CoreError::Internal(format!("bot_run_dispatches map error: {e}")))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| CoreError::Internal(format!("bot_run_dispatches row error: {e}")))?;

    let mut q_stmt = conn
        .prepare(
            "SELECT q.rowid, q.question_id, q.prompt, q.choices_json, q.allow_text, q.status,
                    q.version, q.delivered_at
             FROM bot_run_questions q
             JOIN bot_run_dispatches d USING(dispatch_id)
             WHERE d.run_id = ?1
             ORDER BY q.created_at ASC, q.rowid ASC",
        )
        .map_err(|e| CoreError::Internal(format!("bot_run_questions query error: {e}")))?;

    let questions: Vec<QuestionView> = q_stmt
        .query_map(params![run.run_id], |row| {
            let rowid: i64 = row.get(0)?;
            let choices_json: Option<String> = row.get(3)?;
            let choices: Vec<String> = choices_json
                .as_deref()
                .and_then(|raw| serde_json::from_str::<Vec<String>>(raw).ok())
                .unwrap_or_default();
            let allow_text: i64 = row.get(4)?;
            Ok(QuestionView {
                question_id: row.get(1)?,
                short_id: format!("Q{rowid}"),
                prompt: row.get(2)?,
                choices,
                allow_text: u8::try_from(allow_text.clamp(0, 1)).unwrap_or(0),
                status: row.get(5)?,
                version: row.get::<_, i64>(6)?.max(0) as u64,
                delivered_at: row.get::<_, Option<i64>>(7)?.map(|v| v.max(0) as u64),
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
                    "SELECT run_id, initiator_bot_id, objective, status, summary_turn_id, summary_attempts
                     FROM bot_runs
                     WHERE run_id = ?1",
                    params![rid],
                    |r| {
                        Ok(RunRecord {
                            run_id: r.get(0)?,
                            initiator_bot_id: r.get(1)?,
                            objective: r.get(2)?,
                            status: r.get(3)?,
                            summary_turn_id: r.get(4)?,
                            summary_attempts: r.get::<_, i64>(5)?.max(0) as usize,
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
            "SELECT run_id, initiator_bot_id, objective, status, summary_turn_id, summary_attempts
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
                    objective: r.get(2)?,
                    status: r.get(3)?,
                    summary_turn_id: r.get(4)?,
                    summary_attempts: r.get::<_, i64>(5)?.max(0) as usize,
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
        assert_eq!(view.progress.total, 2);
        assert_eq!(view.progress.settled, 1);
        assert_eq!(view.progress.waiting, 1);
        assert_eq!(view.questions.len(), 1);
        assert!(view.questions[0].short_id.starts_with('Q'));
        assert_eq!(view.questions[0].choices, vec!["yes", "no"]);

        let single = list_runs(&db, Some("run_1"), None, None, 10).unwrap();
        assert!(single.run.is_some());

        let tmp = std::env::temp_dir().join(format!("herdr-board-{}", Uuid::new_v4()));
        let board = build_orca_board(&db, &tmp, None, 5, None, &[]).unwrap();
        assert!(board.ok);
        assert_eq!(board.bots.len(), 1);
    }
}
