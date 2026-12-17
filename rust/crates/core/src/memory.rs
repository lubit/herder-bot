use std::collections::HashSet;

use herdr_bot_protocol::{MemoryRecallResponse, RecallEpisode, RecallPitfall};
use icu_properties::CodePointMapData;
use icu_properties::props::{GeneralCategory, Script};
use rusqlite::functions::FunctionFlags;
use rusqlite::{Connection, params};

use crate::config::is_valid_bot_id;
use crate::db::{DbHandle, now_ms};
use crate::redact::{hex_encode, redact_text};
use crate::repo_id::{is_canonical_repo_id, nfkc_normalize};
use crate::{CoreError, CoreResult};

const DAY_MS: f64 = 86_400_000.0;
pub const EPISODE_SCOPE_PREFIX: &str = "herdr-bot-scope ";

#[derive(Debug, Clone)]
pub struct MemoryAccess<'a> {
    pub bot_id: &'a str,
    /// `None` means unrestricted (honored only when `bot_id == "main"`).
    /// Non-main bots with `None` are tightened to `Some(&[])`.
    pub allowed_repo_ids: Option<&'a [String]>,
}

#[cfg(test)]
impl<'a> MemoryAccess<'a> {
    pub fn main_unrestricted() -> Self {
        Self {
            bot_id: "main",
            allowed_repo_ids: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct MemorySearchOptions<'a> {
    pub query: &'a str,
    pub repo_slug: Option<&'a str>,
    pub canonical_repo_id: Option<&'a str>,
    pub limit: usize,
    pub only_repo: bool,
    pub pitfalls_only: bool,
}

#[cfg(test)]
pub fn episode_scope_record(
    bot_id: &str,
    scope: &str,
    canonical_repo_id: Option<&str>,
    source: &str,
) -> String {
    let payload = serde_json::json!({
        "bot_id": bot_id,
        "scope": scope,
        "canonical_repo_id": canonical_repo_id,
        "source": source,
    });
    format!("{EPISODE_SCOPE_PREFIX}{payload}")
}

#[cfg(test)]
#[derive(Debug, Clone)]
pub struct EpisodeRow {
    pub episode_id: String,
    pub host_id: String,
    pub space_id: Option<String>,
    pub repo_slug: Option<String>,
    pub harness: String,
    pub title: String,
    pub goal: String,
    pub verified_level: String,
    pub summary_md: String,
    pub pitfalls_md: Option<String>,
    pub user_corrections_json: Option<String>,
    pub git_commits_json: Option<String>,
    pub md_path: String,
    pub deleted_at: Option<u64>,
    pub created_at: u64,
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct MemorySearchHit {
    pub episode_id: String,
    pub memory_item_id: Option<String>,
    pub md_path: String,
    pub repo_slug: Option<String>,
    pub title: String,
    pub verified_level: String,
    pub summary_md: String,
    pub pitfalls_md: Option<String>,
    pub user_corrections: Vec<String>,
    pub score: f64,
    pub created_at: u64,
}

pub fn sanitize_repo_slug(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || trimmed.contains('\0') || trimmed.contains("..") {
        return None;
    }
    Some(trimmed.to_string())
}

fn is_cjk(c: char) -> bool {
    matches!(
        CodePointMapData::<Script>::new().get(c),
        Script::Han | Script::Hiragana | Script::Katakana | Script::Hangul
    )
}

fn is_word_char(c: char) -> bool {
    if is_cjk(c) {
        return false;
    }
    if c.is_alphanumeric() {
        return true;
    }
    matches!(
        CodePointMapData::<GeneralCategory>::new().get(c),
        GeneralCategory::NonspacingMark
            | GeneralCategory::SpacingMark
            | GeneralCategory::EnclosingMark
    )
}

fn is_word_joiner(c: char) -> bool {
    matches!(c, '-' | '_' | '.' | ':' | '/')
}

fn normalize_nfkc_lite_lower(input: &str) -> Vec<char> {
    nfkc_normalize(input).to_lowercase().chars().collect()
}

/// Tokenizes text identically to TS `memoryTokens()` in `src/core/db.ts`.
pub fn memory_tokens(text: &str, for_index: bool) -> Vec<String> {
    let chars = normalize_nfkc_lite_lower(text);
    let mut tokens = Vec::new();
    let mut i = 0;

    while i < chars.len() {
        let c = chars[i];
        if is_cjk(c) {
            let start = i;
            while i < chars.len() && is_cjk(chars[i]) {
                i += 1;
            }
            let slice = &chars[start..i];
            for pair in slice.windows(2) {
                let mut s = String::with_capacity(1 + pair[0].len_utf8() + pair[1].len_utf8());
                s.push('c');
                s.push(pair[0]);
                s.push(pair[1]);
                tokens.push(s);
            }
            if for_index || slice.len() == 1 {
                for &ch in slice {
                    let mut s = String::with_capacity(1 + ch.len_utf8());
                    s.push('c');
                    s.push(ch);
                    tokens.push(s);
                }
            }
            continue;
        }

        if is_word_char(c) {
            let start = i;
            while i < chars.len() && is_word_char(chars[i]) {
                i += 1;
            }
            // Match (?:[-_.:/]+ word+)*
            loop {
                let mut j = i;
                while j < chars.len() && is_word_joiner(chars[j]) {
                    j += 1;
                }
                if j > i && j < chars.len() && is_word_char(chars[j]) {
                    i = j;
                    while i < chars.len() && is_word_char(chars[i]) {
                        i += 1;
                    }
                } else {
                    break;
                }
            }
            // Match (?:\+{1,2}|#)?
            if i < chars.len() {
                if chars[i] == '+' {
                    i += 1;
                    if i < chars.len() && chars[i] == '+' {
                        i += 1;
                    }
                } else if chars[i] == '#' {
                    i += 1;
                }
            }

            let word: String = chars[start..i].iter().collect();
            let has_punct = word
                .chars()
                .any(|ch| matches!(ch, '-' | '_' | '.' | ':' | '/' | '+' | '#'));
            if has_punct {
                tokens.push(format!("p{}", hex_encode(word.as_bytes())));
            } else {
                tokens.push(format!("w{word}"));
            }
            continue;
        }

        i += 1;
    }

    tokens
}

#[cfg(test)]
pub fn save_episode_in(conn: &Connection, row: &EpisodeRow) -> CoreResult<()> {
    conn.execute(
        "INSERT INTO episodes(
            episode_id, host_id, space_id, repo_slug, harness, title, goal, verified_level,
            summary_md, pitfalls_md, user_corrections_json, git_commits_json, md_path, deleted_at, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
         ON CONFLICT(episode_id) DO UPDATE SET
            host_id = excluded.host_id,
            space_id = excluded.space_id,
            repo_slug = excluded.repo_slug,
            harness = excluded.harness,
            title = excluded.title,
            goal = excluded.goal,
            verified_level = excluded.verified_level,
            summary_md = excluded.summary_md,
            pitfalls_md = excluded.pitfalls_md,
            user_corrections_json = excluded.user_corrections_json,
            git_commits_json = excluded.git_commits_json,
            md_path = excluded.md_path,
            deleted_at = excluded.deleted_at,
            created_at = excluded.created_at",
        params![
            row.episode_id,
            row.host_id,
            row.space_id,
            row.repo_slug,
            row.harness,
            row.title,
            row.goal,
            row.verified_level,
            row.summary_md,
            row.pitfalls_md,
            row.user_corrections_json,
            row.git_commits_json,
            row.md_path,
            row.deleted_at.map(|v| v as i64),
            row.created_at as i64,
        ],
    )
    .map_err(|e| CoreError::Internal(format!("save_episode SQLite error: {e}")))?;

    conn.execute(
        "DELETE FROM episodes_fts WHERE episode_id = ?1",
        params![row.episode_id],
    )
    .map_err(|e| CoreError::Internal(format!("episodes_fts delete error: {e}")))?;

    if row.deleted_at.is_some() {
        return Ok(());
    }

    let index_str = |text: Option<&str>| memory_tokens(text.unwrap_or(""), true).join(" ");
    let corrections: Vec<String> = row
        .user_corrections_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Vec<String>>(raw).ok())
        .unwrap_or_default();
    let goal_and_summary = format!("{} {}", row.goal, row.summary_md);

    conn.execute(
        "INSERT INTO episodes_fts(episode_id, repo_slug, title, summary_md, pitfalls_md, user_corrections_text)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            row.episode_id,
            index_str(row.repo_slug.as_deref()),
            index_str(Some(&row.title)),
            index_str(Some(&goal_and_summary)),
            index_str(row.pitfalls_md.as_deref()),
            index_str(Some(&corrections.join(" "))),
        ],
    )
    .map_err(|e| CoreError::Internal(format!("episodes_fts insert error: {e}")))?;

    Ok(())
}

fn parse_corrections(json_raw: Option<String>) -> Vec<String> {
    json_raw
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Vec<String>>(raw).ok())
        .unwrap_or_default()
}

