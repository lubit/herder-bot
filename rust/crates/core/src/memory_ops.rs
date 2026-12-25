use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::config::{is_valid_bot_id, list_bots, read_bot_settings};
use crate::db::{DbHandle, now_ms};
use crate::memory::{
    EpisodeRow, parse_episode_scope_from_commits, save_episode_in,
};
use crate::memory_pub::{
    MemoryDirLock, MemoryFileEdit, MemoryGit, MemoryItemRow, assert_no_pending_rollback_in,
    bump_memory_epoch_in, checked_compiler_edits_in, ensure_memory_repo, ensure_published_baseline,
    is_commit_id, is_publishable_path, is_publication_commit, memory_item_document,
    prune_published_views, publication_trailer, publish_memory_views_in, read_memory_file,
    reconcile_item_evidence_in, reconcile_memory_write, write_memory_commit_in,
};
use crate::redact::redact_text;
use crate::repo_id::{RepositoryScope, is_canonical_repo_id, try_canonical_repo_id};
use crate::{CoreError, CoreResult};

const DAY_MS: i64 = 86_400_000;
const MAX_EPOCH_MS: u64 = 253_402_300_799_999; // 9999-12-31T23:59:59.999Z
const METADATA_START: &str = "<!-- herdr-bot-episode ";
const ROLLBACK_KEY: &str = "memory_rollback_journal";
const REJECTION_COUNTER: &str = "reflection_unreported_rejections";
const LEDGER_INIT_KEY: &str = "reflection_proposal_ledger_initialized";
const EXECUTION_PREFIX: &str = "herdr-bot-exec ";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EpisodeInput {
    pub episode_id: String,
    pub host_id: String,
    pub space_id: Option<String>,
    pub repo_slug: Option<String>,
    pub harness: String,
    pub title: String,
    pub goal: String,
    pub summary_md: String,
    pub pitfalls_md: Option<String>,
    pub verified_level: String,
    pub user_corrections: Vec<String>,
    pub git_commits: Vec<String>,
    pub created_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RollbackJournal {
    id: String,
    root: String,
    target_commit: String,
    pre_head: String,
    expected_revert_parent: String,
    paths: Vec<String>,
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    revert_commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    refreshed_chats: Option<u64>,
}

pub(crate) struct PublishOutcome<T> {
    pub value: T,
    pub commit: Option<String>,
}

pub(crate) struct PublishPlan<T> {
    pub value: T,
    pub edits: Vec<MemoryFileEdit>,
}

fn is_valid_episode_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

pub(crate) fn is_valid_repo_slug(raw: &str) -> bool {
    let mut chars = raw.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if raw.chars().count() > 128 {
        return false;
    }
    let first_ok = first.is_alphanumeric() || first == '_' || first == '-';
    first_ok && chars.all(|c| c.is_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

fn is_valid_harness(h: &str) -> bool {
    matches!(h, "claude" | "codex" | "antigravity" | "shell")
}

fn is_valid_verified_level(level: &str) -> bool {
    matches!(level, "verified" | "pitfall" | "unverified")
}

pub(crate) fn epoch_ms_to_ym(ms: u64) -> String {
    let iso = epoch_ms_to_iso8601(ms);
    iso[..7].to_string()
}

pub(crate) fn epoch_ms_to_iso8601(ms: u64) -> String {
    let total_secs = ms / 1000;
    let millis = ms % 1000;
    let days = (total_secs / 86_400) as i64;
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3600;
    let min = (secs_of_day % 3600) / 60;
    let sec = secs_of_day % 60;

    // Howard Hinnant's civil_from_days algorithm.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let mut y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    if m <= 2 {
        y += 1;
    }
    format!("{y:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}.{millis:03}Z")
}

fn clean_episode(secrets: &[String], input: EpisodeInput) -> CoreResult<EpisodeRow> {
    if !is_valid_episode_id(&input.episode_id) {
        return Err(CoreError::InvalidInput(format!(
            "Invalid episode_id: {}",
            input.episode_id
        )));
    }
    if input.host_id.is_empty() {
        return Err(CoreError::InvalidInput("host_id must be nonempty".into()));
    }
    if input.title.is_empty() {
        return Err(CoreError::InvalidInput("title must be nonempty".into()));
    }
    if !is_valid_harness(&input.harness) {
        return Err(CoreError::InvalidInput(format!(
            "Invalid harness: {}",
            input.harness
        )));
    }
    if !is_valid_verified_level(&input.verified_level) {
        return Err(CoreError::InvalidInput(format!(
            "Invalid verified_level: {}",
            input.verified_level
        )));
    }
    if input.created_at > MAX_EPOCH_MS {
        return Err(CoreError::InvalidInput("created_at out of range".into()));
    }
    if let Some(ref slug) = input.repo_slug
        && !is_valid_repo_slug(slug)
    {
        return Err(CoreError::InvalidInput(format!("Invalid repo_slug: {slug}")));
    }

    let clean = |s: &str| redact_text(s, secrets);
    let repo_slug = input.repo_slug.and_then(|s| {
        let redacted = clean(&s);
        is_valid_repo_slug(&redacted).then_some(redacted)
    });
    let corrections: Vec<String> = input.user_corrections.iter().map(|s| clean(s)).collect();
    let commits: Vec<String> = input.git_commits.iter().map(|s| clean(s)).collect();
    let md_path = format!(
        "episodes/{}/{}.md",
        epoch_ms_to_ym(input.created_at),
        input.episode_id
    );

    Ok(EpisodeRow {
        episode_id: input.episode_id,
        host_id: clean(&input.host_id),
        space_id: input.space_id.map(|s| clean(&s)),
        repo_slug,
        harness: input.harness,
        title: clean(&input.title),
        goal: clean(&input.goal),
        verified_level: input.verified_level,
        summary_md: clean(&input.summary_md),
        pitfalls_md: input.pitfalls_md.map(|s| clean(&s)),
        user_corrections_json: Some(
            serde_json::to_string(&corrections)
                .map_err(|e| CoreError::Internal(e.to_string()))?,
        ),
        git_commits_json: Some(
            serde_json::to_string(&commits).map_err(|e| CoreError::Internal(e.to_string()))?,
        ),
        md_path,
        deleted_at: None,
        created_at: input.created_at,
    })
}

fn safe_markdown(text: &str) -> String {
    text.replace("<!-- herdr-bot-", "&lt;!-- herdr-bot-")
}

fn parse_string_list(raw: Option<&str>) -> Vec<String> {
    raw.and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
        .unwrap_or_default()
}

fn episode_document(row: &EpisodeRow) -> CoreResult<String> {
    let corrections = parse_string_list(row.user_corrections_json.as_deref());
    let commits = parse_string_list(row.git_commits_json.as_deref());
    let mut sections = vec![
        format!("# {}", row.title),
        format!(
            "Verification: {} · {}",
            row.verified_level,
            epoch_ms_to_iso8601(row.created_at)
        ),
        format!("## Goal\n\n{}", row.goal),
        format!("## Summary\n\n{}", row.summary_md),
    ];
    if let Some(pitfalls) = row.pitfalls_md.as_deref().filter(|s| !s.is_empty()) {
        sections.push(format!("## Pitfalls\n\n{pitfalls}"));
    }
    if !corrections.is_empty() {
        let bullets = corrections
            .iter()
            .map(|c| format!("- {c}"))
            .collect::<Vec<_>>()
            .join("\n");
        sections.push(format!("## User corrections\n\n{bullets}"));
    }
    if !commits.is_empty() {
        let bullets = commits
            .iter()
            .map(|c| format!("- {c}"))
            .collect::<Vec<_>>()
            .join("\n");
        sections.push(format!("## Git evidence\n\n{bullets}"));
    }
    let meta = json!({
        "episode_id": row.episode_id,
        "host_id": row.host_id,
        "space_id": row.space_id,
        "repo_slug": row.repo_slug,
        "harness": row.harness,
        "title": row.title,
        "goal": row.goal,
        "summary_md": row.summary_md,
        "pitfalls_md": row.pitfalls_md,
        "user_corrections_json": row.user_corrections_json,
        "git_commits_json": row.git_commits_json,
        "verified_level": row.verified_level,
        "md_path": row.md_path,
        "deleted_at": row.deleted_at,
        "created_at": row.created_at,
    })
    .to_string()
    .replace('<', "\\u003c")
    .replace('>', "\\u003e");
    Ok(format!(
        "{METADATA_START}{meta} -->\n\n{}\n",
        safe_markdown(&sections.join("\n\n"))
    ))
}

fn read_episode_document(secrets: &[String], doc: &str) -> CoreResult<Option<EpisodeRow>> {
    let first = doc.split('\n').next().unwrap_or("");
    let Some(rest) = first
        .strip_prefix(METADATA_START)
        .and_then(|s| s.strip_suffix(" -->"))
    else {
        return Ok(None);
    };
    let val: Value = serde_json::from_str(rest)
        .map_err(|e| CoreError::InvalidInput(format!("Invalid episode header JSON: {e}")))?;
    let get_str = |k: &str| {
        val.get(k)
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .ok_or_else(|| CoreError::InvalidInput(format!("Missing episode field: {k}")))
    };
    let get_opt_str = |k: &str| val.get(k).and_then(Value::as_str).map(ToOwned::to_owned);
    let created_at = val
        .get("created_at")
        .and_then(Value::as_u64)
        .ok_or_else(|| CoreError::InvalidInput("Missing episode field: created_at".into()))?;
    let input = EpisodeInput {
        episode_id: get_str("episode_id")?,
        host_id: get_str("host_id")?,
        space_id: get_opt_str("space_id"),
        repo_slug: get_opt_str("repo_slug"),
        harness: get_str("harness")?,
        title: get_str("title")?,
        goal: get_str("goal")?,
        summary_md: get_str("summary_md")?,
        pitfalls_md: get_opt_str("pitfalls_md"),
        verified_level: get_str("verified_level")?,
        user_corrections: parse_string_list(get_opt_str("user_corrections_json").as_deref()),
        git_commits: parse_string_list(get_opt_str("git_commits_json").as_deref()),
        created_at,
    };
    Ok(Some(clean_episode(secrets, input)?))
}

fn summary_section(text: &str, id: &str, body: &str) -> String {
    let start = format!("<!-- herdr-bot-start {id} -->\n");
    let end = format!("<!-- herdr-bot-end {id} -->\n");
    let section = if body.is_empty() {
        String::new()
    } else {
        format!("{start}{}\n{end}", safe_markdown(body))
    };
    if let Some(from) = text.find(&start)
        && let Some(rel_end) = text[from + start.len()..].find(&end)
    {
        let through = from + start.len() + rel_end + end.len();
        return format!("{}{section}{}", &text[..from], &text[through..]);
    }
    if section.is_empty() {
        text.to_string()
    } else {
        format!("{}\n\n{section}", text.trim_end())
    }
}

fn plan_episode_files(
    root: &Path,
    id: &str,
    previous: Option<&EpisodeRow>,
    next: Option<&EpisodeRow>,
) -> CoreResult<Vec<MemoryFileEdit>> {
    let mut edits = Vec::new();
    let mut ep_paths = BTreeSet::new();
    if let Some(p) = previous {
        ep_paths.insert(p.md_path.clone());
    }
    if let Some(n) = next {
        ep_paths.insert(n.md_path.clone());
    }
    for path in ep_paths {
        let before = read_memory_file(root, &path)?;
        let after = if next.is_some_and(|n| n.md_path == path) {
            Some(episode_document(next.unwrap())?)
        } else {
            None
        };
        edits.push(MemoryFileEdit {
            path,
            before,
            after,
        });
    }

    let user = read_memory_file(root, "USER.md")?;
    let is_legacy = next
        .is_some_and(|n| {
            parse_episode_scope_from_commits(n.git_commits_json.as_deref()).is_none()
        })
        && !user
            .as_deref()
            .is_some_and(|u| u.contains("<!-- herdr-bot-compiled -->"));
    let corrections = if is_legacy {
        next.map(|n| parse_string_list(n.user_corrections_json.as_deref()))
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    if user.is_some() || !corrections.is_empty() {
        let body = corrections
            .iter()
            .map(|c| format!("- {c}"))
            .collect::<Vec<_>>()
            .join("\n");
        let after = summary_section(
            user.as_deref().unwrap_or("# User preferences\n"),
            id,
            &body,
        )
        .trim_start()
        .to_string();
        if user.as_deref() != Some(after.as_str()) {
            edits.push(MemoryFileEdit {
                path: "USER.md".to_string(),
                before: user,
                after: Some(after),
            });
        }
    }

    let mut repos = BTreeSet::new();
    if let Some(slug) = previous.and_then(|p| p.repo_slug.as_deref()) {
        repos.insert(slug.to_string());
    }
    if let Some(slug) = next.and_then(|n| n.repo_slug.as_deref()) {
        repos.insert(slug.to_string());
    }
    for repo in repos {
        if !is_valid_bot_id(&repo) {
            continue;
        }
        let path = format!("knowledge/{repo}.md");
        let before = read_memory_file(root, &path)?;
        let body = if is_legacy && next.is_some_and(|n| n.repo_slug.as_deref() == Some(&repo)) {
            let n = next.unwrap();
            let clean_title: String = n
                .title
                .chars()
                .map(|c| {
                    if matches!(c, '\r' | '\n' | '[' | ']') {
                        ' '
                    } else {
                        c
                    }
                })
                .collect();
            let date = &epoch_ms_to_iso8601(n.created_at)[..10];
            format!(
                "- [{clean_title}](../{}) · {} · {date}\n\n{}",
                n.md_path, n.verified_level, n.summary_md
            )
        } else {
            String::new()
        };
        if before.is_some() || !body.is_empty() {
            let after = summary_section(
                before.as_deref().unwrap_or(&format!("# {repo}\n")),
                id,
                &body,
            );
            if before.as_deref() != Some(after.as_str()) {
                edits.push(MemoryFileEdit {
                    path,
                    before,
                    after: Some(after),
                });
            }
        }
    }

    Ok(edits)
}

fn load_episode_in(conn: &Connection, id: &str) -> CoreResult<Option<EpisodeRow>> {
    conn.query_row(
        "SELECT episode_id, host_id, space_id, repo_slug, harness, title, goal, verified_level,
                summary_md, pitfalls_md, user_corrections_json, git_commits_json, md_path,
                deleted_at, created_at
         FROM episodes WHERE episode_id = ?1",
        params![id],
        |r| {
            Ok(EpisodeRow {
                episode_id: r.get(0)?,
                host_id: r.get(1)?,
                space_id: r.get(2)?,
                repo_slug: r.get(3)?,
                harness: r.get(4)?,
                title: r.get(5)?,
                goal: r.get(6)?,
                verified_level: r.get(7)?,
                summary_md: r.get(8)?,
                pitfalls_md: r.get(9)?,
                user_corrections_json: r.get(10)?,
                git_commits_json: r.get(11)?,
                md_path: r.get(12)?,
                deleted_at: r.get::<_, Option<i64>>(13)?.map(|v| v.max(0) as u64),
                created_at: r.get::<_, i64>(14)?.max(0) as u64,
            })
        },
    )
    .optional()
    .map_err(|e| CoreError::Internal(format!("Load episode {id}: {e}")))
}

fn episode_rows_equal(a: &EpisodeRow, b: &EpisodeRow) -> bool {
    a.episode_id == b.episode_id
        && a.host_id == b.host_id
        && a.space_id == b.space_id
        && a.repo_slug == b.repo_slug
        && a.harness == b.harness
        && a.title == b.title
        && a.goal == b.goal
        && a.verified_level == b.verified_level
        && a.summary_md == b.summary_md
        && a.pitfalls_md == b.pitfalls_md
        && a.user_corrections_json == b.user_corrections_json
        && a.git_commits_json == b.git_commits_json
        && a.md_path == b.md_path
        && a.deleted_at == b.deleted_at
        && a.created_at == b.created_at
}

fn episode_body_signature(row: &EpisodeRow) -> String {
    json!([
        row.goal,
        row.summary_md,
        row.pitfalls_md.as_deref().unwrap_or(""),
        parse_string_list(row.user_corrections_json.as_deref())
    ])
    .to_string()
}

fn refresh_episode_dependents_in(
    tx: &Transaction<'_>,
    episode_ids: &BTreeSet<String>,
    withdraw: bool,
    restored_items: &HashSet<String>,
    now_i64: i64,
) -> CoreResult<Vec<(String, String)>> {
    if episode_ids.is_empty() {
        return Ok(Vec::new());
    }
    let ids_json = serde_json::to_string(&episode_ids.iter().collect::<Vec<_>>())
        .map_err(|e| CoreError::Internal(e.to_string()))?;
    let mut stmt = tx
        .prepare(
            "SELECT item_id, bot_id, scope, canonical_repo_id, kind, verified_level, status,
                    evidence_episodes_json
             FROM memory_items AS item
             WHERE EXISTS (
               SELECT 1 FROM json_each(item.evidence_episodes_json) AS refs
               JOIN json_each(?1) AS changed ON refs.value = changed.value
             )
             ORDER BY item_id",
        )
        .map_err(|e| CoreError::Internal(format!("Prepare dependents query: {e}")))?;

    #[allow(clippy::type_complexity)]
    let rows: Vec<(String, String, String, Option<String>, String, String, String, String)> = stmt
        .query_map(params![ids_json], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
            ))
        })
        .map_err(|e| CoreError::Internal(format!("Query dependents: {e}")))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| CoreError::Internal(format!("Collect dependents: {e}")))?;
    drop(stmt);

    let mut affected = Vec::new();
    for (item_id, bot_id, scope, canonical, kind, verified_level, status, ev_json) in rows {
        if restored_items.contains(&item_id) {
            continue;
        }
        let refs: Vec<String> = serde_json::from_str(&ev_json).unwrap_or_default();
        if refs.is_empty() && verified_level != "verified" {
            continue;
        }
        let mut live = Vec::new();
        let mut has_verified = false;
        let mut has_pitfall = false;
        for ep_id in &refs {
            if withdraw && episode_ids.contains(ep_id) {
                continue;
            }
            let row: Option<(String, Option<String>)> = tx
                .query_row(
                    "SELECT e.verified_level, e.git_commits_json
                     FROM episodes e
                     WHERE e.episode_id = ?1 AND e.deleted_at IS NULL
                       AND NOT EXISTS (SELECT 1 FROM forgotten_episodes f WHERE f.episode_id = e.episode_id)",
                    params![ep_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(|e| CoreError::Internal(e.to_string()))?;
            let Some((ep_level, ep_commits)) = row else {
                continue;
            };
            if episode_supports_item_scope(&bot_id, &scope, canonical.as_deref(), ep_commits.as_deref()) {
                if ep_level == "verified" {
                    has_verified = true;
                } else if ep_level == "pitfall" {
                    has_pitfall = true;
                }
                live.push(ep_id.clone());
            }
        }
        live.sort();
        live.dedup();
        let next_level = if verified_level != "verified" || has_verified {
            verified_level.clone()
        } else if kind == "pitfall" || has_pitfall {
            "pitfall".to_string()
        } else {
            "unverified".to_string()
        };
        let next_status = if !refs.is_empty() && live.is_empty() {
            "forgotten".to_string()
        } else {
            status.clone()
        };
        let next_ev_json = serde_json::to_string(&live).map_err(|e| CoreError::Internal(e.to_string()))?;
        if next_level != verified_level || next_status != status || next_ev_json != ev_json {
            tx.execute(
                "UPDATE memory_items
                 SET verified_level = ?1, status = ?2, evidence_episodes_json = ?3, updated_at = ?4
                 WHERE item_id = ?5",
                params![next_level, next_status, next_ev_json, now_i64, item_id],
            )
            .map_err(|e| CoreError::Internal(format!("Update dependent memory item: {e}")))?;
            affected.push((scope, bot_id));
        }
    }
    Ok(affected)
}

fn episode_supports_item_scope(
    item_bot_id: &str,
    item_scope: &str,
    item_canonical: Option<&str>,
    ep_commits_json: Option<&str>,
) -> bool {
    match parse_episode_scope_from_commits(ep_commits_json) {
        None => item_bot_id == "main" && item_scope == "bot_private" && item_canonical.is_none(),
        Some((ep_bot, ep_scope, ep_canonical)) => {
            if item_scope == "repo_shared" {
                ep_scope == "repo_shared" && item_canonical == ep_canonical.as_deref()
            } else {
                (ep_scope == "repo_shared" || item_bot_id == ep_bot)
                    && (item_canonical == ep_canonical.as_deref() || item_scope == "user_global")
            }
        }
    }
}

fn episode_scope_source(commits_json: Option<&str>) -> Option<String> {
    let raw = commits_json?;
    let arr: Vec<Value> = serde_json::from_str(raw).ok()?;
    let first = arr.first()?.as_str()?;
    let body = first.strip_prefix(crate::memory::EPISODE_SCOPE_PREFIX)?;
    let obj: Value = serde_json::from_str(body).ok()?;
    obj.get("source").and_then(Value::as_str).map(ToOwned::to_owned)
}

fn read_rollback_journal(conn: &Connection) -> CoreResult<Option<RollbackJournal>> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT meta_json FROM reflection_cursors WHERE cursor_key = ?1",
            params![ROLLBACK_KEY],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| CoreError::Internal(format!("Read rollback journal: {e}")))?;
    let Some(raw) = raw else {
        return Ok(None);
    };
    let journal: RollbackJournal = serde_json::from_str(&raw)
        .map_err(|e| CoreError::Internal(format!("Parse rollback journal: {e}")))?;
    Ok(Some(journal))
}

