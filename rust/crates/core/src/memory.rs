use std::collections::HashSet;

use herdr_bot_protocol::{MemoryRecallResponse, RecallEpisode, RecallPitfall};
use rusqlite::{Connection, params};

use crate::db::{DbHandle, now_ms};
use crate::redact::{hex_encode, redact_text};
use crate::{CoreError, CoreResult};

const HALF_LIFE_MS: f64 = 30.0 * 86_400_000.0;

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
    let cp = c as u32;
    matches!(
        cp,
        0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xF900..=0xFAFF
            | 0x20000..=0x2A6DF
            | 0x2A700..=0x2B73F
            | 0x2B740..=0x2B81F
            | 0x2B820..=0x2CEAF
            | 0x2CEB0..=0x2EBEF
            | 0x30000..=0x3134F
            | 0x3040..=0x309F
            | 0x30A0..=0x30FF
            | 0x31F0..=0x31FF
            | 0xAC00..=0xD7AF
            | 0x1100..=0x11FF
            | 0x3130..=0x318F
    )
}

fn is_word_char(c: char) -> bool {
    !is_cjk(c) && (c.is_alphanumeric() || matches!(c as u32, 0x0300..=0x036F))
}

fn is_word_joiner(c: char) -> bool {
    matches!(c, '-' | '_' | '.' | ':' | '/')
}