fn verified_level_weight(level: &str) -> f64 {
    match level {
        "verified" => 1.5,
        "pitfall" => 1.3,
        "unverified" => 0.5,
        _ => 1.0,
    }
}

fn effective_repo_ids_json(access: &MemoryAccess<'_>) -> CoreResult<Option<String>> {
    let effective: Option<&[String]> = match access.allowed_repo_ids {
        Some(ids) => Some(ids),
        None if access.bot_id == "main" => None,
        None => Some(&[]),
    };
    match effective {
        None => Ok(None),
        Some(ids) => {
            let mut seen = HashSet::new();
            let mut valid = Vec::new();
            for slug in ids.iter().map(|s| s.trim()).filter(|s| is_canonical_repo_id(s)) {
                if seen.insert(slug) {
                    valid.push(slug);
                }
            }
            serde_json::to_string(&valid)
                .map(Some)
                .map_err(|e| CoreError::Internal(format!("Serialize allowed_repo_ids: {e}")))
        }
    }
}

fn memory_item_md_path(
    item_id: &str,
    bot_id: &str,
    scope: &str,
    canonical_repo_id: Option<&str>,
    status: &str,
) -> String {
    if status != "active" || (scope == "bot_private" && canonical_repo_id.is_some()) {
        return format!("items/{item_id}.json");
    }
    match scope {
        "user_global" => "USER.md".to_string(),
        "repo_shared" => match canonical_repo_id {
            Some(repo) => format!("knowledge/{repo}.md"),
            None => format!("items/{item_id}.json"),
        },
        _ => {
            if bot_id == "main" {
                "MEMORY.md".to_string()
            } else {
                format!("bots/{bot_id}/MEMORY.md")
            }
        }
    }
}

fn score_memory_item_tokens(terms: &[String], title: &str, content_md: &str) -> f64 {
    if terms.is_empty() {
        return 1.0;
    }
    let indexed: HashSet<String> = memory_tokens(&format!("{title} {content_md}"), true)
        .into_iter()
        .collect();
    let mut sum = 0.0;
    for tok in terms {
        if indexed.contains(tok) {
            sum += if tok.starts_with('p') { 6.0 } else { 1.0 };
        }
    }
    sum
}

#[derive(Debug, Clone)]
pub(crate) struct RefreshedItemEvidence {
    pub verified_level: String,
    pub status: String,
    pub evidence_episodes_json: String,
}

fn parse_episode_scope_from_commits(
    git_commits_json: Option<&str>,
) -> Option<(String, String, Option<String>)> {
    let raw = git_commits_json?;
    let arr: Vec<serde_json::Value> = serde_json::from_str(raw).ok()?;
    let first = arr.first()?.as_str()?;
    let body = first.strip_prefix(EPISODE_SCOPE_PREFIX)?;
    let obj: serde_json::Value = serde_json::from_str(body).ok()?;
    let bot_id = obj.get("bot_id")?.as_str()?;
    if !is_valid_bot_id(bot_id) {
        return None;
    }
    let scope = obj.get("scope")?.as_str()?;
    if !matches!(scope, "bot_private" | "repo_shared") {
        return None;
    }
    let source = obj.get("source")?.as_str()?;
    if !matches!(source, "transcript" | "lesson") {
        return None;
    }
    let canonical = match obj.get("canonical_repo_id")? {
        serde_json::Value::String(s) if is_canonical_repo_id(s) => Some(s.clone()),
        serde_json::Value::Null => None,
        _ => return None,
    };
    if scope == "repo_shared" && canonical.is_none() {
        return None;
    }
    Some((bot_id.to_string(), scope.to_string(), canonical))
}

fn episode_supports_item(
    item_bot_id: &str,
    item_scope: &str,
    item_canonical_repo_id: Option<&str>,
    git_commits_json: Option<&str>,
) -> bool {
    let Some((ep_bot_id, ep_scope, ep_canonical)) = parse_episode_scope_from_commits(git_commits_json)
    else {
        return item_bot_id == "main"
            && item_scope == "bot_private"
            && item_canonical_repo_id.is_none();
    };
    if item_scope == "repo_shared" {
        return ep_scope == "repo_shared"
            && item_canonical_repo_id == ep_canonical.as_deref();
    }
    (ep_scope == "repo_shared" || item_bot_id == ep_bot_id)
        && (item_canonical_repo_id == ep_canonical.as_deref() || item_scope == "user_global")
}

pub(crate) struct ItemEvidenceInput<'a> {
    pub bot_id: &'a str,
    pub scope: &'a str,
    pub canonical_repo_id: Option<&'a str>,
    pub kind: &'a str,
    pub verified_level: &'a str,
    pub status: &'a str,
    pub evidence_episodes_json: &'a str,
}