fn write_rollback_journal_in(tx: &Transaction<'_>, journal: &RollbackJournal) -> CoreResult<()> {
    let meta = serde_json::to_string(journal).map_err(|e| CoreError::Internal(e.to_string()))?;
    tx.execute(
        "INSERT INTO reflection_cursors(cursor_key, last_run_at, meta_json) VALUES (?1, ?2, ?3)
         ON CONFLICT(cursor_key) DO UPDATE SET last_run_at = excluded.last_run_at, meta_json = excluded.meta_json",
        params![ROLLBACK_KEY, now_ms() as i64, meta],
    )
    .map_err(|e| CoreError::Internal(format!("Write rollback journal: {e}")))?;
    Ok(())
}

fn revert_in_progress(root: &Path) -> bool {
    root.join(".git").join("REVERT_HEAD").exists() || root.join(".git").join("sequencer").exists()
}

fn abort_rollback(
    db: &DbHandle,
    git: &MemoryGit<'_>,
    journal: &RollbackJournal,
) -> CoreResult<()> {
    if revert_in_progress(git.root) {
        git.run(&["revert", "--abort"], false, None)?;
    }
    if git.head()?.as_deref() != Some(journal.pre_head.as_str()) {
        return Err(CoreError::Conflict {
            code: "memory_head_moved",
            message: "Memory HEAD moved while aborting rollback".into(),
        });
    }
    if !journal.paths.is_empty() {
        let mut diff_args: Vec<&str> = vec!["diff", "--no-renames", "--name-only", "-z", &journal.pre_head, "--"];
        for p in &journal.paths {
            diff_args.push(p.as_str());
        }
        let changed = git.paths(&diff_args)?;
        if !changed.is_empty() {
            let source_flag = format!("--source={}", journal.pre_head);
            let mut restore_args: Vec<&str> = vec!["restore", &source_flag, "--staged", "--worktree", "--"];
            for p in &changed {
                restore_args.push(p.as_str());
            }
            git.run(&restore_args, false, None)?;
        }
    }
    db.with_conn(|conn| {
        let tx = conn.transaction().map_err(|e| CoreError::Internal(e.to_string()))?;
        let mut aborted = journal.clone();
        aborted.status = "aborted".to_string();
        write_rollback_journal_in(&tx, &aborted)?;
        tx.commit().map_err(|e| CoreError::Internal(e.to_string()))?;
        Ok(())
    })
}