fn normalize_nfkc_lite_lower(input: &str) -> Vec<char> {
    let mut out = Vec::with_capacity(input.len());
    for c in input.chars() {
        let mapped = match c as u32 {
            0x3000 => ' ',
            0xFF01..=0xFF5E => char::from_u32((c as u32) - 0xFEE0).unwrap_or(c),
            _ => c,
        };
        for lc in mapped.to_lowercase() {
            out.push(lc);
        }
    }
    out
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

fn decay_factor(now: u64, created_at: u64) -> f64 {
    let age = now.saturating_sub(created_at) as f64;
    2.0_f64.powf(-(age / HALF_LIFE_MS))
}

fn repo_boost(row_repo: Option<&str>, target_repo: Option<&str>) -> f64 {
    match (row_repo, target_repo) {
        (Some(r), Some(t)) if !t.is_empty() && r == t => 1.6,
        _ => 1.0,
    }
}

pub fn search_memory_in(
    conn: &Connection,
    query: &str,
    repo_slug: Option<&str>,
    limit: usize,
    allowed_repos: Option<&[String]>,
    secrets: &[String],
) -> CoreResult<Vec<MemorySearchHit>> {
    let now = now_ms();
    let limit = limit.clamp(1, 50);
    let target_repo = repo_slug.map(str::trim).filter(|s| !s.is_empty());

    let allow_set: Option<HashSet<&str>> = allowed_repos.map(|repos| {
        repos
            .iter()
            .map(String::as_str)
            .filter(|s| !s.is_empty())
            .collect()
    });
    if let Some(ref set) = allow_set
        && set.is_empty()
    {
        return Ok(Vec::new());
    }

    let trimmed_query = query.trim();
    if trimmed_query.is_empty() {
        let mut stmt = conn
            .prepare(
                "SELECT episode_id, repo_slug, title, verified_level, summary_md, pitfalls_md,
                        user_corrections_json, created_at
                 FROM episodes
                 WHERE deleted_at IS NULL
                 ORDER BY created_at DESC
                 LIMIT 200",
            )
            .map_err(|e| CoreError::Internal(format!("search_memory query error: {e}")))?;

        let mut hits: Vec<MemorySearchHit> = stmt
            .query_map([], |row| {
                let row_repo: Option<String> = row.get(1)?;
                let created_at = row.get::<_, i64>(7)?.max(0) as u64;
                Ok((
                    row.get::<_, String>(0)?,
                    row_repo,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    created_at,
                ))
            })
            .map_err(|e| CoreError::Internal(format!("search_memory rows error: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("search_memory collect error: {e}")))?
            .into_iter()
            .filter(|(_, row_repo, ..)| match &allow_set {
                None => true,
                Some(set) => row_repo
                    .as_deref()
                    .is_some_and(|slug| set.contains(slug)),
            })
            .map(
                |(episode_id, row_repo, title, verified_level, summary_md, pitfalls_md, corr, created_at)| {
                    let score = repo_boost(row_repo.as_deref(), target_repo) * decay_factor(now, created_at);
                    MemorySearchHit {
                        episode_id,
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
                    }
                },
            )
            .collect();

        hits.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| b.created_at.cmp(&a.created_at))
                .then_with(|| a.episode_id.cmp(&b.episode_id))
        });
        hits.truncate(limit);
        return Ok(hits);
    }

    // Deduplicate up to 64 query tokens.
    let mut seen = HashSet::new();
    let mut unique_tokens = Vec::new();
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

    let exact: Vec<&str> = unique_tokens
        .iter()
        .filter(|t| t.starts_with('p'))
        .map(String::as_str)
        .collect();
    let keywords: Vec<&str> = unique_tokens
        .iter()
        .filter(|t| !t.starts_with('p'))
        .map(String::as_str)
        .collect();

    let quote = |t: &str| format!("\"{}\"", t.replace('"', "\"\""));
    let exact_expr = exact.iter().map(|t| quote(t)).collect::<Vec<_>>().join(" AND ");
    let kw_expr = keywords.iter().map(|t| quote(t)).collect::<Vec<_>>().join(" OR ");

    let candidate_exprs: Vec<String> = match (exact.is_empty(), keywords.is_empty()) {
        (false, false) => vec![format!("{exact_expr} AND ({kw_expr})"), exact_expr],
        (false, true) => vec![exact_expr],
        (true, false) => vec![kw_expr],
        (true, true) => return Ok(Vec::new()),
    };

    for fts_expr in candidate_exprs {
        let mut stmt = match conn.prepare(
            "SELECT e.episode_id, e.repo_slug, e.title, e.verified_level, e.summary_md,
                    e.pitfalls_md, e.user_corrections_json, e.created_at,
                    bm25(episodes_fts, 0.0, 0.3, 4.0, 1.0, 2.0, 6.0) AS rank_score
             FROM episodes_fts
             JOIN episodes e ON e.episode_id = episodes_fts.episode_id
             WHERE episodes_fts MATCH ?1 AND e.deleted_at IS NULL
             LIMIT 200",
        ) {
            Ok(s) => s,
            Err(_) => continue,
        };

        let raw_rows = match stmt.query_map(params![fts_expr], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, i64>(7)?.max(0) as u64,
                row.get::<_, f64>(8)?,
            ))
        }) {
            Ok(iter) => iter.filter_map(Result::ok).collect::<Vec<_>>(),
            Err(_) => continue,
        };

        let mut hits: Vec<MemorySearchHit> = raw_rows
            .into_iter()
            .filter(|(_, row_repo, ..)| match &allow_set {
                None => true,
                Some(set) => row_repo
                    .as_deref()
                    .is_some_and(|slug| set.contains(slug)),
            })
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
                    bm25_val,
                )| {
                    // SQLite bm25() returns smaller (more negative) values for better matches.
                    let base = (-bm25_val).max(0.0001);
                    let score = base
                        * repo_boost(row_repo.as_deref(), target_repo)
                        * decay_factor(now, created_at);
                    MemorySearchHit {
                        episode_id,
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
                    }
                },
            )
            .collect();

        if !hits.is_empty() {
            hits.sort_by(|a, b| {
                b.score
                    .partial_cmp(&a.score)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| b.created_at.cmp(&a.created_at))
                    .then_with(|| a.episode_id.cmp(&b.episode_id))
            });
            hits.truncate(limit);
            return Ok(hits);
        }
    }

    Ok(Vec::new())
}