/// Re-verifies a `memory_items` entry against live non-deleted, non-forgotten supporting
/// episodes in SQLite. Mirrors TS `refreshItemEvidence()` in `src/memory/memory-items.ts:77-85`.
pub(crate) fn refresh_item_evidence_in(
    conn: &Connection,
    input: &ItemEvidenceInput<'_>,
) -> CoreResult<RefreshedItemEvidence> {
    let ItemEvidenceInput {
        bot_id,
        scope,
        canonical_repo_id,
        kind,
        verified_level,
        status,
        evidence_episodes_json,
    } = *input;
    let refs: Vec<String> = serde_json::from_str(evidence_episodes_json).unwrap_or_default();
    let has_references = !refs.is_empty();
    if !has_references && verified_level != "verified" {
        return Ok(RefreshedItemEvidence {
            verified_level: verified_level.to_string(),
            status: status.to_string(),
            evidence_episodes_json: evidence_episodes_json.to_string(),
        });
    }

    let live: Vec<(String, String)> = if has_references {
        let mut stmt = conn
            .prepare(
                "SELECT e.episode_id, e.verified_level, e.git_commits_json
                 FROM json_each(?1) AS refs
                 JOIN episodes e ON e.episode_id = refs.value
                 WHERE e.deleted_at IS NULL
                   AND NOT EXISTS (SELECT 1 FROM forgotten_episodes f WHERE f.episode_id = e.episode_id)",
            )
            .map_err(|e| CoreError::Internal(format!("refresh_item_evidence prepare error: {e}")))?;
        let rows = stmt
            .query_map(params![evidence_episodes_json], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(|e| CoreError::Internal(format!("refresh_item_evidence query error: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("refresh_item_evidence row error: {e}")))?;
        rows.into_iter()
            .filter(|(_, _, commits)| {
                episode_supports_item(bot_id, scope, canonical_repo_id, commits.as_deref())
            })
            .map(|(ep_id, lvl, _)| (ep_id, lvl))
            .collect()
    } else {
        Vec::new()
    };

    let next_verified_level = if verified_level != "verified"
        || live.iter().any(|(_, lvl)| lvl == "verified")
    {
        verified_level.to_string()
    } else if kind == "pitfall" || live.iter().any(|(_, lvl)| lvl == "pitfall") {
        "pitfall".to_string()
    } else {
        "unverified".to_string()
    };

    let mut live_ids: Vec<String> = live.into_iter().map(|(id, _)| id).collect();
    live_ids.sort();
    live_ids.dedup();
    let next_status = if has_references && live_ids.is_empty() {
        "forgotten".to_string()
    } else {
        status.to_string()
    };
    let next_ev_json = serde_json::to_string(&live_ids).unwrap_or_else(|_| "[]".to_string());

    Ok(RefreshedItemEvidence {
        verified_level: next_verified_level,
        status: next_status,
        evidence_episodes_json: next_ev_json,
    })
}

fn ensure_pow_function(conn: &Connection) -> CoreResult<()> {
    conn.create_scalar_function(
        "pow",
        2,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| {
            let base: f64 = ctx.get(0)?;
            let exp: f64 = ctx.get(1)?;
            Ok(base.powf(exp))
        },
    )
    .map_err(|e| CoreError::Internal(format!("register sqlite pow() error: {e}")))
}

pub fn search_memory_in(
    conn: &Connection,
    options: &MemorySearchOptions<'_>,
    access: &MemoryAccess<'_>,
    secrets: &[String],
) -> CoreResult<Vec<MemorySearchHit>> {
    search_memory_at_in(conn, options, access, secrets, now_ms())
}

fn search_memory_at_in(
    conn: &Connection,
    options: &MemorySearchOptions<'_>,
    access: &MemoryAccess<'_>,
    secrets: &[String],
    now: u64,
) -> CoreResult<Vec<MemorySearchHit>> {
    if !is_valid_bot_id(access.bot_id) {
        return Err(CoreError::InvalidInput(format!(
            "Invalid bot_id: {}",
            access.bot_id
        )));
    }
    ensure_pow_function(conn)?;
    let limit = options.limit.clamp(1, 50);
    let target_canonical = options
        .canonical_repo_id
        .map(str::trim)
        .filter(|s| is_canonical_repo_id(s));
    let target_slug = options
        .repo_slug
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let repo_ids_json = effective_repo_ids_json(access)?;

    let trimmed_query = options.query.trim();
    let mut unique_tokens = Vec::new();
    if !trimmed_query.is_empty() {
        let mut seen = HashSet::new();
        for tok in memory_tokens(trimmed_query, false) {
            if seen.insert(tok.clone()) {
                unique_tokens.push(tok);
                if unique_tokens.len() >= 64 {
                    break;
                }
            }
        }
        if unique_tokens.is_empty() {
            return Ok(Vec::new());
        }
    }

    let only_repo_flag: i64 = if options.only_repo { 1 } else { 0 };
    let pitfalls_flag: i64 = if options.pitfalls_only { 1 } else { 0 };
    let prefix_len = EPISODE_SCOPE_PREFIX.len();
    let payload_start = prefix_len + 1;

    // Three-layer SQL scope pre-filter applied BEFORE ranking and LIMIT.
    let visible_episodes_cte = format!(
        "WITH episode_scopes AS (
           SELECT e.*,
             CASE
               WHEN json_valid(e.git_commits_json)
                AND typeof(json_extract(e.git_commits_json, '$[0]')) = 'text'
                AND substr(json_extract(e.git_commits_json, '$[0]'), 1, {prefix_len}) = '{EPISODE_SCOPE_PREFIX}'
               THEN 1 ELSE 0
             END AS has_scope_prefix,
             CASE
               WHEN json_valid(e.git_commits_json)
                AND typeof(json_extract(e.git_commits_json, '$[0]')) = 'text'
                AND substr(json_extract(e.git_commits_json, '$[0]'), 1, {prefix_len}) = '{EPISODE_SCOPE_PREFIX}'
                AND json_valid(substr(json_extract(e.git_commits_json, '$[0]'), {payload_start}))
               THEN substr(json_extract(e.git_commits_json, '$[0]'), {payload_start})
             END AS scope_json
           FROM episodes e
         ),
         episode_parsed AS (
           SELECT e.*,
             CASE
               WHEN e.has_scope_prefix = 1 AND e.scope_json IS NULL THEN '__invalid__'
               ELSE json_extract(e.scope_json, '$.scope')
             END AS memory_scope,
             json_extract(e.scope_json, '$.bot_id') AS owner_bot,
             json_extract(e.scope_json, '$.canonical_repo_id') AS canonical
           FROM episode_scopes e
         ),
         visible_episodes AS (
           SELECT * FROM episode_parsed e
           WHERE e.deleted_at IS NULL
             AND (?5 = 0 OR ((?3 IS NULL AND ?4 IS NULL)
               OR ((?3 IS NOT NULL AND e.canonical = ?3) OR (?3 IS NULL AND e.repo_slug = ?4))))
             AND (
               (e.memory_scope = 'bot_private' AND e.owner_bot = ?1
                 AND (e.canonical IS NULL OR (?2 IS NULL OR e.canonical IN (SELECT value FROM json_each(?2)))))
               OR (e.memory_scope = 'repo_shared' AND e.canonical IS NOT NULL
                 AND (?2 IS NULL OR e.canonical IN (SELECT value FROM json_each(?2))))
               OR (e.memory_scope IS NULL AND ?1 = 'main' AND ?2 IS NULL)
             )
             AND (?6 = 0 OR e.verified_level = 'pitfall'
               OR coalesce(e.pitfalls_md, '') <> ''
               OR coalesce(e.user_corrections_json, '[]') <> '[]')
         )"
    );

    let episode_rank_expr = format!(
        "(CASE WHEN ((?3 IS NOT NULL AND e.canonical = ?3) OR (?3 IS NULL AND e.repo_slug = ?4)) THEN 1.6 ELSE 1.0 END) \
         * (CASE e.verified_level WHEN 'verified' THEN 1.5 WHEN 'pitfall' THEN 1.3 ELSE 0.5 END) \
         * pow(2.0, -max(0, ?7 - e.created_at) / {:.1})",
        30.0 * DAY_MS
    );

    let mut episode_params: Vec<rusqlite::types::Value> = vec![
        rusqlite::types::Value::Text(access.bot_id.to_string()),
        match &repo_ids_json {
            Some(j) => rusqlite::types::Value::Text(j.clone()),
            None => rusqlite::types::Value::Null,
        },
        match target_canonical {
            Some(c) => rusqlite::types::Value::Text(c.to_string()),
            None => rusqlite::types::Value::Null,
        },
        match target_slug {
            Some(s) => rusqlite::types::Value::Text(s.to_string()),
            None => rusqlite::types::Value::Null,
        },
        rusqlite::types::Value::Integer(only_repo_flag),
        rusqlite::types::Value::Integer(pitfalls_flag),
        rusqlite::types::Value::Integer(now as i64),
        rusqlite::types::Value::Integer(limit as i64),
    ];

    let episode_sql = if !unique_tokens.is_empty() {
        let quote = |t: &str| format!("\"{}\"", t.replace('"', "\"\""));
        let fts_expr = unique_tokens
            .iter()
            .map(|t| quote(t))
            .collect::<Vec<_>>()
            .join(" OR ");
        episode_params.push(rusqlite::types::Value::Text(fts_expr));

        let exact_tokens: Vec<&str> = unique_tokens
            .iter()
            .filter(|t| t.starts_with('p'))
            .map(String::as_str)
            .collect();
        let mut exact_expr_parts = Vec::with_capacity(exact_tokens.len());
        for (idx, sym) in exact_tokens.iter().enumerate() {
            let bind_idx = 10 + idx;
            exact_expr_parts.push(format!(
                "CASE WHEN instr(' ' || f.title || ' ' || f.summary_md || ' ' || coalesce(f.pitfalls_md, '') || ' ' || f.user_corrections_text || ' ', ' ' || ?{bind_idx} || ' ') > 0 THEN 6.0 ELSE 0.0 END"
            ));
            episode_params.push(rusqlite::types::Value::Text((*sym).to_string()));
        }
        let exact_sum = if exact_expr_parts.is_empty() {
            String::new()
        } else {
            format!(" + {}", exact_expr_parts.join(" + "))
        };

        format!(
            "{visible_episodes_cte}
             SELECT e.episode_id, e.repo_slug, e.title, e.verified_level, e.summary_md,
                    e.pitfalls_md, e.user_corrections_json, e.created_at, e.md_path,
                    (0.1 + min(1.0, max(0.0, -bm25(episodes_fts, 0.0, 0.3, 4.0, 1.0, 2.0, 6.0))){exact_sum})
                      / {}.0 * ({episode_rank_expr}) AS score
             FROM episodes_fts f
             JOIN visible_episodes e USING(episode_id)
             WHERE episodes_fts MATCH ?9
             ORDER BY score DESC, e.created_at DESC, e.episode_id ASC
             LIMIT ?8",
            unique_tokens.len()
        )
    } else {
        format!(
            "{visible_episodes_cte}
             SELECT e.episode_id, e.repo_slug, e.title, e.verified_level, e.summary_md,
                    e.pitfalls_md, e.user_corrections_json, e.created_at, e.md_path,
                    ({episode_rank_expr}) AS score
             FROM visible_episodes e
             ORDER BY score DESC, e.created_at DESC, e.episode_id ASC
             LIMIT ?8"
        )
    };

    let mut ep_stmt = conn
        .prepare(&episode_sql)
        .map_err(|e| CoreError::Internal(format!("search_memory episodes prepare error: {e}")))?;
    let ep_rows = ep_stmt
        .query_map(rusqlite::params_from_iter(episode_params), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, i64>(7)?.max(0) as u64,
                row.get::<_, String>(8)?,
                row.get::<_, f64>(9)?,
            ))
        })
        .map_err(|e| CoreError::Internal(format!("search_memory episodes query error: {e}")))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| CoreError::Internal(format!("search_memory episodes row error: {e}")))?;

    let mut hits: Vec<MemorySearchHit> = ep_rows
        .into_iter()
        .map(
            |(
                episode_id,
                row_repo,
                title,
                verified_level,
                summary_md,
                pitfalls_md,
                corr,
                created_at,
                md_path,
                score,
            )| MemorySearchHit {
                episode_id,
                memory_item_id: None,
                md_path,
                repo_slug: row_repo,
                title: redact_text(&title, secrets),
                verified_level,
                summary_md: redact_text(&summary_md, secrets),
                pitfalls_md: pitfalls_md.map(|p| redact_text(&p, secrets)),
                user_corrections: parse_corrections(corr)
                    .into_iter()
                    .map(|c| redact_text(&c, secrets))
                    .collect(),
                score,
                created_at,
            },
        )
        .collect();

    // Recall active + stale atomic memory_items with SQL-level three-layer scope pre-filter
    // matching TS `src/memory/search.ts:89-93`.
    let item_params: Vec<rusqlite::types::Value> = vec![
        rusqlite::types::Value::Text(access.bot_id.to_string()),
        match &repo_ids_json {
            Some(j) => rusqlite::types::Value::Text(j.clone()),
            None => rusqlite::types::Value::Null,
        },
        match target_canonical {
            Some(c) => rusqlite::types::Value::Text(c.to_string()),
            None => rusqlite::types::Value::Null,
        },
        match target_slug {
            Some(s) => rusqlite::types::Value::Text(s.to_string()),
            None => rusqlite::types::Value::Null,
        },
        rusqlite::types::Value::Integer(only_repo_flag),
        rusqlite::types::Value::Integer(pitfalls_flag),
    ];

    let mut item_stmt = conn
        .prepare(
            "SELECT item_id, bot_id, scope, canonical_repo_id, repo_slug, kind, title,
                    content_md, verified_level, status, pinned, created_at, updated_at,
                    evidence_episodes_json
             FROM memory_items e
             WHERE e.status IN ('active', 'stale')
               AND (
                 (e.scope = 'bot_private' AND e.bot_id = ?1
                   AND (e.canonical_repo_id IS NULL OR (?2 IS NULL OR e.canonical_repo_id IN (SELECT value FROM json_each(?2)))))
                 OR (e.scope = 'repo_shared' AND e.canonical_repo_id IS NOT NULL
                   AND (?2 IS NULL OR e.canonical_repo_id IN (SELECT value FROM json_each(?2))))
                 OR (e.scope = 'user_global' AND e.kind = 'preference')
               )
               AND (
                 e.scope = 'user_global'
                 OR ?5 = 0
                 OR ((?3 IS NULL AND ?4 IS NULL)
                   OR ((?3 IS NOT NULL AND e.canonical_repo_id = ?3) OR (?3 IS NULL AND e.repo_slug = ?4)))
               )
               AND (?6 = 0 OR e.kind = 'pitfall')
             ORDER BY e.pinned DESC,
               CASE e.verified_level WHEN 'verified' THEN 1.5 WHEN 'pitfall' THEN 1.3 ELSE 0.5 END DESC,
               e.updated_at DESC,
               e.item_id ASC",
        )
        .map_err(|e| CoreError::Internal(format!("search_memory items prepare error: {e}")))?;

    struct RawMemoryItemRow {
        item_id: String,
        bot_id: String,
        scope: String,
        canonical_repo_id: Option<String>,
        repo_slug: Option<String>,
        kind: String,
        title: String,
        content_md: String,
        verified_level: String,
        status: String,
        pinned: i64,
        created_at: u64,
        updated_at: u64,
        evidence_episodes_json: String,
    }

    let item_rows: Vec<RawMemoryItemRow> = item_stmt
        .query_map(rusqlite::params_from_iter(item_params), |row| {
            Ok(RawMemoryItemRow {
                item_id: row.get(0)?,
                bot_id: row.get(1)?,
                scope: row.get(2)?,
                canonical_repo_id: row.get(3)?,
                repo_slug: row.get(4)?,
                kind: row.get(5)?,
                title: row.get(6)?,
                content_md: row.get(7)?,
                verified_level: row.get(8)?,
                status: row.get(9)?,
                pinned: row.get(10)?,
                created_at: row.get::<_, i64>(11)?.max(0) as u64,
                updated_at: row.get::<_, i64>(12)?.max(0) as u64,
                evidence_episodes_json: row.get(13)?,
            })
        })
        .map_err(|e| CoreError::Internal(format!("search_memory items query error: {e}")))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| CoreError::Internal(format!("search_memory items row error: {e}")))?;

    for row in item_rows {
        let refreshed = refresh_item_evidence_in(
            conn,
            &ItemEvidenceInput {
                bot_id: &row.bot_id,
                scope: &row.scope,
                canonical_repo_id: row.canonical_repo_id.as_deref(),
                kind: &row.kind,
                verified_level: &row.verified_level,
                status: &row.status,
                evidence_episodes_json: &row.evidence_episodes_json,
            },
        )?;
        if refreshed.status == "forgotten" {
            continue;
        }
        let verified_level = refreshed.verified_level;
        let status = refreshed.status;

        let matched = score_memory_item_tokens(&unique_tokens, &row.title, &row.content_md);
        if !unique_tokens.is_empty() && matched == 0.0 {
            continue;
        }
        let long_lived =
            row.pinned == 1 || matches!(row.kind.as_str(), "arch_invariant" | "preference");
        let decay = if long_lived {
            1.0
        } else {
            let half_life = if row.kind == "pitfall" {
                30.0 * DAY_MS
            } else {
                90.0 * DAY_MS
            };
            2.0_f64.powf(-(now.saturating_sub(row.updated_at) as f64) / half_life)
        };
        let local = match (target_canonical, target_slug) {
            (Some(c), _) => row.canonical_repo_id.as_deref() == Some(c),
            (None, Some(s)) => row.repo_slug.as_deref() == Some(s),
            (None, None) => false,
        };
        let match_ratio = if unique_tokens.is_empty() {
            1.0
        } else {
            matched / (unique_tokens.len() as f64)
        };
        let stale_factor = if status == "stale" { 0.25 } else { 1.0 };
        let score = match_ratio
            * (if local { 1.6 } else { 1.0 })
            * decay
            * verified_level_weight(&verified_level)
            * stale_factor;
        let md_path = memory_item_md_path(
            &row.item_id,
            &row.bot_id,
            &row.scope,
            row.canonical_repo_id.as_deref(),
            &status,
        );
        let clean_content = redact_text(&row.content_md, secrets);
        let pitfalls_md = (row.kind == "pitfall").then(|| clean_content.clone());
        hits.push(MemorySearchHit {
            episode_id: row.item_id.clone(),
            memory_item_id: Some(row.item_id),
            md_path,
            repo_slug: row.repo_slug,
            title: redact_text(&row.title, secrets),
            verified_level,
            summary_md: clean_content,
            pitfalls_md,
            user_corrections: Vec::new(),
            score,
            created_at: row.created_at,
        });
    }

    hits.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.created_at.cmp(&a.created_at))
            .then_with(|| a.episode_id.cmp(&b.episode_id))
    });
    hits.truncate(limit);
    Ok(hits)
}