fn reconcile_rollback(db: &DbHandle, git: &MemoryGit<'_>, secrets: &[String]) -> CoreResult<()> {
    let journal = db.with_conn(|conn| read_rollback_journal(conn))?;
    let Some(journal) = journal.filter(|j| j.status == "pending") else {
        return Ok(());
    };
    if Path::new(&journal.root) != git.root {
        return Err(CoreError::Conflict {
            code: "memory_rollback_conflict",
            message: "Pending memory rollback belongs to another repository".into(),
        });
    }
    ensure_memory_repo(git, false)?;
    let head = git.head()?;
    if head.as_deref() == Some(journal.pre_head.as_str()) {
        return abort_rollback(db, git, &journal);
    }
    let Some(head_sha) = head else {
        return Err(CoreError::Conflict {
            code: "memory_rollback_conflict",
            message: "Memory HEAD missing during pending rollback".into(),
        });
    };
    if !is_publication_commit(git, &head_sha, Some(&journal.expected_revert_parent), &journal.id)? {
        return Err(CoreError::Conflict {
            code: "memory_rollback_conflict",
            message: "Memory HEAD does not match the pending rollback".into(),
        });
    }
    let _ = complete_rollback(db, git, secrets, &journal, &head_sha)?;
    Ok(())
}

fn publish_memory_write_tx<T, F>(
    db: &DbHandle,
    git: &MemoryGit<'_>,
    subject: &str,
    prepare: F,
) -> CoreResult<PublishOutcome<T>>
where
    F: FnOnce(&Transaction<'_>) -> CoreResult<PublishPlan<T>>,
{
    publish_memory_write_tx_inner(db, git, subject, true, prepare)
}

fn publish_memory_write_tx_inner<T, F>(
    db: &DbHandle,
    git: &MemoryGit<'_>,
    subject: &str,
    check_pending_rollback: bool,
    prepare: F,
) -> CoreResult<PublishOutcome<T>>
where
    F: FnOnce(&Transaction<'_>) -> CoreResult<PublishPlan<T>>,
{
    let db_identity = db.database_identity();
    let (value, commit, retained) = db.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| CoreError::Internal(format!("Begin memory publish tx: {e}")))?;
        if check_pending_rollback {
            assert_no_pending_rollback_in(&tx)?;
        }
        let plan = prepare(&tx)?;
        let (commit, retained) = if plan.edits.is_empty() {
            (None, None)
        } else {
            let commit =
                write_memory_commit_in(&tx, git, &db_identity, subject, &plan.edits)?;
            let retained = publish_memory_views_in(&tx, git)?;
            (Some(commit), Some(retained))
        };
        tx.commit()
            .map_err(|e| CoreError::Internal(format!("Commit memory publish tx: {e}")))?;
        Ok((plan.value, commit, retained))
    })?;
    if let Some(ref keep) = retained {
        prune_published_views(git, keep);
    }
    Ok(PublishOutcome { value, commit })
}