pub fn repo_pitfalls_in(
    conn: &Connection,
    repo_slug: Option<&str>,
    limit: usize,
    allowed_repos: Option<&[String]>,
    secrets: &[String],
) -> CoreResult<(Vec<RecallPitfall>, Vec<String>)> {
    let limit = limit.clamp(1, 50);
    let target_repo = repo_slug.map(str::trim).filter(|s| !s.is_empty());

    let allow_set: Option<HashSet<&str>> = allowed_repos.map(|repos| {
        repos
            .iter()
            .map(String::as_str)
            .filter(|s| !s.is_empty())
            .collect()
    });
    if let Some(ref set) = allow_set {
        if set.is_empty() {
            return Ok((Vec::new(), Vec::new()));
        }
        if let Some(repo) = target_repo
            && !set.contains(repo)
        {
            return Ok((Vec::new(), Vec::new()));
        }
    }

    let mut pitfalls = Vec::new();
    let mut corrections_seen = HashSet::new();
    let mut user_corrections = Vec::new();

    struct PitfallRow {
        episode_id: String,
        repo_slug: Option<String>,
        title: String,
        verified_level: String,
        pitfalls_md: Option<String>,
        summary_md: String,
        corr_json: Option<String>,
    }

    let collect_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<PitfallRow> {
        Ok(PitfallRow {
            episode_id: row.get(0)?,
            repo_slug: row.get(1)?,
            title: row.get(2)?,
            verified_level: row.get(3)?,
            pitfalls_md: row.get(4)?,
            summary_md: row.get(5)?,
            corr_json: row.get(6)?,
        })
    };

    let rows = if let Some(repo) = target_repo {
        let mut stmt = conn
            .prepare(
                "SELECT episode_id, repo_slug, title, verified_level, pitfalls_md, summary_md, user_corrections_json
                 FROM episodes
                 WHERE deleted_at IS NULL
                   AND repo_slug = ?1
                   AND (
                     verified_level = 'pitfall'
                     OR (pitfalls_md IS NOT NULL AND pitfalls_md != '')
                     OR (user_corrections_json IS NOT NULL AND user_corrections_json != '[]')
                   )
                 ORDER BY created_at DESC
                 LIMIT ?2",
            )
            .map_err(|e| CoreError::Internal(format!("repo_pitfalls SQLite error: {e}")))?;
        stmt.query_map(params![repo, limit as i64], collect_row)
            .map_err(|e| CoreError::Internal(format!("repo_pitfalls query error: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("repo_pitfalls row error: {e}")))?
    } else {
        let mut stmt = conn
            .prepare(
                "SELECT episode_id, repo_slug, title, verified_level, pitfalls_md, summary_md, user_corrections_json
                 FROM episodes
                 WHERE deleted_at IS NULL
                   AND (
                     verified_level = 'pitfall'
                     OR (pitfalls_md IS NOT NULL AND pitfalls_md != '')
                     OR (user_corrections_json IS NOT NULL AND user_corrections_json != '[]')
                   )
                 ORDER BY created_at DESC
                 LIMIT ?1",
            )
            .map_err(|e| CoreError::Internal(format!("repo_pitfalls SQLite error: {e}")))?;
        stmt.query_map(params![(limit * 3).min(150) as i64], collect_row)
            .map_err(|e| CoreError::Internal(format!("repo_pitfalls query error: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("repo_pitfalls row error: {e}")))?
    };

    for row in rows {
        if let Some(ref set) = allow_set
            && !row
                .repo_slug
                .as_deref()
                .is_some_and(|slug| set.contains(slug))
        {
            continue;
        }
        if pitfalls.len() >= limit {
            break;
        }
        for corr in parse_corrections(row.corr_json) {
            let clean = redact_text(corr.trim(), secrets);
            if !clean.is_empty() && corrections_seen.insert(clean.clone()) {
                user_corrections.push(clean);
            }
        }
        pitfalls.push(RecallPitfall {
            episode_id: row.episode_id,
            title: redact_text(&row.title, secrets),
            verified_level: row.verified_level,
            pitfalls_md: row.pitfalls_md.map(|p| redact_text(&p, secrets)),
            summary_md: redact_text(&row.summary_md, secrets),
        });
    }

    // Also include recent direct chat_corrections for this repo if present.
    if let Some(repo) = target_repo
        && let Ok(mut stmt) = conn.prepare(
            "SELECT quoted_text, note FROM chat_corrections
             WHERE repo_slug = ?1
             ORDER BY created_at DESC
             LIMIT ?2",
        )
        && let Ok(iter) = stmt.query_map(params![repo, limit as i64], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
        })
    {
        for item in iter.flatten() {
            let line = match item.1 {
                Some(note) if !note.trim().is_empty() => format!("{} — {}", item.0, note),
                _ => item.0,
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
    query: &str,
    limit: usize,
    allowed_repos: Option<&[String]>,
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
        let (pitfalls, user_corrections) =
            repo_pitfalls_in(conn, repo_opt.as_deref(), limit, allowed_repos, secrets)?;
        let hits = search_memory_in(
            conn,
            query,
            repo_opt.as_deref(),
            limit,
            allowed_repos,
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
        let recall =
            memory_recall(&db, "herdr-bot", "长连接 HTTP-503 心跳", 5, None, &secrets).unwrap();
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
}