pub fn repo_pitfalls_in(
    conn: &Connection,
    repo_slug: Option<&str>,
    canonical_repo_id: Option<&str>,
    limit: usize,
    access: &MemoryAccess<'_>,
    secrets: &[String],
) -> CoreResult<(Vec<RecallPitfall>, Vec<String>)> {
    let limit = limit.clamp(1, 50);
    let target_slug = repo_slug.map(str::trim).filter(|s| !s.is_empty());
    let target_canonical = canonical_repo_id
        .map(str::trim)
        .filter(|s| is_canonical_repo_id(s));

    let hits = search_memory_in(
        conn,
        &MemorySearchOptions {
            query: "",
            repo_slug: target_slug,
            canonical_repo_id: target_canonical,
            limit,
            only_repo: target_canonical.is_some() || target_slug.is_some(),
            pitfalls_only: true,
        },
        access,
        secrets,
    )?;

    let mut pitfalls = Vec::with_capacity(hits.len());
    let mut corrections_seen = HashSet::new();
    let mut user_corrections = Vec::new();

    for hit in hits {
        for corr in hit.user_corrections {
            if !corr.is_empty() && corrections_seen.insert(corr.clone()) {
                user_corrections.push(corr);
            }
        }
        pitfalls.push(RecallPitfall {
            episode_id: hit.episode_id,
            title: hit.title,
            verified_level: hit.verified_level,
            pitfalls_md: hit.pitfalls_md,
            summary_md: hit.summary_md,
        });
    }

    // Include direct chat_corrections only when the caller is unrestricted `main`
    // or the requested repo resolved to an authorized canonical repository.
    let can_read_corrections = (access.bot_id == "main" && access.allowed_repo_ids.is_none())
        || target_canonical.is_some();
    if can_read_corrections && let Some(repo) = target_slug {
        let mut stmt = conn
            .prepare(
                "SELECT quoted_text, note FROM chat_corrections
                 WHERE repo_slug = ?1
                 ORDER BY created_at DESC
                 LIMIT ?2",
            )
            .map_err(|e| CoreError::Internal(format!("chat_corrections prepare error: {e}")))?;
        let rows = stmt
            .query_map(params![repo, limit as i64], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
            })
            .map_err(|e| CoreError::Internal(format!("chat_corrections query error: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("chat_corrections row error: {e}")))?;
        for (quoted, note) in rows {
            let line = match note {
                Some(n) if !n.trim().is_empty() => format!("{quoted} — {n}"),
                _ => quoted,
            };
            let clean = redact_text(line.trim(), secrets);
            if !clean.is_empty() && corrections_seen.insert(clean.clone()) {
                user_corrections.push(clean);
            }
        }
    }

    Ok((pitfalls, user_corrections))
}

pub fn memory_recall(
    db: &DbHandle,
    repo_slug: &str,
    canonical_repo_id: Option<&str>,
    query: &str,
    limit: usize,
    access: &MemoryAccess<'_>,
    secrets: &[String],
) -> CoreResult<MemoryRecallResponse> {
    let clean_repo = repo_slug.trim();
    let repo_opt = if clean_repo.is_empty() {
        None
    } else {
        Some(
            sanitize_repo_slug(clean_repo)
                .ok_or_else(|| CoreError::InvalidInput("Invalid repo_slug".to_string()))?,
        )
    };
    let limit = limit.clamp(1, 30);

    db.with_conn(|conn| {
        let (pitfalls, user_corrections) = repo_pitfalls_in(
            conn,
            repo_opt.as_deref(),
            canonical_repo_id,
            limit,
            access,
            secrets,
        )?;
        let hits = search_memory_in(
            conn,
            &MemorySearchOptions {
                query,
                repo_slug: repo_opt.as_deref(),
                canonical_repo_id,
                limit,
                only_repo: false,
                pitfalls_only: false,
            },
            access,
            secrets,
        )?;
        let episodes = hits
            .into_iter()
            .map(|h| RecallEpisode {
                episode_id: h.episode_id,
                title: h.title,
                verified_level: h.verified_level,
                summary_md: h.summary_md,
            })
            .collect();
        Ok(MemoryRecallResponse {
            ok: true,
            repo_slug: repo_opt.unwrap_or_default(),
            pitfalls,
            user_corrections,
            episodes,
        })
    })
}

#[cfg(test)]
pub fn episode_exists_in(conn: &Connection, episode_id: &str) -> CoreResult<bool> {
    use rusqlite::OptionalExtension;
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM episodes WHERE episode_id = ?1",
            params![episode_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| CoreError::Internal(format!("episode_exists SQLite error: {e}")))?;
    Ok(found.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_tokens_handles_cjk_bigrams_and_punctuated_terms() {
        let q = memory_tokens("修复 HTTP-503 数据库连接超时", false);
        assert!(q.iter().any(|t| t == &format!("p{}", hex_encode(b"http-503"))));
        assert!(q.contains(&"c修复".to_string()));
        assert!(q.contains(&"c数据".to_string()));
        assert!(q.contains(&"c连接".to_string()));
        // Query mode does not emit unigrams for multi-char CJK runs.
        assert!(!q.contains(&"c修".to_string()));

        let idx = memory_tokens("数据库", true);
        assert!(idx.contains(&"c数据".to_string()));
        assert!(idx.contains(&"c据库".to_string()));
        assert!(idx.contains(&"c数".to_string()));
    }

    #[test]
    fn fts5_chinese_recall_and_pitfalls_redaction() {
        let db = DbHandle::open_in_memory().unwrap();
        let now = now_ms();
        db.with_conn(|conn| {
            save_episode_in(
                conn,
                &EpisodeRow {
                    episode_id: "ep_cn_1".to_string(),
                    host_id: "local".to_string(),
                    space_id: None,
                    repo_slug: Some("herdr-bot".to_string()),
                    harness: "codex".to_string(),
                    title: "修复长连接超时 HTTP-503 问题".to_string(),
                    goal: "排查 WebSocket 断连".to_string(),
                    verified_level: "pitfall".to_string(),
                    summary_md: "使用 sk-secret1234567890123456 触发了重连，补齐 ping 心跳修复"
                        .to_string(),
                    pitfalls_md: Some("不要在关闭后复用旧连接，token=topsecret999".to_string()),
                    user_corrections_json: Some(r#"["始终保留 last_seq 游标"]"#.to_string()),
                    git_commits_json: None,
                    md_path: "episodes/ep_cn_1.md".to_string(),
                    deleted_at: None,
                    created_at: now,
                },
            )?;
            save_episode_in(
                conn,
                &EpisodeRow {
                    episode_id: "ep_other".to_string(),
                    host_id: "local".to_string(),
                    space_id: None,
                    repo_slug: Some("other-repo".to_string()),
                    harness: "codex".to_string(),
                    title: "修复 HTTP-5030 批量任务".to_string(),
                    goal: "离线任务".to_string(),
                    verified_level: "verified".to_string(),
                    summary_md: "完全不同的错误码 HTTP-5030".to_string(),
                    pitfalls_md: None,
                    user_corrections_json: None,
                    git_commits_json: None,
                    md_path: "episodes/ep_other.md".to_string(),
                    deleted_at: None,
                    created_at: now,
                },
            )?;
            assert!(episode_exists_in(conn, "ep_cn_1")?);
            Ok(())
        })
        .unwrap();

        let secrets = vec!["topsecret999".to_string()];
        let recall = memory_recall(
            &db,
            "herdr-bot",
            None,
            "长连接 HTTP-503 心跳",
            5,
            &MemoryAccess::main_unrestricted(),
            &secrets,
        )
        .unwrap();
        assert!(recall.ok);
        assert_eq!(recall.episodes.len(), 1);
        assert_eq!(recall.episodes[0].episode_id, "ep_cn_1");
        assert!(!recall.episodes[0].summary_md.contains("sk-secret1234567890123456"));
        assert_eq!(recall.pitfalls.len(), 1);
        assert!(
            !recall.pitfalls[0]
                .pitfalls_md
                .as_deref()
                .unwrap_or("")
                .contains("topsecret999")
        );
        assert_eq!(recall.user_corrections, vec!["始终保留 last_seq 游标"]);
    }

    #[test]
    fn three_layer_scope_canonical_repo_isolation_memory_items_and_sql_confidence_ranking() {
        let db = DbHandle::open_in_memory().unwrap();
        let now = now_ms();
        let repo_a = "1111111111111111";
        let repo_b = "2222222222222222";

        db.with_conn(|conn| {
            // Two repos sharing identical basename "app" but distinct canonical_repo_ids!
            let scope_a = serde_json::to_string(&vec![episode_scope_record(
                "bot-a",
                "repo_shared",
                Some(repo_a),
                "transcript",
            )])
            .unwrap();
            let scope_b = serde_json::to_string(&vec![episode_scope_record(
                "bot-b",
                "repo_shared",
                Some(repo_b),
                "transcript",
            )])
            .unwrap();
            let scope_priv_a = serde_json::to_string(&vec![episode_scope_record(
                "bot-a",
                "bot_private",
                None,
                "lesson",
            )])
            .unwrap();
            let scope_priv_b = serde_json::to_string(&vec![episode_scope_record(
                "bot-b",
                "bot_private",
                None,
                "lesson",
            )])
            .unwrap();

            for (id, level, commits) in [
                ("ep_a_unverified", "unverified", scope_a.clone()),
                ("ep_a_pitfall", "pitfall", scope_a.clone()),
                ("ep_a_verified", "verified", scope_a.clone()),
                ("ep_b_same_slug", "verified", scope_b),
                ("ep_priv_a", "verified", scope_priv_a),
                ("ep_priv_b", "verified", scope_priv_b),
            ] {
                save_episode_in(
                    conn,
                    &EpisodeRow {
                        episode_id: id.to_string(),
                        host_id: "local".to_string(),
                        space_id: None,
                        repo_slug: Some("app".to_string()),
                        harness: "codex".to_string(),
                        title: "排查 src/brain.rs 缓存问题".to_string(),
                        goal: "修复缓存".to_string(),
                        verified_level: level.to_string(),
                        summary_md: "针对 src/brain.rs 做了缓存失效修复".to_string(),
                        pitfalls_md: None,
                        user_corrections_json: None,
                        git_commits_json: Some(commits),
                        md_path: format!("episodes/{id}.md"),
                        deleted_at: None,
                        created_at: now,
                    },
                )?;
            }

            // Legacy unscoped episode (no scope header) -> visible ONLY to unrestricted main.
            save_episode_in(
                conn,
                &EpisodeRow {
                    episode_id: "ep_legacy_unscoped".to_string(),
                    host_id: "local".to_string(),
                    space_id: None,
                    repo_slug: Some("app".to_string()),
                    harness: "codex".to_string(),
                    title: "src/brain.rs legacy".to_string(),
                    goal: "legacy".to_string(),
                    verified_level: "verified".to_string(),
                    summary_md: "legacy unscoped src/brain.rs".to_string(),
                    pitfalls_md: None,
                    user_corrections_json: None,
                    git_commits_json: None,
                    md_path: "episodes/ep_legacy.md".to_string(),
                    deleted_at: None,
                    created_at: now,
                },
            )?;

            // Active, archived, and cross-repo memory_items (L1 atomic recall).
            conn.execute(
                "INSERT INTO memory_items(item_id, bot_id, scope, canonical_repo_id, repo_slug, kind, title, content_md, verified_level, status, pinned, created_at, updated_at)
                 VALUES
                 ('mi_repo_a', 'bot-a', 'repo_shared', ?1, 'app', 'pitfall', 'src/brain.rs 锁顺序', '必须在事务内检查 running 状态', 'pitfall', 'active', 1, ?3, ?3),
                 ('mi_repo_b', 'bot-b', 'repo_shared', ?2, 'app', 'pitfall', 'src/brain.rs 秘密仓库规则', '绝不可被 bot-a 召回', 'verified', 'active', 1, ?3, ?3),
                 ('mi_archived', 'bot-a', 'repo_shared', ?1, 'app', 'pitfall', 'src/brain.rs 已归档', '不应被召回', 'verified', 'archived', 0, ?3, ?3),
                 ('mi_priv_a', 'bot-a', 'bot_private', NULL, NULL, 'decision', 'src/brain.rs 私有笔记', '仅 bot-a 可见', 'verified', 'active', 0, ?3, ?3),
                 ('mi_priv_b', 'bot-b', 'bot_private', NULL, NULL, 'decision', 'src/brain.rs 他人私有', '仅 bot-b 可见', 'verified', 'active', 0, ?3, ?3),
                 ('mi_global_pref', 'main', 'user_global', NULL, NULL, 'preference', 'src/brain.rs 全局偏好', '中文简洁回答', 'verified', 'active', 1, ?3, ?3)",
                params![repo_a, repo_b, now as i64],
            )
            .map_err(|e| CoreError::Internal(e.to_string()))?;

            // Insert 220 newer unverified noise episodes for repo_a to prove SQL confidence ranking
            // happens BEFORE LIMIT (not post-LIMIT 200 truncation).
            for i in 0..220u64 {
                save_episode_in(
                    conn,
                    &EpisodeRow {
                        episode_id: format!("ep_noise_{i:03}"),
                        host_id: "local".to_string(),
                        space_id: None,
                        repo_slug: Some("app".to_string()),
                        harness: "codex".to_string(),
                        title: "noise".to_string(),
                        goal: "noise".to_string(),
                        verified_level: "unverified".to_string(),
                        summary_md: "noise".to_string(),
                        pitfalls_md: None,
                        user_corrections_json: None,
                        git_commits_json: Some(scope_a.clone()),
                        md_path: format!("episodes/noise_{i}.md"),
                        deleted_at: None,
                        created_at: now + 10 + i,
                    },
                )?;
            }
            Ok(())
        })
        .unwrap();

        let allowed_a = vec![repo_a.to_string()];
        let access_a = MemoryAccess {
            bot_id: "bot-a",
            allowed_repo_ids: Some(&allowed_a),
        };

        // 1. Multi-symbol weighted OR query: bot-a sees repo_a episodes + bot-a private
        //    + active/stale memory_items + user_global preference (aligned with TS search.ts:91),
        //    NEVER sees repo_b (same slug "app"!), bot-b private, archived memory_items, or legacy unscoped.
        let hits = db
            .with_conn(|conn| {
                search_memory_in(
                    conn,
                    &MemorySearchOptions {
                        query: "src/brain.rs HTTP-503",
                        repo_slug: Some("app"),
                        canonical_repo_id: Some(repo_a),
                        limit: 20,
                        only_repo: false,
                        pitfalls_only: false,
                    },
                    &access_a,
                    &[],
                )
            })
            .unwrap();

        let ids: Vec<&str> = hits.iter().map(|h| h.episode_id.as_str()).collect();
        assert!(ids.contains(&"ep_a_verified"), "missing ep_a_verified: {ids:?}");
        assert!(ids.contains(&"ep_a_pitfall"), "missing ep_a_pitfall: {ids:?}");
        assert!(ids.contains(&"ep_a_unverified"), "missing ep_a_unverified: {ids:?}");
        assert!(ids.contains(&"ep_priv_a"), "missing ep_priv_a: {ids:?}");
        assert!(ids.contains(&"mi_repo_a"), "missing active memory_item mi_repo_a: {ids:?}");
        assert!(ids.contains(&"mi_priv_a"), "missing active bot_private memory_item: {ids:?}");
        assert!(
            ids.contains(&"mi_global_pref"),
            "restricted non-main bot must see user_global preference: {ids:?}"
        );
        for forbidden in [
            "ep_b_same_slug",
            "ep_priv_b",
            "ep_legacy_unscoped",
            "mi_repo_b",
            "mi_archived",
            "mi_priv_b",
        ] {
            assert!(!ids.contains(&forbidden), "scope leak of {forbidden} in {ids:?}");
        }

        // Confidence order among identical repo_a episodes: verified > pitfall > unverified.
        let pos = |id: &str| ids.iter().position(|x| *x == id).unwrap();
        assert!(pos("ep_a_verified") < pos("ep_a_pitfall"));
        assert!(pos("ep_a_pitfall") < pos("ep_a_unverified"));

        // 2. Empty query with 220 newer unverified rows: SQL confidence ranking BEFORE LIMIT
        //    keeps verified/pitfall episodes in the top hits instead of being crowded out.
        let empty_hits = db
            .with_conn(|conn| {
                search_memory_in(
                    conn,
                    &MemorySearchOptions {
                        query: "",
                        repo_slug: Some("app"),
                        canonical_repo_id: Some(repo_a),
                        limit: 5,
                        only_repo: false,
                        pitfalls_only: false,
                    },
                    &access_a,
                    &[],
                )
            })
            .unwrap();
        assert!(
            empty_hits.iter().any(|h| h.episode_id == "ep_a_verified"),
            "verified episode must not be crowded out by 220 newer unverified episodes: {:?}",
            empty_hits.iter().map(|h| &h.episode_id).collect::<Vec<_>>()
        );

        // 3. Unrestricted main CAN see user_global preference and legacy unscoped episode.
        let main_hits = db
            .with_conn(|conn| {
                search_memory_in(
                    conn,
                    &MemorySearchOptions {
                        query: "src/brain.rs",
                        repo_slug: Some("app"),
                        canonical_repo_id: None,
                        limit: 20,
                        only_repo: false,
                        pitfalls_only: false,
                    },
                    &MemoryAccess::main_unrestricted(),
                    &[],
                )
            })
            .unwrap();
        let main_ids: Vec<&str> = main_hits.iter().map(|h| h.episode_id.as_str()).collect();
        assert!(main_ids.contains(&"mi_global_pref"));
        assert!(main_ids.contains(&"ep_legacy_unscoped"));
        assert!(!main_ids.contains(&"ep_priv_a"));
        assert!(!main_ids.contains(&"mi_priv_a"));
    }

    #[test]
    fn search_memory_matches_ts_stale_penalty_exponential_decay_and_nfkc_tokens() {
        // 1. Full Unicode NFKC compatibility normalization matches JS `.normalize("NFKC")`.
        assert_eq!(memory_tokens("ﬁle ﬀ ﬂow ²", false), vec!["wfile", "wff", "wflow", "w2"]);
        assert_eq!(
            memory_tokens("ＨＴＴＰ－５０３", false),
            memory_tokens("HTTP-503", false)
        );

        let db = DbHandle::open_in_memory().unwrap();
        let now: u64 = 1_800_000_000_000;
        let day_ms: u64 = 86_400_000;
        let repo_a = "1111111111111111";

        db.with_conn(|conn| {
            // Two identical verified episodes: one fresh (0d), one 60d old -> exact 2^(-60/30) = 0.25 decay.
            for (id, created_at) in [("ep_fresh", now), ("ep_60d", now - 60 * day_ms)] {
                let scope = episode_scope_record("main", "repo_shared", Some(repo_a), "transcript");
                save_episode_in(
                    conn,
                    &EpisodeRow {
                        episode_id: id.into(),
                        host_id: "local".into(),
                        space_id: None,
                        repo_slug: Some("app".into()),
                        harness: "codex".into(),
                        title: "Conﬁg retry".into(),
                        goal: "test".into(),
                        verified_level: "verified".into(),
                        summary_md: "Conﬁgured backoff".into(),
                        pitfalls_md: None,
                        user_corrections_json: None,
                        git_commits_json: Some(serde_json::to_string(&vec![scope]).unwrap()),
                        md_path: format!("episodes/{id}.md"),
                        deleted_at: None,
                        created_at,
                    },
                )?;
            }

            // Two identical repo_shared memory_items: one active, one stale (0.25x score, items/<id>.json path).
            for (id, status) in [("mi_active", "active"), ("mi_stale", "stale")] {
                conn.execute(
                    "INSERT INTO memory_items(item_id, bot_id, scope, canonical_repo_id, repo_slug, kind, title, content_md, verified_level, status, pinned, created_at, updated_at)
                     VALUES (?1, 'main', 'repo_shared', ?2, 'app', 'decision', 'Cache invalidation', 'Use ﬁle lock before commit', 'verified', ?3, 1, ?4, ?4)",
                    params![id, repo_a, status, now as i64],
                )
                .unwrap();
            }

            // Global user preference accessible even to a restricted bot with allowed_repo_ids = [].
            conn.execute(
                "INSERT INTO memory_items(item_id, bot_id, scope, canonical_repo_id, repo_slug, kind, title, content_md, verified_level, status, pinned, created_at, updated_at)
                 VALUES ('mi_pref_global', 'main', 'user_global', NULL, NULL, 'preference', 'Output style', 'Use ﬁle paths cleanly', 'verified', 'active', 0, ?1, ?1)",
                params![now as i64],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();

        // Empty query on episodes: exact exponential 60-day decay ratio = 0.25 (NOT 1/3).
        let ep_hits = db
            .with_conn(|conn| {
                search_memory_at_in(
                    conn,
                    &MemorySearchOptions {
                        query: "",
                        repo_slug: Some("app"),
                        canonical_repo_id: Some(repo_a),
                        limit: 10,
                        only_repo: true,
                        pitfalls_only: false,
                    },
                    &MemoryAccess::main_unrestricted(),
                    &[],
                    now,
                )
            })
            .unwrap();
        let fresh = ep_hits.iter().find(|h| h.episode_id == "ep_fresh").unwrap();
        let old60 = ep_hits.iter().find(|h| h.episode_id == "ep_60d").unwrap();
        assert!(
            (fresh.score - 2.4).abs() < 1e-9,
            "expected 1.6 * 1.5 * 1.0 = 2.4, got {}",
            fresh.score
        );
        assert!(
            (old60.score - 0.6).abs() < 1e-9,
            "expected 1.6 * 1.5 * 0.25 = 0.6 (2^-2), got {}",
            old60.score
        );

        // Query using ASCII "file" matches NFKC ligature "ﬁle" in both active & stale memory_items,
        // and stale item gets exact 0.25x score + items/<id>.json path.
        let allowed_a = vec![repo_a.to_string()];
        let item_hits = db
            .with_conn(|conn| {
                search_memory_at_in(
                    conn,
                    &MemorySearchOptions {
                        query: "file",
                        repo_slug: Some("app"),
                        canonical_repo_id: Some(repo_a),
                        limit: 10,
                        only_repo: false,
                        pitfalls_only: false,
                    },
                    &MemoryAccess {
                        bot_id: "review",
                        allowed_repo_ids: Some(&allowed_a),
                    },
                    &[],
                    now,
                )
            })
            .unwrap();
        let active_mi = item_hits.iter().find(|h| h.episode_id == "mi_active").unwrap();
        let stale_mi = item_hits.iter().find(|h| h.episode_id == "mi_stale").unwrap();
        assert_eq!(stale_mi.md_path, "items/mi_stale.json");
        assert!(
            ((stale_mi.score / active_mi.score) - 0.25).abs() < 1e-9,
            "expected stale/active ratio 0.25, got {} / {}",
            stale_mi.score,
            active_mi.score
        );
        assert!(
            item_hits.iter().any(|h| h.episode_id == "mi_pref_global"),
            "restricted non-main bot must recall user_global preference"
        );

        // Even a zero-repo restricted non-main bot receives user_global preference.
        let empty_repos: Vec<String> = Vec::new();
        let zero_repo_hits = db
            .with_conn(|conn| {
                search_memory_at_in(
                    conn,
                    &MemorySearchOptions {
                        query: "file",
                        repo_slug: None,
                        canonical_repo_id: None,
                        limit: 10,
                        only_repo: true,
                        pitfalls_only: false,
                    },
                    &MemoryAccess {
                        bot_id: "locked-bot",
                        allowed_repo_ids: Some(&empty_repos),
                    },
                    &[],
                    now,
                )
            })
            .unwrap();
        assert_eq!(
            zero_repo_hits
                .iter()
                .map(|h| h.episode_id.as_str())
                .collect::<Vec<_>>(),
            vec!["mi_pref_global"]
        );
    }

    #[test]
    fn memory_tokens_handles_iteration_mark_u3005_and_recall_revalidates_live_evidence() {
        // 1. U+3005 (々) belongs to Script::Han -> matches TS `src/core/db.ts:244` tokens!
        assert_eq!(memory_tokens("時々", false), vec!["c時々"]);
        assert_eq!(memory_tokens("時々", true), vec!["c時々", "c時", "c々"]);
        assert_eq!(memory_tokens("々", false), vec!["c々"]);

        // 2. Live evidence re-verification excludes dead/forgotten items and downgrades verified items
        //    when their verified episode disappears while pitfall/unverified episodes remain.
        let db = DbHandle::open_in_memory().unwrap();
        let now: u64 = 1_800_000_000_000;
        let repo_a = "1111111111111111";
        let shared_scope = episode_scope_record("main", "repo_shared", Some(repo_a), "transcript");

        db.with_conn(|conn| {
            // Live pitfall episode + deleted verified episode + forgotten episode.
            save_episode_in(
                conn,
                &EpisodeRow {
                    episode_id: "ep_deleted_verified".into(),
                    host_id: "local".into(),
                    space_id: None,
                    repo_slug: Some("app".into()),
                    harness: "codex".into(),
                    title: "Deleted verified".into(),
                    goal: "g".into(),
                    verified_level: "verified".into(),
                    summary_md: "old".into(),
                    pitfalls_md: None,
                    user_corrections_json: None,
                    git_commits_json: Some(serde_json::to_string(&vec![shared_scope.clone()]).unwrap()),
                    md_path: "episodes/ep_deleted_verified.md".into(),
                    deleted_at: Some(now),
                    created_at: now,
                },
            )?;
            save_episode_in(
                conn,
                &EpisodeRow {
                    episode_id: "ep_live_pitfall".into(),
                    host_id: "local".into(),
                    space_id: None,
                    repo_slug: Some("app".into()),
                    harness: "codex".into(),
                    title: "Live pitfall".into(),
                    goal: "g".into(),
                    verified_level: "pitfall".into(),
                    summary_md: "live pitfall note".into(),
                    pitfalls_md: None,
                    user_corrections_json: None,
                    git_commits_json: Some(serde_json::to_string(&vec![shared_scope.clone()]).unwrap()),
                    md_path: "episodes/ep_live_pitfall.md".into(),
                    deleted_at: None,
                    created_at: now,
                },
            )?;
            save_episode_in(
                conn,
                &EpisodeRow {
                    episode_id: "ep_live_unverified".into(),
                    host_id: "local".into(),
                    space_id: None,
                    repo_slug: Some("app".into()),
                    harness: "codex".into(),
                    title: "Live unverified".into(),
                    goal: "g".into(),
                    verified_level: "unverified".into(),
                    summary_md: "live unverified note".into(),
                    pitfalls_md: None,
                    user_corrections_json: None,
                    git_commits_json: Some(serde_json::to_string(&vec![shared_scope.clone()]).unwrap()),
                    md_path: "episodes/ep_live_unverified.md".into(),
                    deleted_at: None,
                    created_at: now,
                },
            )?;
            save_episode_in(
                conn,
                &EpisodeRow {
                    episode_id: "ep_live_verified".into(),
                    host_id: "local".into(),
                    space_id: None,
                    repo_slug: Some("app".into()),
                    harness: "codex".into(),
                    title: "Live verified".into(),
                    goal: "g".into(),
                    verified_level: "verified".into(),
                    summary_md: "live verified note".into(),
                    pitfalls_md: None,
                    user_corrections_json: None,
                    git_commits_json: Some(serde_json::to_string(&vec![shared_scope.clone()]).unwrap()),
                    md_path: "episodes/ep_live_verified.md".into(),
                    deleted_at: None,
                    created_at: now,
                },
            )?;

            // Item A: only references deleted verified episode -> must be filtered out completely!
            conn.execute(
                "INSERT INTO memory_items(item_id, bot_id, scope, canonical_repo_id, repo_slug, kind, title, content_md, verified_level, status, evidence_episodes_json, pinned, created_at, updated_at)
                 VALUES ('mi_dead_ev', 'main', 'repo_shared', ?1, 'app', 'decision', 'Quartz rule', 'quartz dead evidence', 'verified', 'active', '[\"ep_deleted_verified\"]', 1, ?2, ?2)",
                params![repo_a, now as i64],
            ).unwrap();
            // Item B: verified item whose verified ep is deleted, leaving only pitfall ep -> downgraded to pitfall (1.3)!
            conn.execute(
                "INSERT INTO memory_items(item_id, bot_id, scope, canonical_repo_id, repo_slug, kind, title, content_md, verified_level, status, evidence_episodes_json, pinned, created_at, updated_at)
                 VALUES ('mi_downgrade_pitfall', 'main', 'repo_shared', ?1, 'app', 'decision', 'Quartz rule', 'quartz pitfall fallback', 'verified', 'active', '[\"ep_deleted_verified\",\"ep_live_pitfall\"]', 1, ?2, ?2)",
                params![repo_a, now as i64],
            ).unwrap();
            // Item C: verified item whose verified ep is deleted, leaving only unverified ep -> downgraded to unverified (0.5)!
            conn.execute(
                "INSERT INTO memory_items(item_id, bot_id, scope, canonical_repo_id, repo_slug, kind, title, content_md, verified_level, status, evidence_episodes_json, pinned, created_at, updated_at)
                 VALUES ('mi_downgrade_unverified', 'main', 'repo_shared', ?1, 'app', 'decision', 'Quartz rule', 'quartz unverified fallback', 'verified', 'active', '[\"ep_deleted_verified\",\"ep_live_unverified\"]', 1, ?2, ?2)",
                params![repo_a, now as i64],
            ).unwrap();
            // Item D: verified item with live verified episode -> stays verified (1.5)!
            conn.execute(
                "INSERT INTO memory_items(item_id, bot_id, scope, canonical_repo_id, repo_slug, kind, title, content_md, verified_level, status, evidence_episodes_json, pinned, created_at, updated_at)
                 VALUES ('mi_still_verified', 'main', 'repo_shared', ?1, 'app', 'decision', 'Quartz rule', 'quartz still verified', 'verified', 'active', '[\"ep_live_verified\"]', 1, ?2, ?2)",
                params![repo_a, now as i64],
            ).unwrap();
            // Episode E: repo_shared scope JSON missing required `source` field -> NOT valid repo_shared evidence!
            let missing_source_scope = format!(
                "{EPISODE_SCOPE_PREFIX}{{\"bot_id\":\"main\",\"scope\":\"repo_shared\",\"canonical_repo_id\":\"{repo_a}\"}}"
            );
            let missing_source_commits = serde_json::to_string(&vec![missing_source_scope]).unwrap();
            assert!(parse_episode_scope_from_commits(Some(&missing_source_commits)).is_none());
            conn.execute(
                "INSERT INTO episodes(episode_id, host_id, repo_slug, harness, title, goal, summary_md, verified_level, git_commits_json, md_path, created_at, deleted_at)
                 VALUES ('ep_missing_source', 'h1', 'app', 'codex', 'ep', 'g', 's', 'verified', ?1, 'episodes/e5.md', ?2, NULL)",
                params![missing_source_commits, now as i64],
            ).unwrap();
            conn.execute(
                "INSERT INTO memory_items(item_id, bot_id, scope, canonical_repo_id, repo_slug, kind, title, content_md, verified_level, status, evidence_episodes_json, pinned, created_at, updated_at)
                 VALUES ('mi_invalid_source_ep', 'main', 'repo_shared', ?1, 'app', 'decision', 'Quartz rule', 'quartz invalid source ep', 'verified', 'active', '[\"ep_missing_source\"]', 1, ?2, ?2)",
                params![repo_a, now as i64],
            ).unwrap();
            Ok(())
        })
        .unwrap();

        let hits = db
            .with_conn(|conn| {
                search_memory_at_in(
                    conn,
                    &MemorySearchOptions {
                        query: "quartz",
                        repo_slug: Some("app"),
                        canonical_repo_id: Some(repo_a),
                        limit: 10,
                        only_repo: true,
                        pitfalls_only: false,
                    },
                    &MemoryAccess::main_unrestricted(),
                    &[],
                    now,
                )
            })
            .unwrap();
        let ids: Vec<&str> = hits.iter().map(|h| h.episode_id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "mi_still_verified",
                "mi_downgrade_pitfall",
                "mi_downgrade_unverified"
            ]
        );
        assert_eq!(hits[0].verified_level, "verified");
        assert_eq!(hits[1].verified_level, "pitfall");
        assert_eq!(hits[2].verified_level, "unverified");
        assert!((hits[0].score - 1.6 * 1.5).abs() < 1e-9);
        assert!((hits[1].score - 1.6 * 1.3).abs() < 1e-9);
        assert!((hits[2].score - 1.6 * 0.5).abs() < 1e-9);
    }

    #[test]
    fn search_memory_propagates_sql_errors_instead_of_swallowing() {
        let bare = Connection::open_in_memory().unwrap();
        let err = search_memory_in(
            &bare,
            &MemorySearchOptions {
                query: "anything",
                repo_slug: None,
                canonical_repo_id: None,
                limit: 5,
                only_repo: false,
                pitfalls_only: false,
            },
            &MemoryAccess::main_unrestricted(),
            &[],
        )
        .unwrap_err();
        assert!(matches!(err, CoreError::Internal(_)));
    }
}