pub(crate) fn with_recovered_memory<T, F>(
    db: &DbHandle,
    memory_dir: &Path,
    secrets: &[String],
    work: F,
) -> CoreResult<T>
where
    F: FnOnce(&MemoryGit<'_>) -> CoreResult<T>,
{
    let lock = MemoryDirLock::acquire(memory_dir, secrets)?;
    let git = lock.git(secrets);
    reconcile_memory_write(db, &git)?;
    reconcile_rollback(db, &git, secrets)?;
    work(&git)
}

pub(crate) fn publish_with_lock<T, F>(
    db: &DbHandle,
    memory_dir: &Path,
    secrets: &[String],
    subject: &str,
    prepare: F,
) -> CoreResult<PublishOutcome<T>>
where
    F: FnOnce(&MemoryGit<'_>, &Transaction<'_>) -> CoreResult<PublishPlan<T>>,
{
    with_recovered_memory(db, memory_dir, secrets, |git| {
        publish_memory_write_tx(db, git, subject, |tx| prepare(git, tx))
    })
}

fn compile_episode_edits_in(
    tx: &Transaction<'_>,
    git: &MemoryGit<'_>,
    edits: Vec<MemoryFileEdit>,
) -> CoreResult<Vec<MemoryFileEdit>> {
    let compiled = checked_compiler_edits_in(tx, git)?;
    if compiled.is_empty() {
        return Ok(edits);
    }
    let compiled_paths: HashSet<&str> = compiled.iter().map(|e| e.path.as_str()).collect();
    let mut merged: Vec<MemoryFileEdit> = edits
        .into_iter()
        .filter(|e| !compiled_paths.contains(e.path.as_str()))
        .collect();
    for edit in compiled {
        let before = read_memory_file(git.root, &edit.path)?;
        merged.push(MemoryFileEdit {
            path: edit.path,
            before,
            after: edit.after,
        });
    }
    Ok(merged)
}

pub fn distill_episode(
    db: &DbHandle,
    memory_dir: &Path,
    secrets: &[String],
    input: EpisodeInput,
) -> CoreResult<EpisodeRow> {
    let row = clean_episode(secrets, input)?;
    let subject = format!("memory: distill {}", row.episode_id);
    let outcome = publish_with_lock(db, memory_dir, secrets, &subject, |git, tx| {
        let previous = load_episode_in(tx, &row.episode_id)?;
        let before_scope = previous
            .as_ref()
            .and_then(|p| parse_episode_scope_from_commits(p.git_commits_json.as_deref()));
        let before_src = previous
            .as_ref()
            .and_then(|p| episode_scope_source(p.git_commits_json.as_deref()));
        let after_scope = parse_episode_scope_from_commits(row.git_commits_json.as_deref());
        let after_src = episode_scope_source(row.git_commits_json.as_deref());

        let narrows = match (&before_scope, &after_scope) {
            (Some((b_bot, _, _)), Some((a_bot, a_sc, a_can))) => {
                b_bot == a_bot && before_src == after_src && a_sc == "bot_private" && a_can.is_none()
            }
            _ => false,
        };
        if previous.is_some() && !narrows && (before_scope != after_scope || before_src != after_src)
        {
            return Err(CoreError::Conflict {
                code: "episode_scope_immutable",
                message: "Episode scope is immutable".into(),
            });
        }
        if let Some(ref prev) = previous
            && episode_rows_equal(prev, &row)
        {
            return Ok(PublishPlan {
                value: row.clone(),
                edits: Vec::new(),
            });
        }
        let forgotten: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM forgotten_episodes WHERE episode_id = ?1",
                params![row.episode_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        if forgotten.is_some() {
            return Err(CoreError::Conflict {
                code: "episode_forgotten",
                message: "Episode was forgotten".into(),
            });
        }
        let withdraw = previous
            .as_ref()
            .is_some_and(|p| episode_body_signature(p) != episode_body_signature(&row));
        let edits = plan_episode_files(git.root, &row.episode_id, previous.as_ref(), Some(&row))?;
        save_episode_in(tx, &row)?;
        let affected = if previous.is_some() {
            let mut ids = BTreeSet::new();
            ids.insert(row.episode_id.clone());
            refresh_episode_dependents_in(tx, &ids, withdraw, &HashSet::new(), now_ms() as i64)?
        } else {
            Vec::new()
        };
        if narrows && let Some((b_bot, b_scope, _)) = before_scope {
            if b_scope == "repo_shared" {
                let mut bump = vec![(b_scope, b_bot)];
                bump.extend(affected.clone());
                bump_memory_epoch_in(tx, &bump)?;
            } else if !affected.is_empty() {
                bump_memory_epoch_in(tx, &affected)?;
            }
        } else if !affected.is_empty() {
            bump_memory_epoch_in(tx, &affected)?;
        }
        let final_edits = if affected.is_empty() {
            edits
        } else {
            compile_episode_edits_in(tx, git, edits)?
        };
        Ok(PublishPlan {
            value: row.clone(),
            edits: final_edits,
        })
    })?;
    Ok(outcome.value)
}

pub fn forget_episode(
    db: &DbHandle,
    memory_dir: &Path,
    secrets: &[String],
    episode_id: &str,
) -> CoreResult<bool> {
    if !is_valid_episode_id(episode_id) {
        return Err(CoreError::InvalidInput(format!(
            "Invalid episode_id: {episode_id}"
        )));
    }
    let subject = format!("memory: forget {episode_id}");
    let outcome = publish_with_lock(db, memory_dir, secrets, &subject, |git, tx| {
        let Some(previous) = load_episode_in(tx, episode_id)? else {
            return Ok(PublishPlan {
                value: false,
                edits: Vec::new(),
            });
        };
        let edits = plan_episode_files(git.root, episode_id, Some(&previous), None)?;
        tx.execute("DELETE FROM episodes WHERE episode_id = ?1", params![episode_id])
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        tx.execute(
            "DELETE FROM ingest_records WHERE episode_id = ?1",
            params![episode_id],
        )
        .map_err(|e| CoreError::Internal(e.to_string()))?;
        tx.execute(
            "DELETE FROM episodes_fts WHERE episode_id = ?1",
            params![episode_id],
        )
        .map_err(|e| CoreError::Internal(e.to_string()))?;
        tx.execute(
            "INSERT OR IGNORE INTO forgotten_episodes(episode_id) VALUES (?1)",
            params![episode_id],
        )
        .map_err(|e| CoreError::Internal(e.to_string()))?;

        let scope = parse_episode_scope_from_commits(previous.git_commits_json.as_deref());
        let mut ids = BTreeSet::new();
        ids.insert(episode_id.to_string());
        let mut affected =
            refresh_episode_dependents_in(tx, &ids, false, &HashSet::new(), now_ms() as i64)?;
        if let Some((bot, sc, _)) = scope {
            affected.push((sc, bot));
            bump_memory_epoch_in(tx, &affected)?;
        } else {
            tx.execute(
                "UPDATE chats SET frozen_memory_epoch = frozen_memory_epoch + 1",
                [],
            )
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        }
        let final_edits = if affected.is_empty() {
            edits
        } else {
            compile_episode_edits_in(tx, git, edits)?
        };
        Ok(PublishPlan {
            value: true,
            edits: final_edits,
        })
    })?;
    Ok(outcome.value)
}

fn parse_memory_subject_id(subject: &str) -> Option<&str> {
    let rest = subject
        .strip_prefix("memory: distill ")
        .or_else(|| subject.strip_prefix("memory: forget "))?;
    is_valid_episode_id(rest).then_some(rest)
}

fn store_memory_item_in(tx: &Transaction<'_>, row: &MemoryItemRow) -> CoreResult<()> {
    if (row.scope == "repo_shared" && row.canonical_repo_id.is_none())
        || (row.scope == "user_global"
            && (row.kind != "preference"
                || row.canonical_repo_id.is_some()
                || row.repo_slug.is_some()))
    {
        return Err(CoreError::InvalidInput("Invalid memory scope".into()));
    }
    tx.execute(
        "INSERT INTO memory_items(
            item_id, bot_id, scope, canonical_repo_id, repo_slug, kind, title, content_md,
            verified_level, status, supersedes_id, evidence_episodes_json, linked_files_json,
            pinned, recall_count, helpful_score, last_recalled_at, created_at, updated_at
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19)
         ON CONFLICT(item_id) DO UPDATE SET
            repo_slug = excluded.repo_slug,
            title = excluded.title,
            content_md = excluded.content_md,
            verified_level = excluded.verified_level,
            status = excluded.status,
            supersedes_id = excluded.supersedes_id,
            evidence_episodes_json = excluded.evidence_episodes_json,
            linked_files_json = excluded.linked_files_json,
            pinned = excluded.pinned,
            recall_count = excluded.recall_count,
            helpful_score = excluded.helpful_score,
            last_recalled_at = excluded.last_recalled_at,
            updated_at = excluded.updated_at",
        params![
            row.item_id,
            row.bot_id,
            row.scope,
            row.canonical_repo_id,
            row.repo_slug,
            row.kind,
            row.title,
            row.content_md,
            row.verified_level,
            row.status,
            row.supersedes_id,
            row.evidence_episodes_json,
            row.linked_files_json,
            row.pinned,
            row.recall_count,
            row.helpful_score,
            row.last_recalled_at,
            row.created_at,
            row.updated_at
        ],
    )
    .map_err(|e| CoreError::Internal(format!("Store memory item {}: {e}", row.item_id)))?;
    Ok(())
}

fn restore_memory_projection_in(
    tx: &Transaction<'_>,
    git: &MemoryGit<'_>,
    secrets: &[String],
    source: Vec<MemoryFileEdit>,
) -> CoreResult<(Vec<MemoryFileEdit>, u64)> {
    let mut by_path: BTreeMap<String, MemoryFileEdit> =
        source.into_iter().map(|e| (e.path.clone(), e)).collect();

    let ep_paths: Vec<String> = by_path
        .keys()
        .filter(|p| p.starts_with("episodes/"))
        .cloned()
        .collect();
    let mut episode_ids = BTreeSet::new();
    let mut old_scopes = Vec::new();
    let mut new_episodes = Vec::new();
    let mut restored_ep_ids = HashSet::new();

    for path in &ep_paths {
        let Some(id) = path.rsplit('/').next().and_then(|f| f.strip_suffix(".md")) else {
            continue;
        };
        episode_ids.insert(id.to_string());
        if let Some(old) = load_episode_in(tx, id)? {
            old_scopes.push(parse_episode_scope_from_commits(
                old.git_commits_json.as_deref(),
            ));
        }
        let after = by_path.get(path).and_then(|e| e.after.clone());
        if let Some(doc) = after {
            let row = read_episode_document(secrets, &doc)?
                .ok_or_else(|| CoreError::InvalidInput("Missing episode metadata header".into()))?;
            if &row.md_path != path {
                return Err(CoreError::InvalidInput(
                    "Episode document ID does not match its path".into(),
                ));
            }
            let normalized = episode_document(&row)?;
            if normalized != doc
                && let Some(entry) = by_path.get_mut(path)
            {
                entry.after = Some(normalized);
            }
            restored_ep_ids.insert(row.episode_id.clone());
            new_episodes.push(row);
        }
    }

    for id in &episode_ids {
        if restored_ep_ids.contains(id) {
            tx.execute(
                "DELETE FROM forgotten_episodes WHERE episode_id = ?1",
                params![id],
            )
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        } else {
            tx.execute("DELETE FROM episodes WHERE episode_id = ?1", params![id])
                .map_err(|e| CoreError::Internal(e.to_string()))?;
        }
    }
    for row in &new_episodes {
        save_episode_in(tx, row)?;
    }

    let item_paths: Vec<String> = by_path
        .keys()
        .filter(|p| p.starts_with("items/") && p.ends_with(".json"))
        .cloned()
        .collect();
    tx.execute_batch("PRAGMA defer_foreign_keys = ON")
        .map_err(|e| CoreError::Internal(e.to_string()))?;
    let mut restored_items = HashSet::new();
    let mut item_scopes = Vec::new();
    for path in &item_paths {
        let id = &path[6..path.len() - 5];
        let after = by_path.get(path).and_then(|e| e.after.clone());
        let Some(raw) = after else {
            tx.execute("DELETE FROM memory_items WHERE item_id = ?1", params![id])
                .map_err(|e| CoreError::Internal(e.to_string()))?;
            continue;
        };
        let mut item: MemoryItemRow = serde_json::from_str(&raw)
            .map_err(|e| CoreError::InvalidInput(format!("Invalid memory item JSON: {e}")))?;
        if item.item_id != id {
            return Err(CoreError::InvalidInput(
                "Memory document ID does not match its path".into(),
            ));
        }
        item.title = redact_text(&item.title, secrets).chars().take(256).collect();
        item.content_md = redact_text(&item.content_md, secrets)
            .chars()
            .take(8000)
            .collect();
        let prev_stats: Option<(i64, Option<i64>)> = tx
            .query_row(
                "SELECT recall_count, last_recalled_at FROM memory_items WHERE item_id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        if let Some((rc, lr)) = prev_stats {
            item.recall_count = rc;
            item.last_recalled_at = lr;
        }
        store_memory_item_in(tx, &item)?;
        let normalized = memory_item_document(&item)?;
        if normalized != raw
            && let Some(entry) = by_path.get_mut(path)
        {
            entry.after = Some(normalized);
        }
        item_scopes.push((item.scope.clone(), item.bot_id.clone()));
        restored_items.insert(item.item_id);
    }

    for (path, entry) in &mut by_path {
        if path.ends_with(".md")
            && !path.starts_with("episodes/")
            && let Some(ref text) = entry.after
        {
            let cleaned = redact_text(text, secrets);
            if &cleaned != text {
                entry.after = Some(cleaned);
            }
        }
    }

    let dependents = refresh_episode_dependents_in(
        tx,
        &episode_ids,
        true,
        &restored_items,
        now_ms() as i64,
    )?;

    let mut shared = old_scopes.iter().any(Option::is_none)
        || new_episodes
            .iter()
            .any(|e| parse_episode_scope_from_commits(e.git_commits_json.as_deref()).is_none())
        || by_path
            .keys()
            .any(|p| p == "USER.md" || p == "MEMORY.md" || p.starts_with("knowledge/"));
    let mut bump = item_scopes;
    bump.extend(dependents.clone());
    for sc in old_scopes.into_iter().flatten() {
        if sc.1 != "bot_private" {
            shared = true;
        }
        bump.push((sc.1, sc.0));
    }
    for ep in &new_episodes {
        if let Some((b, s, _)) = parse_episode_scope_from_commits(ep.git_commits_json.as_deref())
        {
            if s != "bot_private" {
                shared = true;
            }
            bump.push((s, b));
        }
    }
    let refreshed_chats = if shared {
        tx.execute(
            "UPDATE chats SET frozen_memory_epoch = frozen_memory_epoch + 1",
            [],
        )
        .map_err(|e| CoreError::Internal(e.to_string()))? as u64
    } else if !bump.is_empty() {
        let bots: BTreeSet<&str> = bump.iter().map(|(_, b)| b.as_str()).collect();
        let mut total = 0u64;
        for bot in bots {
            total += tx
                .execute(
                    "UPDATE chats SET frozen_memory_epoch = frozen_memory_epoch + 1 WHERE bot_id = ?1",
                    params![bot],
                )
                .map_err(|e| CoreError::Internal(e.to_string()))? as u64;
        }
        total
    } else {
        0
    };

    let files = if !dependents.is_empty() || (!episode_ids.is_empty() && !item_paths.is_empty()) {
        compile_episode_edits_in(tx, git, by_path.into_values().collect())?
    } else {
        by_path.into_values().collect()
    };
    Ok((files, refreshed_chats))
}

pub fn undo_last_memory_commit(
    db: &DbHandle,
    memory_dir: &Path,
    secrets: &[String],
) -> CoreResult<Option<String>> {
    if !memory_dir.exists() {
        return Ok(None);
    }
    with_recovered_memory(db, memory_dir, secrets, |git| {
        if !git.root.join(".git").exists() {
            return Ok(None);
        }
        ensure_memory_repo(git, false)?;
        let subject = git
            .run(&["log", "-1", "--format=%s"], true, None)?
            .unwrap_or_default();
        let Some(id) = parse_memory_subject_id(subject.trim()).map(ToOwned::to_owned) else {
            return Ok(None);
        };
        let parent = git
            .run(&["rev-parse", "--verify", "HEAD^"], true, None)?
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let paths = git.paths(&[
            "diff-tree",
            "--root",
            "--no-commit-id",
            "-r",
            "-z",
            "--name-only",
            "HEAD",
        ])?;
        let mut targets = Vec::new();
        for path in paths {
            let before = read_memory_file(git.root, &path)?;
            let committed = git.run(&["show", &format!("HEAD:{path}")], true, None)?;
            if before != committed {
                return Err(CoreError::Conflict {
                    code: "dirty_memory_worktree",
                    message: format!("Memory files have uncommitted edits: {path}"),
                });
            }
            let after = match parent.as_deref() {
                Some(p) => git.run(&["show", &format!("{p}:{path}")], true, None)?,
                None => None,
            };
            targets.push(MemoryFileEdit {
                path,
                before,
                after,
            });
        }
        let undo_subject = format!("memory: undo {id}");
        let outcome = publish_memory_write_tx(db, git, &undo_subject, |tx| {
            let (files, _) = restore_memory_projection_in(tx, git, secrets, targets)?;
            let changed = files.into_iter().filter(|e| e.before != e.after).collect();
            Ok(PublishPlan {
                value: (),
                edits: changed,
            })
        })?;
        Ok(outcome.commit.or(Some(id)))
    })
}

fn only_published_ignore_changed(git: &MemoryGit<'_>) -> CoreResult<bool> {
    let diff = git
        .run(&["diff", "--", ".gitignore"], true, None)?
        .unwrap_or_default();
    let changed: Vec<&str> = diff
        .lines()
        .filter(|l| {
            (l.starts_with('+') || l.starts_with('-'))
                && !l.starts_with("+++")
                && !l.starts_with("---")
        })
        .collect();
    Ok(!changed.is_empty()
        && changed
            .iter()
            .all(|l| l.starts_with('+') && l[1..].trim() == ".published/"))
}

fn complete_rollback(
    db: &DbHandle,
    git: &MemoryGit<'_>,
    secrets: &[String],
    journal: &RollbackJournal,
    commit: &str,
) -> CoreResult<Value> {
    let applied = git.paths(&[
        "diff",
        "--no-renames",
        "--name-only",
        "-z",
        &journal.pre_head,
        commit,
    ])?;
    if applied.iter().any(|p| !journal.paths.contains(p)) {
        return Err(CoreError::Internal(
            "Revert modified unsupported files".into(),
        ));
    }
    let mut source = Vec::new();
    for path in applied {
        let before = read_memory_file(git.root, &path)?;
        let after = git.run(&["show", &format!("{commit}:{path}")], true, None)?;
        source.push(MemoryFileEdit {
            path,
            before,
            after,
        });
    }
    let outcome = publish_memory_write_tx_inner(db, git, "memory: redact restored files", false, |tx| {
        let (files, refreshed_chats) = restore_memory_projection_in(tx, git, secrets, source)?;
        let mut done = journal.clone();
        done.status = "complete".to_string();
        done.revert_commit = Some(commit.to_string());
        done.refreshed_chats = Some(refreshed_chats);
        write_rollback_journal_in(tx, &done)?;
        let changed = files.into_iter().filter(|e| e.before != e.after).collect();
        Ok(PublishPlan {
            value: refreshed_chats,
            edits: changed,
        })
    })?;
    Ok(json!({
        "commit": outcome.commit.unwrap_or_else(|| commit.to_string()),
        "reverted": journal.target_commit,
        "refreshed_chats": outcome.value,
    }))
}

pub fn rollback_memory_commit(
    db: &DbHandle,
    memory_dir: &Path,
    secrets: &[String],
    commit: &str,
) -> CoreResult<Value> {
    let sha = commit.trim();
    if !(7..=64).contains(&sha.len()) || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(CoreError::InvalidInput(format!("Invalid commit SHA: {sha}")));
    }
    with_recovered_memory(db, memory_dir, secrets, |git| {
        ensure_memory_repo(git, false)?;
        let before = git.head()?.ok_or_else(|| {
            CoreError::InvalidInput("Memory repository has no commits".into())
        })?;
        let target = git
            .run(&["rev-parse", "--verify", &format!("{sha}^{{commit}}")], false, None)?
            .map(|s| s.trim().to_string())
            .filter(|s| is_commit_id(s))
            .ok_or_else(|| CoreError::NotFound(format!("Commit not found: {sha}")))?;
        git.run(&["merge-base", "--is-ancestor", &target, "HEAD"], false, None)?;
        let paths = git.paths(&[
            "diff-tree",
            "--root",
            "--no-commit-id",
            "--no-renames",
            "-r",
            "-z",
            "--name-only",
            &target,
        ])?;
        if paths.is_empty() || paths.iter().any(|p| !is_publishable_path(p)) {
            return Err(CoreError::InvalidInput(
                "Commit does not contain supported memory changes".into(),
            ));
        }
        if revert_in_progress(git.root)
            || ["CHERRY_PICK_HEAD", "MERGE_HEAD", "rebase-apply", "rebase-merge"]
                .iter()
                .any(|n| git.root.join(".git").join(n).exists())
        {
            return Err(CoreError::Conflict {
                code: "git_operation_in_progress",
                message: "Memory Git operation already in progress".into(),
            });
        }
        let dirty = git.paths(&["status", "--porcelain=v1", "-z", "--untracked-files=no"])?;
        if dirty
            .iter()
            .any(|p| p != " M .gitignore" || !only_published_ignore_changed(git).unwrap_or(false))
        {
            return Err(CoreError::Conflict {
                code: "dirty_memory_worktree",
                message: "Memory Git worktree and index must be clean before rollback".into(),
            });
        }
        for path in &paths {
            let disk = read_memory_file(git.root, path)?;
            let head_blob = git.run(&["show", &format!("HEAD:{path}")], true, None)?;
            if disk != head_blob {
                return Err(CoreError::Conflict {
                    code: "dirty_memory_worktree",
                    message: format!("Memory file has uncommitted edits: {path}"),
                });
            }
        }

        ensure_published_baseline(db, git)?;
        let journal = RollbackJournal {
            id: Uuid::new_v4().to_string(),
            root: git.root.display().to_string(),
            target_commit: target.clone(),
            pre_head: before.clone(),
            expected_revert_parent: before.clone(),
            paths,
            status: "pending".to_string(),
            revert_commit: None,
            refreshed_chats: None,
        };
        db.with_conn(|conn| {
            let tx = conn.transaction().map_err(|e| CoreError::Internal(e.to_string()))?;
            write_rollback_journal_in(&tx, &journal)?;
            tx.commit().map_err(|e| CoreError::Internal(e.to_string()))?;
            Ok(())
        })?;

        let revert_result = (|| -> CoreResult<Value> {
            git.run(&["revert", "--no-commit", &target], false, None)?;
            let trailer = publication_trailer(&journal.id);
            let msg = format!("Revert {target}");
            git.run(&["commit", "-q", "-m", &msg, "-m", &trailer], false, None)?;
            let head = git
                .head()?
                .ok_or_else(|| CoreError::Internal("Rollback produced no HEAD".into()))?;
            complete_rollback(db, git, secrets, &journal, &head)
        })();

        if revert_result.is_err() {
            let still_pending = db
                .with_conn(|conn| read_rollback_journal(conn))
                .ok()
                .flatten()
                .is_some_and(|j| j.status == "pending");
            if still_pending {
                if let Ok(Some(head)) = git.head()
                    && is_publication_commit(git, &head, Some(&before), &journal.id).unwrap_or(false)
                {
                    let _ = git.run(&["reset", "--keep", &before], false, None);
                }
                let _ = abort_rollback(db, git, &journal);
            }
        }
        revert_result
    })
}

fn normalized_reflection_text(text: &str) -> String {
    text.chars()
        .filter(|c| !matches!(*c as u32, 0x200B..=0x200F | 0x202A..=0x202E | 0x2060..=0x206F | 0xFEFF))
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn mentions_protected_target(text: &str) -> bool {
    let lower: String = normalized_reflection_text(text)
        .to_ascii_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    lower.contains("soul.md") || lower.contains("routing.toml")
}

fn reflection_fingerprint(bot_id: &str, canonical_repo_id: Option<&str>, body: &str) -> String {
    let mut hasher = Sha256::new();
    let payload = json!([
        bot_id,
        canonical_repo_id,
        "workflow",
        normalized_reflection_text(body).to_lowercase()
    ])
    .to_string();
    hasher.update(payload.as_bytes());
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn escape_md_angle(text: &str) -> String {
    text.replace('<', "&lt;").replace('>', "&gt;")
}

fn verified_weight(level: &str) -> f64 {
    match level {
        "verified" => 1.5,
        "pitfall" => 1.3,
        _ => 0.5,
    }
}

fn same_title(a: &str, b: &str) -> bool {
    let norm = |s: &str| {
        s.to_lowercase()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };
    norm(a) == norm(b)
}

fn parse_execution_record(commits_json: Option<&str>) -> Option<Value> {
    let arr: Vec<Value> = serde_json::from_str(commits_json?).ok()?;
    for entry in arr {
        if let Some(s) = entry.as_str()
            && let Some(body) = s.strip_prefix(EXECUTION_PREFIX)
            && let Ok(val) = serde_json::from_str::<Value>(body)
        {
            return Some(val);
        }
    }
    None
}

fn is_valid_linked_path(path: &str) -> bool {
    if path.is_empty() || path.len() > 1024 {
        return false;
    }
    if path.as_bytes().get(1) == Some(&b':')
        || path
            .chars()
            .any(|c| c == '\\' || c.is_control())
    {
        return false;
    }
    path.split('/').all(|part| {
        !part.is_empty() && part != "." && part != ".." && !part.eq_ignore_ascii_case(".git")
    })
}

#[allow(clippy::too_many_arguments, clippy::type_complexity)]
fn upsert_reflection_memory_item_in(
    tx: &Transaction<'_>,
    bot_id: &str,
    scope: &str,
    canonical_repo_id: Option<&str>,
    repo_slug: Option<&str>,
    kind: &str,
    title: &str,
    content_md: &str,
    evidence_episode: &str,
    linked_files: &[Value],
    now_i64: i64,
) -> CoreResult<bool> {
    let mut stmt = tx
        .prepare(
            "SELECT item_id, title, content_md, verified_level, status, supersedes_id,
                    evidence_episodes_json, linked_files_json, pinned, recall_count,
                    helpful_score, last_recalled_at, created_at
             FROM memory_items
             WHERE scope = ?1 AND canonical_repo_id IS ?2 AND kind = ?3
               AND (scope <> 'bot_private' OR bot_id = ?4)
               AND status IN ('active', 'stale')
             ORDER BY updated_at DESC, item_id",
        )
        .map_err(|e| CoreError::Internal(e.to_string()))?;
    let candidates: Vec<(
        String,
        String,
        String,
        String,
        String,
        Option<String>,
        String,
        String,
        i64,
        i64,
        f64,
        Option<i64>,
        i64,
    )> = stmt
        .query_map(params![scope, canonical_repo_id, kind, bot_id], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
                r.get(8)?,
                r.get(9)?,
                r.get(10)?,
                r.get(11)?,
                r.get(12)?,
            ))
        })
        .map_err(|e| CoreError::Internal(e.to_string()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| CoreError::Internal(e.to_string()))?;
    drop(stmt);

    let prior = candidates.into_iter().find(|c| same_title(&c.1, title));
    let incoming_weight = verified_weight("verified");
    if let Some(ref p) = prior {
        let changed = p.2 != content_md;
        if changed && incoming_weight < verified_weight(&p.3) {
            return Ok(false);
        }
        let mut evidence: BTreeSet<String> = if changed {
            BTreeSet::new()
        } else {
            serde_json::from_str::<Vec<String>>(&p.6)
                .unwrap_or_default()
                .into_iter()
                .collect()
        };
        evidence.insert(evidence_episode.to_string());
        let ev_json = serde_json::to_string(&evidence.into_iter().collect::<Vec<_>>())
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        let mut link_map: BTreeMap<String, Value> = if changed {
            BTreeMap::new()
        } else {
            serde_json::from_str::<Vec<Value>>(&p.7)
                .unwrap_or_default()
                .into_iter()
                .filter_map(|v| {
                    let key = v.get("path").and_then(Value::as_str).map(ToOwned::to_owned)?;
                    Some((key, v))
                })
                .collect()
        };
        for f in linked_files {
            if let Some(k) = f.get("path").and_then(Value::as_str) {
                link_map.insert(k.to_string(), f.clone());
            }
        }
        let links_json = serde_json::to_string(&link_map.into_values().collect::<Vec<_>>())
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        if !changed && ev_json == p.6 && links_json == p.7 {
            return Ok(false);
        }
        if changed {
            tx.execute(
                "UPDATE memory_items SET status = 'superseded', updated_at = ?1 WHERE item_id = ?2",
                params![now_i64, p.0],
            )
            .map_err(|e| CoreError::Internal(e.to_string()))?;
            let new_row = MemoryItemRow {
                item_id: format!("mem-{}", Uuid::new_v4()),
                bot_id: bot_id.to_string(),
                scope: scope.to_string(),
                canonical_repo_id: canonical_repo_id.map(ToOwned::to_owned),
                repo_slug: repo_slug.map(ToOwned::to_owned),
                kind: kind.to_string(),
                title: title.to_string(),
                content_md: content_md.to_string(),
                verified_level: "verified".to_string(),
                pinned: p.8,
                status: "active".to_string(),
                supersedes_id: Some(p.0.clone()),
                evidence_episodes_json: ev_json,
                linked_files_json: links_json,
                recall_count: 0,
                helpful_score: 0.0,
                last_recalled_at: None,
                created_at: now_i64,
                updated_at: now_i64,
            };
            store_memory_item_in(tx, &new_row)?;
        } else {
            tx.execute(
                "UPDATE memory_items
                 SET verified_level = 'verified', evidence_episodes_json = ?1,
                     linked_files_json = ?2, updated_at = ?3
                 WHERE item_id = ?4",
                params![ev_json, links_json, now_i64, p.0],
            )
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        }
        return Ok(true);
    }

    let ev_json = serde_json::to_string(&vec![evidence_episode])
        .map_err(|e| CoreError::Internal(e.to_string()))?;
    let links_json = serde_json::to_string(linked_files)
        .map_err(|e| CoreError::Internal(e.to_string()))?;
    let new_row = MemoryItemRow {
        item_id: format!("mem-{}", Uuid::new_v4()),
        bot_id: bot_id.to_string(),
        scope: scope.to_string(),
        canonical_repo_id: canonical_repo_id.map(ToOwned::to_owned),
        repo_slug: repo_slug.map(ToOwned::to_owned),
        kind: kind.to_string(),
        title: title.to_string(),
        content_md: content_md.to_string(),
        verified_level: "verified".to_string(),
        pinned: 0,
        status: "active".to_string(),
        supersedes_id: None,
        evidence_episodes_json: ev_json,
        linked_files_json: links_json,
        recall_count: 0,
        helpful_score: 0.0,
        last_recalled_at: None,
        created_at: now_i64,
        updated_at: now_i64,
    };
    store_memory_item_in(tx, &new_row)?;
    Ok(true)
}

fn read_cursor_rowid(tx: &Transaction<'_>, key: &str) -> CoreResult<i64> {
    tx.query_row(
        "SELECT last_rowid FROM reflection_cursors WHERE cursor_key = ?1",
        params![key],
        |r| r.get(0),
    )
    .optional()
    .map_err(|e| CoreError::Internal(e.to_string()))
    .map(|o| o.unwrap_or(0))
}

fn advance_cursor_in(tx: &Transaction<'_>, key: &str, from: i64, through: i64, now_i64: i64) -> CoreResult<()> {
    if through == from {
        return Ok(());
    }
    tx.execute(
        "INSERT INTO reflection_cursors(cursor_key, last_rowid, last_run_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(cursor_key) DO UPDATE SET last_rowid = excluded.last_rowid, last_run_at = excluded.last_run_at",
        params![key, through, now_i64],
    )
    .map_err(|e| CoreError::Internal(e.to_string()))?;
    Ok(())
}

fn count_event_in(tx: &Transaction<'_>, key: &str, now_i64: i64) -> CoreResult<()> {
    tx.execute(
        "INSERT INTO reflection_cursors(cursor_key, last_rowid, last_run_at) VALUES (?1, 1, ?2)
         ON CONFLICT(cursor_key) DO UPDATE SET last_rowid = last_rowid + 1, last_run_at = excluded.last_run_at",
        params![key, now_i64],
    )
    .map_err(|e| CoreError::Internal(e.to_string()))?;
    Ok(())
}

fn ensure_ledger_initialized_in(tx: &Transaction<'_>, now_i64: i64) -> CoreResult<()> {
    let exists: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM reflection_cursors WHERE cursor_key = ?1",
            params![LEDGER_INIT_KEY],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| CoreError::Internal(e.to_string()))?;
    if exists.is_some() {
        return Ok(());
    }
    tx.execute(
        "INSERT INTO reflection_cursors(cursor_key, last_run_at) VALUES (?1, ?2)",
        params![LEDGER_INIT_KEY, now_i64],
    )
    .map_err(|e| CoreError::Internal(e.to_string()))?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn record_proposal_in(
    tx: &Transaction<'_>,
    bot_id: &str,
    canonical_repo_id: Option<&str>,
    repo_slug: Option<&str>,
    summary: &str,
    source_episodes: Vec<String>,
    correction_id: Option<&str>,
    source_chat_id: Option<&str>,
    source_turn_id: Option<&str>,
    now_i64: i64,
    remaining: i64,
) -> CoreResult<&'static str> {
    let fp = reflection_fingerprint(bot_id, canonical_repo_id, summary);
    let ledger_key = format!("reflection_proposal:{fp}");
    let state: Option<String> = tx
        .query_row(
            "SELECT json_extract(meta_json, '$.state') FROM reflection_cursors WHERE cursor_key = ?1",
            params![ledger_key],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| CoreError::Internal(e.to_string()))?
        .flatten();
    let cooling: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM evolution_rejections WHERE fingerprint = ?1 AND cooldown_until > ?2",
            params![fp, now_i64],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| CoreError::Internal(e.to_string()))?;
    if cooling.is_some() || state.as_deref().is_some_and(|s| s != "rejected") {
        return Ok("skipped");
    }
    if remaining <= 0 {
        return Ok("limited");
    }
    let chat_id = if bot_id == "main" {
        "default".to_string()
    } else {
        format!("{bot_id}:home")
    };
    tx.execute(
        "INSERT OR IGNORE INTO chats(chat_id, bot_id, channel, created_at, updated_at)
         VALUES (?1, ?2, 'herdr_local', ?3, ?3)",
        params![chat_id, bot_id, now_i64],
    )
    .map_err(|e| CoreError::Internal(e.to_string()))?;
    let item_id = format!("reflection-{}", Uuid::new_v4());
    let mut payload = json!({
        "source": "reflection",
        "fingerprint": fp,
        "bot_id": bot_id,
        "canonical_repo_id": canonical_repo_id,
        "repo_slug": repo_slug,
        "summary": summary,
        "source_episodes": source_episodes,
        "proposal_id": item_id,
        "target": "workflow memory",
        "diff": format!("+ {}", escape_md_angle(summary)),
    });
    if let Some(obj) = payload.as_object_mut() {
        if let Some(c) = correction_id {
            obj.insert("correction_id".into(), Value::String(c.to_string()));
        }
        if let Some(c) = source_chat_id {
            obj.insert("source_chat_id".into(), Value::String(c.to_string()));
        }
        if let Some(t) = source_turn_id {
            obj.insert("source_turn_id".into(), Value::String(t.to_string()));
        }
    }
    let title: String = format!(
        "工作流规则提案 · {}",
        summary.chars().take(96).collect::<String>()
    );
    tx.execute(
        "INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, mail_state, created_at, updated_at)
         VALUES (?1, ?2, 'skill_proposal', 'needs_you', ?3, ?4, 'owed', ?5, ?5)",
        params![item_id, chat_id, title, payload.to_string(), now_i64],
    )
    .map_err(|e| CoreError::Internal(e.to_string()))?;
    let ledger_meta = json!({ "item_id": item_id, "state": "pending" }).to_string();
    tx.execute(
        "INSERT INTO reflection_cursors(cursor_key, last_run_at, meta_json) VALUES (?1, ?2, ?3)
         ON CONFLICT(cursor_key) DO UPDATE SET last_run_at = excluded.last_run_at, meta_json = excluded.meta_json",
        params![ledger_key, now_i64, ledger_meta],
    )
    .map_err(|e| CoreError::Internal(e.to_string()))?;
    let daily_key = format!("reflection_daily_proposals:{}", now_i64 - (now_i64 % DAY_MS));
    count_event_in(tx, &daily_key, now_i64)?;
    Ok("queued")
}

fn bot_scope_map(config_dir: &Path) -> HashMap<String, RepositoryScope> {
    let mut out = HashMap::new();
    for desc in list_bots(config_dir) {
        let mut known = Vec::new();
        if let Ok(settings) = read_bot_settings(&desc.bot_dir) {
            for sp in settings.spaces.values() {
                if let Some(ref cwd) = sp.cwd {
                    known.push((PathBuf::from(cwd), sp.repo.clone()));
                }
            }
        }
        out.insert(
            desc.bot_id.clone(),
            RepositoryScope::new(desc.allowed_repos.as_deref(), &known),
        );
    }
    out
}

pub fn run_reflection(
    db: &DbHandle,
    config_dir: &Path,
    memory_dir: &Path,
    bot_id: &str,
    secrets: &[String],
) -> CoreResult<Value> {
    if !is_valid_bot_id(bot_id) {
        return Err(CoreError::InvalidInput(format!("Invalid bot_id: {bot_id}")));
    }
    let scopes = bot_scope_map(config_dir);
    let now_i64 = now_ms() as i64;
    let batch_size: i64 = 50;
    let daily_cap: i64 = 2;

    let run_tx = |tx: &Transaction<'_>| -> CoreResult<(bool, Value)> {
        ensure_ledger_initialized_in(tx, now_i64)?;
        let rejections: i64 = tx
            .query_row(
                "DELETE FROM reflection_cursors WHERE cursor_key = ?1 RETURNING last_rowid",
                params![REJECTION_COUNTER],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| CoreError::Internal(e.to_string()))?
            .unwrap_or(0);

        let ep_from = read_cursor_rowid(tx, "episodes")?;
        let mut ep_stmt = tx
            .prepare(
                "SELECT rowid, episode_id, repo_slug, verified_level, git_commits_json, user_corrections_json
                 FROM episodes WHERE rowid > ?1 AND deleted_at IS NULL ORDER BY rowid LIMIT ?2",
            )
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        #[allow(clippy::type_complexity)]
        let episodes: Vec<(i64, String, Option<String>, String, Option<String>, Option<String>)> =
            ep_stmt
                .query_map(params![ep_from, batch_size], |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                    ))
                })
                .map_err(|e| CoreError::Internal(e.to_string()))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| CoreError::Internal(e.to_string()))?;
        drop(ep_stmt);

        let mut memory_changes: usize = 0;
        let mut changes_by_bot: BTreeMap<String, usize> = BTreeMap::new();
        for (_, ep_id, repo_slug, verified_level, commits_json, _) in &episodes {
            if verified_level != "verified" {
                continue;
            }
            let Some((ep_bot, ep_scope, ep_can)) =
                parse_episode_scope_from_commits(commits_json.as_deref())
            else {
                continue;
            };
            if episode_scope_source(commits_json.as_deref()).as_deref() != Some("transcript") {
                continue;
            }
            if let Some(sc) = scopes.get(&ep_bot)
                && let Some(ref cid) = ep_can
                && !sc.permits(cid)
            {
                continue;
            }
            let Some(exec) = parse_execution_record(commits_json.as_deref()) else {
                continue;
            };
            let trusted = exec.get("trustedRepoId").and_then(Value::as_str);
            if ep_scope == "repo_shared" && trusted != ep_can.as_deref() {
                continue;
            }
            let slug = repo_slug.as_deref().filter(|s| is_valid_bot_id(s));
            if let Some(obs) = exec.get("observations").and_then(Value::as_array) {
                for o in obs {
                    let repo_id = o.get("repoId").and_then(Value::as_str);
                    if ep_scope == "repo_shared" && repo_id != ep_can.as_deref() {
                        continue;
                    }
                    let Some(cmd) = o.get("command").and_then(Value::as_str) else {
                        continue;
                    };
                    let Some(output) = o.get("output").and_then(Value::as_str) else {
                        continue;
                    };
                    let title = format!("Observed environment: {cmd}");
                    let content = format!(
                        "Observed output of `{}`: `{}`.",
                        escape_md_angle(cmd).replace('`', "'"),
                        escape_md_angle(output).replace('`', "'")
                    );
                    if upsert_reflection_memory_item_in(
                        tx,
                        &ep_bot,
                        &ep_scope,
                        ep_can.as_deref(),
                        slug,
                        "decision",
                        &title,
                        &content,
                        ep_id,
                        &[],
                        now_i64,
                    )? {
                        memory_changes += 1;
                        *changes_by_bot.entry(ep_bot.clone()).or_insert(0) += 1;
                    }
                }
            }
            if let Some(fixes) = exec.get("fixes").and_then(Value::as_array) {
                for f in fixes {
                    let repo_id = f.get("repoId").and_then(Value::as_str);
                    if ep_scope == "repo_shared" && repo_id != ep_can.as_deref() {
                        continue;
                    }
                    let Some(cmd) = f.get("command").and_then(Value::as_str) else {
                        continue;
                    };
                    let failed = f.get("failed").and_then(Value::as_i64).unwrap_or(1);
                    let files: Vec<String> = f
                        .get("files")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(Value::as_str)
                                .filter(|p| is_valid_linked_path(p))
                                .map(ToOwned::to_owned)
                                .collect()
                        })
                        .unwrap_or_default();
                    if files.is_empty()
                        || mentions_protected_target(cmd)
                        || files.iter().any(|p| mentions_protected_target(p))
                    {
                        continue;
                    }
                    let title = format!(
                        "Observed recovery: {}",
                        cmd.chars().take(200).collect::<String>()
                    );
                    let cited_files = files
                        .iter()
                        .map(|p| format!("`{}`", escape_md_angle(p).replace('`', "'")))
                        .collect::<Vec<_>>()
                        .join(", ");
                    let content = format!(
                        "`{}` exited {failed} before edits to {}. The same command subsequently exited 0.",
                        escape_md_angle(cmd).replace('`', "'"),
                        cited_files.chars().take(6500).collect::<String>()
                    );
                    let links: Vec<Value> = files
                        .iter()
                        .map(|p| json!({ "path": p }))
                        .collect();
                    if upsert_reflection_memory_item_in(
                        tx,
                        &ep_bot,
                        &ep_scope,
                        ep_can.as_deref(),
                        slug,
                        "pitfall",
                        &title,
                        &content,
                        ep_id,
                        &links,
                        now_i64,
                    )? {
                        memory_changes += 1;
                        *changes_by_bot.entry(ep_bot.clone()).or_insert(0) += 1;
                    }
                }
            }
        }
        let ep_through = episodes.last().map(|r| r.0).unwrap_or(ep_from);
        advance_cursor_in(tx, "episodes", ep_from, ep_through, now_i64)?;

        let daily_key = format!("reflection_daily_proposals:{}", now_i64 - (now_i64 % DAY_MS));
        let used = read_cursor_rowid(tx, &daily_key)?;
        let mut proposals: i64 = 0;

        let corr_from = read_cursor_rowid(tx, "corrections")?;
        let mut corr_stmt = tx
            .prepare(
                "SELECT r.rowid, r.correction_id, r.chat_id, r.turn_id, r.quoted_text, r.note, c.bot_id, c.scope_repo
                 FROM chat_corrections r LEFT JOIN chats c USING(chat_id)
                 WHERE r.rowid > ?1 ORDER BY r.rowid LIMIT ?2",
            )
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        #[allow(clippy::type_complexity)]
        let corr_rows: Vec<(
            i64,
            String,
            String,
            Option<String>,
            String,
            Option<String>,
            Option<String>,
            Option<String>,
        )> = corr_stmt
            .query_map(params![corr_from, batch_size], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                ))
            })
            .map_err(|e| CoreError::Internal(e.to_string()))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        drop(corr_stmt);
        let mut corr_through = corr_from;
        let mut corrections_count: usize = 0;
        for (rowid, corr_id, chat_id, turn_id, quoted, note, row_bot, scope_repo) in corr_rows {
            let bot = row_bot.as_deref().unwrap_or("");
            if !is_valid_bot_id(bot) || !is_valid_episode_id(&corr_id) {
                corr_through = rowid;
                corrections_count += 1;
                continue;
            }
            let repo_id = if let Some(sr) = scope_repo.as_deref() {
                if let Some(sc) = scopes.get(bot) {
                    sc.resolve(Some(sr))
                } else if is_canonical_repo_id(sr) {
                    Some(sr.to_string())
                } else {
                    None
                }
            } else {
                None
            };
            if scope_repo.is_some() && repo_id.is_none() {
                corr_through = rowid;
                corrections_count += 1;
                continue;
            }
            let slug = scope_repo
                .as_deref()
                .filter(|s| is_valid_bot_id(s) && !is_canonical_repo_id(s));
            let raw = note
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&quoted);
            if !mentions_protected_target(raw) {
                let summary: String = normalized_reflection_text(&redact_text(raw, secrets))
                    .chars()
                    .take(1500)
                    .collect();
                if !summary.is_empty() {
                    let res = record_proposal_in(
                        tx,
                        bot,
                        repo_id.as_deref(),
                        slug,
                        &summary,
                        Vec::new(),
                        Some(&corr_id),
                        Some(&chat_id),
                        turn_id.as_deref(),
                        now_i64,
                        daily_cap - used - proposals,
                    )?;
                    if res == "limited" {
                        break;
                    }
                    if res == "queued" {
                        proposals += 1;
                    }
                }
            }
            corr_through = rowid;
            corrections_count += 1;
        }
        advance_cursor_in(tx, "corrections", corr_from, corr_through, now_i64)?;

        let ep_prop_from = read_cursor_rowid(tx, "episode_proposals")?;
        let mut prop_stmt = tx
            .prepare(
                "SELECT rowid, episode_id, repo_slug, git_commits_json, user_corrections_json
                 FROM episodes WHERE rowid > ?1 AND deleted_at IS NULL ORDER BY rowid LIMIT ?2",
            )
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        #[allow(clippy::type_complexity)]
        let prop_eps: Vec<(i64, String, Option<String>, Option<String>, Option<String>)> = prop_stmt
            .query_map(params![ep_prop_from, batch_size], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })
            .map_err(|e| CoreError::Internal(e.to_string()))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        drop(prop_stmt);
        let mut ep_prop_through = ep_prop_from;
        for (rowid, ep_id, repo_slug, commits_json, corr_json) in prop_eps {
            if let Some((ep_bot, _, ep_can)) =
                parse_episode_scope_from_commits(commits_json.as_deref())
                && episode_scope_source(commits_json.as_deref()).as_deref() == Some("transcript")
                && is_valid_episode_id(&ep_id)
                && scopes
                    .get(&ep_bot)
                    .is_none_or(|sc| ep_can.as_deref().is_none_or(|c| sc.permits(c)))
            {
                let corrs = parse_string_list(corr_json.as_deref());
                if let Some(raw) = corrs
                    .iter()
                    .find(|c| !c.trim().is_empty() && !mentions_protected_target(c))
                {
                    let summary: String = normalized_reflection_text(&redact_text(raw, secrets))
                        .chars()
                        .take(1500)
                        .collect();
                    if !summary.is_empty() {
                        let slug = repo_slug.as_deref().filter(|s| is_valid_bot_id(s));
                        let res = record_proposal_in(
                            tx,
                            &ep_bot,
                            ep_can.as_deref(),
                            slug,
                            &summary,
                            vec![ep_id],
                            None,
                            None,
                            None,
                            now_i64,
                            daily_cap - used - proposals,
                        )?;
                        if res == "limited" {
                            break;
                        }
                        if res == "queued" {
                            proposals += 1;
                        }
                    }
                }
            }
            ep_prop_through = rowid;
        }
        advance_cursor_in(tx, "episode_proposals", ep_prop_from, ep_prop_through, now_i64)?;

        let report = json!({
            "episodes": episodes.len(),
            "corrections": corrections_count,
            "rejections": rejections,
            "memory_changes": memory_changes,
            "memory_changes_by_bot": changes_by_bot
                .into_iter()
                .map(|(b, count)| json!({ "bot_id": b, "count": count }))
                .collect::<Vec<_>>(),
            "proposals": proposals,
        });
        Ok((memory_changes > 0, report))
    };

    if !memory_dir.exists() {
        let mut needs_repo = false;
        let maybe_report = db.with_conn(|conn| {
            let tx = conn
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(|e| CoreError::Internal(e.to_string()))?;
            if read_rollback_journal(&tx)?.is_some_and(|j| j.status == "pending") {
                needs_repo = true;
                return Ok(None);
            }
            let (dirty, report) = run_tx(&tx)?;
            if dirty {
                needs_repo = true;
                return Ok(None);
            }
            tx.commit().map_err(|e| CoreError::Internal(e.to_string()))?;
            Ok(Some(report))
        })?;
        if !needs_repo
            && let Some(mut report) = maybe_report
        {
            report["commit"] = Value::Null;
            return Ok(report);
        }
    }

    let outcome = publish_with_lock(
        db,
        memory_dir,
        secrets,
        "memory: reflect on verified execution",
        |git, tx| {
            let (dirty, report) = run_tx(tx)?;
            let edits = if dirty {
                let affected = reconcile_item_evidence_in(tx, now_i64)?;
                if !affected.is_empty() {
                    bump_memory_epoch_in(tx, &affected)?;
                }
                checked_compiler_edits_in(tx, git)?
            } else {
                Vec::new()
            };
            Ok(PublishPlan {
                value: report,
                edits,
            })
        },
    )?;
    let mut report = outcome.value;
    report["commit"] = outcome
        .commit
        .map(Value::String)
        .unwrap_or(Value::Null);
    Ok(report)
}

fn git_read_only(repo_dir: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new("git");
    for (k, _) in std::env::vars_os() {
        if k.to_string_lossy().starts_with("GIT_") {
            cmd.env_remove(k);
        }
    }
    let out = cmd
        .args(["--no-optional-locks", "--literal-pathspecs", "-C"])
        .arg(repo_dir)
        .args(["-c", "core.fsmonitor=false"])
        .args(args)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim_end().to_string())
}

fn linked_file_changed(repo_dir: &Path, rel_path: &str, expected_blob: Option<&str>, since_ms: i64) -> bool {
    if !is_valid_linked_path(rel_path) {
        return false;
    }
    let full = repo_dir.join(rel_path);
    let Ok(meta) = fs::symlink_metadata(&full) else {
        return true;
    };
    if !meta.is_file() {
        return true;
    }
    let (Ok(real_root), Ok(real_file)) = (fs::canonicalize(repo_dir), fs::canonicalize(&full)) else {
        return false;
    };
    if !real_file.starts_with(&real_root) {
        return false;
    }
    let current_blob = git_read_only(repo_dir, &["hash-object", "--no-filters", "--", rel_path]);
    if current_blob.is_none() || expected_blob.is_some() {
        return current_blob.as_deref() != expected_blob;
    }
    let revised = git_read_only(repo_dir, &["log", "-1", "--format=%ct", "--", rel_path])
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    let dirty = git_read_only(repo_dir, &["status", "--porcelain", "--", rel_path])
        .is_some_and(|s| !s.is_empty());
    revised > since_ms / 1000 || dirty
}

pub fn run_memory_gc(
    db: &DbHandle,
    config_dir: &Path,
    memory_dir: &Path,
    secrets: &[String],
) -> CoreResult<Value> {
    let mut repos: HashMap<String, PathBuf> = HashMap::new();
    for desc in list_bots(config_dir) {
        if let Some(allowed) = desc.allowed_repos {
            for p in allowed {
                if let Some(cid) = try_canonical_repo_id(&p) {
                    repos.entry(cid).or_insert(p);
                }
            }
        }
        if let Ok(settings) = read_bot_settings(&desc.bot_dir) {
            for sp in settings.spaces.values() {
                if let Some(ref cwd) = sp.cwd {
                    let p = PathBuf::from(cwd);
                    if let Some(cid) = try_canonical_repo_id(&p) {
                        repos.entry(cid).or_insert(p);
                    }
                }
            }
        }
    }
    let now_i64 = now_ms() as i64;
    let cutoff = now_i64 - 90 * DAY_MS;

    let outcome = publish_with_lock(
        db,
        memory_dir,
        secrets,
        "memory: archive or mark stale entries",
        |git, tx| {
            let mut stmt = tx
                .prepare(
                    "SELECT item_id, bot_id, scope, canonical_repo_id, linked_files_json, updated_at
                     FROM memory_items
                     WHERE status = 'active' AND canonical_repo_id IS NOT NULL
                       AND linked_files_json <> '[]'
                     ORDER BY item_id",
                )
                .map_err(|e| CoreError::Internal(e.to_string()))?;
            let active_rows: Vec<(String, String, String, String, String, i64)> = stmt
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
                .map_err(|e| CoreError::Internal(e.to_string()))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| CoreError::Internal(e.to_string()))?;
            drop(stmt);

            let mut stale = Vec::new();
            let mut affected = Vec::new();
            for (item_id, bot_id, scope, can_id, links_json, updated_at) in active_rows {
                let Some(repo_dir) = repos.get(&can_id) else {
                    continue;
                };
                let links: Vec<Value> = serde_json::from_str(&links_json).unwrap_or_default();
                let changed = links.iter().any(|entry| {
                    let path = entry.get("path").and_then(Value::as_str).unwrap_or("");
                    let blob = entry.get("blob").and_then(Value::as_str);
                    linked_file_changed(repo_dir, path, blob, updated_at)
                });
                if changed
                    && tx
                        .execute(
                            "UPDATE memory_items SET status = 'stale', updated_at = ?1
                             WHERE item_id = ?2 AND status = 'active'",
                            params![now_i64, item_id],
                        )
                        .map_err(|e| CoreError::Internal(e.to_string()))?
                        > 0
                {
                    stale.push(item_id);
                    affected.push((scope, bot_id));
                }
            }

            let mut arch_stmt = tx
                .prepare(
                    "UPDATE memory_items SET status = 'archived', updated_at = ?1
                     WHERE status IN ('active', 'stale') AND pinned = 0
                       AND kind NOT IN ('arch_invariant', 'preference') AND helpful_score <= 0
                       AND max(updated_at, coalesce(last_recalled_at, 0)) <= ?2
                     RETURNING item_id, scope, bot_id",
                )
                .map_err(|e| CoreError::Internal(e.to_string()))?;
            let arch_rows: Vec<(String, String, String)> = arch_stmt
                .query_map(params![now_i64, cutoff], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })
                .map_err(|e| CoreError::Internal(e.to_string()))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| CoreError::Internal(e.to_string()))?;
            drop(arch_stmt);

            let mut archived: Vec<String> = arch_rows
                .into_iter()
                .map(|(id, sc, bot)| {
                    affected.push((sc, bot));
                    id
                })
                .collect();
            archived.sort();

            let edits = if !affected.is_empty() {
                bump_memory_epoch_in(tx, &affected)?;
                let ev_affected = reconcile_item_evidence_in(tx, now_i64)?;
                if !ev_affected.is_empty() {
                    bump_memory_epoch_in(tx, &ev_affected)?;
                }
                checked_compiler_edits_in(tx, git)?
            } else {
                Vec::new()
            };

            Ok(PublishPlan {
                value: (archived, stale),
                edits,
            })
        },
    )?;

    Ok(json!({
        "archived": outcome.value.0,
        "stale": outcome.value.1,
        "commit": outcome.commit,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_episode(id: &str, created_at: u64, summary: &str) -> EpisodeInput {
        EpisodeInput {
            episode_id: id.to_string(),
            host_id: "host-a".to_string(),
            space_id: Some("sp1".to_string()),
            repo_slug: Some("demo-repo".to_string()),
            harness: "claude".to_string(),
            title: "Fix retry bug".to_string(),
            goal: "Prevent flaky retry".to_string(),
            summary_md: summary.to_string(),
            pitfalls_md: Some("Never sleep in tests".to_string()),
            verified_level: "verified".to_string(),
            user_corrections: vec!["Use deterministic clock".to_string()],
            git_commits: vec![crate::memory::episode_scope_record(
                "main",
                "bot_private",
                None,
                "lesson",
            )],
            created_at,
        }
    }

    #[test]
    fn distill_forget_and_undo_episode_round_trip_with_secret_redaction() {
        let root = std::env::temp_dir().join(format!("herdr-memops-{}", Uuid::new_v4()));
        let memory_dir = root.join("memory");
        let db = DbHandle::open_in_memory().unwrap();
        let secrets = vec!["super-secret-token-123".to_string()];

        let row = distill_episode(
            &db,
            &memory_dir,
            &secrets,
            sample_episode(
                "ep_1",
                1_700_000_000_000,
                "Fixed with key super-secret-token-123",
            ),
        )
        .unwrap();
        assert!(!row.summary_md.contains("super-secret-token-123"));
        assert!(row.summary_md.contains("[REDACTED]"));
        let md_path = memory_dir.join(&row.md_path);
        assert!(md_path.is_file());
        let doc = fs::read_to_string(&md_path).unwrap();
        assert!(!doc.contains("super-secret-token-123"));

        // Scope change must be rejected.
        let mut changed_scope = sample_episode("ep_1", 1_700_000_000_000, "new summary");
        changed_scope.git_commits = vec![crate::memory::episode_scope_record(
            "other",
            "bot_private",
            None,
            "lesson",
        )];
        assert!(distill_episode(&db, &memory_dir, &secrets, changed_scope).is_err());

        // Forget deletes row, removes file, and blocks re-distill.
        assert!(forget_episode(&db, &memory_dir, &secrets, "ep_1").unwrap());
        assert!(!md_path.exists());
        assert!(
            distill_episode(
                &db,
                &memory_dir,
                &secrets,
                sample_episode("ep_1", 1_700_000_000_000, "retry")
            )
            .is_err()
        );

        // Undo restores ep_1.
        let undone = undo_last_memory_commit(&db, &memory_dir, &secrets).unwrap();
        assert!(undone.is_some());
        assert!(md_path.is_file());
        let exists = db
            .with_conn(|conn| Ok(load_episode_in(conn, "ep_1")?.is_some()))
            .unwrap();
        assert!(exists);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rollback_memory_commit_reverts_and_cleans_projection() {
        let root = std::env::temp_dir().join(format!("herdr-rollback-{}", Uuid::new_v4()));
        let memory_dir = root.join("memory");
        let db = DbHandle::open_in_memory().unwrap();
        let secrets = Vec::new();

        let first = distill_episode(
            &db,
            &memory_dir,
            &secrets,
            sample_episode("ep_a", 1_700_000_000_000, "first"),
        )
        .unwrap();
        let second = distill_episode(
            &db,
            &memory_dir,
            &secrets,
            sample_episode("ep_b", 1_700_000_010_000, "second"),
        )
        .unwrap();
        let lock = MemoryDirLock::acquire(&memory_dir, &secrets).unwrap();
        let head = lock.git(&secrets).head().unwrap().unwrap();
        drop(lock);

        let res = rollback_memory_commit(&db, &memory_dir, &secrets, &head).unwrap();
        assert_eq!(res["reverted"], head);
        assert!(memory_dir.join(&first.md_path).is_file());
        assert!(!memory_dir.join(&second.md_path).exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reflection_and_gc_process_episodes_and_archive_old_items() {
        let root = std::env::temp_dir().join(format!("herdr-reflect-{}", Uuid::new_v4()));
        let config_dir = root.join("config");
        let memory_dir = config_dir.join("memory");
        fs::create_dir_all(config_dir.join("bots/main")).unwrap();
        let db = DbHandle::open_in_memory().unwrap();
        let secrets = Vec::new();

        let exec_rec = format!(
            "{EXECUTION_PREFIX}{}",
            json!({
                "trustedRepoId": null,
                "observations": [{ "command": "node -v", "output": "v22", "repoId": null }],
                "fixes": []
            })
        );
        let mut ep = sample_episode("ep_r1", 1_700_000_000_000, "Checked node");
        ep.git_commits = vec![
            crate::memory::episode_scope_record("main", "bot_private", None, "transcript"),
            exec_rec,
        ];
        distill_episode(&db, &memory_dir, &secrets, ep).unwrap();

        let report = run_reflection(&db, &config_dir, &memory_dir, "main", &secrets).unwrap();
        assert_eq!(report["episodes"], 1);
        assert_eq!(report["memory_changes"], 1);
        assert_eq!(report["proposals"], 1);

        // Age the created memory item so GC archives it.
        let old = now_ms() as i64 - 120 * DAY_MS;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE memory_items SET updated_at = ?1, created_at = ?1, last_recalled_at = NULL",
                params![old],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();
        let gc = run_memory_gc(&db, &config_dir, &memory_dir, &secrets).unwrap();
        assert_eq!(gc["archived"].as_array().unwrap().len(), 1);

        let _ = fs::remove_dir_all(&root);
    }
}
