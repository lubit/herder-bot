use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, DirBuilder};
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::config::{assert_contained_path, is_valid_bot_id, read_bot_file_under};
use crate::db::{DbHandle, now_ms};
use crate::memory::parse_episode_scope_from_commits;
use crate::memory_ops::{PublishPlan, publish_with_lock};
use crate::memory_pub::{MemoryFileEdit, read_memory_file, write_atomic_bytes};
use crate::redact::redact_text;
use crate::{CoreError, CoreResult};

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CandidateManifest {
    skill_slug: String,
    version: i64,
    artifact_kind: String,
    repo_scope: String,
    title: String,
    summary: String,
    oracle_cmd: String,
    trigger_keywords: Vec<String>,
    source_episodes: Vec<String>,
    created_at: u64,
}

#[derive(Debug, Clone, Serialize)]
struct SkillRegistryEntry {
    skill_slug: String,
    version: i64,
    artifact_kind: String,
    repo_scope: String,
    status: String,
    oracle_cmd: String,
    manifest_path: String,
    source_episodes_json: String,
    created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
struct AutonomyGrantEntry {
    skill_slug: String,
    repo_scope: String,
    level: i64,
    active_version: i64,
    total_runs: i64,
    consecutive_clean_passes: i64,
    oracle_pass_count: i64,
    user_override_count: i64,
    rollback_count: i64,
    updated_at: i64,
}

fn is_valid_skill_slug(slug: &str) -> bool {
    (1..=64).contains(&slug.len())
        && slug
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
}

fn candidates_root(memory_dir: &Path) -> PathBuf {
    memory_dir.join("skills").join("_candidates")
}

fn assert_candidate_write_path(memory_dir: &Path, target: &Path) -> CoreResult<PathBuf> {
    let root = candidates_root(memory_dir);
    let abs_root = std::path::absolute(&root)
        .map_err(|e| CoreError::Internal(format!("Resolve candidate root: {e}")))?;
    let abs_target = std::path::absolute(target)
        .map_err(|e| CoreError::Internal(format!("Resolve candidate path: {e}")))?;
    if abs_target == abs_root || !abs_target.starts_with(&abs_root) {
        return Err(CoreError::Forbidden(format!(
            "Proposer write boundary violation: {} is outside {}",
            abs_target.display(),
            abs_root.display()
        )));
    }
    assert_contained_path(&abs_root, &abs_target)?;
    Ok(abs_target)
}

fn atomic_write_candidate_file(
    memory_dir: &Path,
    target: &Path,
    content: &str,
    mode: u32,
) -> CoreResult<()> {
    let safe = assert_candidate_write_path(memory_dir, target)?;
    if let Some(parent) = safe.parent() {
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)
            .map_err(|e| CoreError::Internal(format!("Create {}: {e}", parent.display())))?;
    }
    let tmp = safe.with_extension(format!("tmp.{}", Uuid::new_v4()));
    write_atomic_bytes(&safe, content.as_bytes(), &tmp, mode)
}

fn scope_hash(key: &str) -> String {
    let mut h = Sha256::new();
    h.update(key.as_bytes());
    h.finalize()
        .iter()
        .take(8)
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn extract_keywords(text: &str) -> Vec<String> {
    const STOP: &[&str] = &[
        "the", "and", "for", "with", "from", "that", "this", "into", "when", "then", "after",
        "before", "under", "over", "run", "use", "using", "fix", "add", "update",
    ];
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for token in text
        .to_lowercase()
        .split(|c: char| !(c.is_ascii_alphanumeric() || ('\u{4e00}'..='\u{9fff}').contains(&c)))
    {
        if token.chars().count() < 2 || STOP.contains(&token) {
            continue;
        }
        if seen.insert(token.to_string()) {
            out.push(token.to_string());
        }
    }
    out
}

fn classify_artifact_kind(combined: &str) -> &'static str {
    let lower = combined.to_lowercase();
    let has_agent_src = ["routing", "dispatch", "assign", "claude", "codex", "antigravity"]
        .iter()
        .any(|k| lower.contains(k));
    let has_agent_dst = ["agent", "worker", "review"]
        .iter()
        .any(|k| lower.contains(k));
    if has_agent_src && has_agent_dst {
        return "routing_rule";
    }
    if ["checklist", "release", "deploy", "preflight", "sop", "steps"]
        .iter()
        .any(|k| lower.contains(k))
    {
        return "sop";
    }
    if ["script", "command", "bun test", "npm test", "pytest", "cargo test", "env", "lint", "check"]
        .iter()
        .any(|k| lower.contains(k))
    {
        return "script";
    }
    "skill"
}

fn derive_slug(label: &str, keywords: &[String], cluster_key: &str) -> String {
    let mut parts = vec![label];
    for kw in keywords.iter().take(2) {
        parts.push(kw.as_str());
    }
    let cleaned: String = parts
        .join("-")
        .to_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('-');
    let truncated: String = trimmed.chars().take(47).collect();
    let prefix = if truncated
        .bytes()
        .next()
        .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    {
        truncated
    } else {
        "skill".to_string()
    };
    format!("{prefix}-{}", scope_hash(cluster_key))
}

fn parse_string_list(raw: Option<&str>) -> Vec<String> {
    raw.and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
        .map(|v| v.into_iter().filter(|s| !s.trim().is_empty()).collect())
        .unwrap_or_default()
}

fn load_grant_in(
    tx: &Transaction<'_>,
    skill_slug: &str,
    repo_scope: &str,
) -> CoreResult<AutonomyGrantEntry> {
    let row = tx
        .query_row(
            "SELECT skill_slug, repo_scope, level, active_version, total_runs,
                    consecutive_clean_passes, oracle_pass_count, user_override_count,
                    rollback_count, updated_at
             FROM autonomy_grants WHERE skill_slug = ?1 AND repo_scope = ?2",
            params![skill_slug, repo_scope],
            |r| {
                Ok(AutonomyGrantEntry {
                    skill_slug: r.get(0)?,
                    repo_scope: r.get(1)?,
                    level: r.get(2)?,
                    active_version: r.get(3)?,
                    total_runs: r.get(4)?,
                    consecutive_clean_passes: r.get(5)?,
                    oracle_pass_count: r.get(6)?,
                    user_override_count: r.get(7)?,
                    rollback_count: r.get(8)?,
                    updated_at: r.get(9)?,
                })
            },
        )
        .optional()
        .map_err(|e| CoreError::Internal(e.to_string()))?;
    Ok(row.unwrap_or(AutonomyGrantEntry {
        skill_slug: skill_slug.to_string(),
        repo_scope: repo_scope.to_string(),
        level: 1,
        active_version: 0,
        total_runs: 0,
        consecutive_clean_passes: 0,
        oracle_pass_count: 0,
        user_override_count: 0,
        rollback_count: 0,
        updated_at: 0,
    }))
}

fn is_stripped_oracle_env(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    upper.ends_with("API_KEY")
        || upper.contains("SECRET")
        || upper.ends_with("TOKEN")
        || upper.contains("PASSWORD")
        || upper == "HC_SOCKET"
        || upper.starts_with("AWS_")
        || upper.starts_with("ANTHROPIC_")
        || upper.starts_with("OPENAI_")
}

fn run_oracle_in_isolation(
    oracle_cmd: &str,
    fixtures: &BTreeMap<String, String>,
    secrets: &[String],
    timeout: Duration,
) -> CoreResult<Value> {
    let sandbox = std::env::temp_dir().join(format!("herdr-oracle-{}", Uuid::new_v4()));
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&sandbox)
        .map_err(|e| CoreError::Internal(format!("Create oracle sandbox: {e}")))?;

    let result = (|| -> CoreResult<Value> {
        for (rel, content) in fixtures {
            let target = sandbox.join(rel);
            assert_contained_path(&sandbox, &target)?;
            if let Some(parent) = target.parent() {
                DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(parent)
                    .map_err(|e| CoreError::Internal(e.to_string()))?;
            }
            fs::write(&target, content)
                .map_err(|e| CoreError::Internal(format!("Write fixture {rel}: {e}")))?;
        }
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-lc", oracle_cmd])
            .current_dir(&sandbox)
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (k, v) in std::env::vars_os() {
            if let (Ok(ks), Ok(vs)) = (k.into_string(), v.into_string())
                && !is_stripped_oracle_env(&ks)
            {
                cmd.env(ks, vs);
            }
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| CoreError::Internal(format!("Spawn oracle: {e}")))?;
        let deadline = Instant::now() + timeout;
        let status = loop {
            if let Some(s) = child
                .try_wait()
                .map_err(|e| CoreError::Internal(format!("Wait oracle: {e}")))?
            {
                break Some(s);
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        let (passed, exit_code, stdout, stderr) = match status {
            Some(s) => {
                let output = child
                    .wait_with_output()
                    .map_err(|e| CoreError::Internal(format!("Read oracle output: {e}")))?;
                let code = s.code().unwrap_or(-1);
                (
                    code == 0,
                    code,
                    redact_text(&String::from_utf8_lossy(&output.stdout), secrets),
                    redact_text(&String::from_utf8_lossy(&output.stderr), secrets),
                )
            }
            None => (false, -1, String::new(), "oracle timed out".to_string()),
        };
        Ok(json!({
            "passed": passed,
            "exitCode": exit_code,
            "stdout": stdout,
            "stderr": stderr,
        }))
    })();

    let _ = fs::remove_dir_all(&sandbox);
    result
}

fn matches_trigger(manifest: &CandidateManifest, sample_repo_scope: &str, prompt_text: &str) -> bool {
    if manifest.repo_scope != "*" && sample_repo_scope != manifest.repo_scope {
        return false;
    }
    if manifest.trigger_keywords.is_empty() {
        return true;
    }
    let lower = prompt_text.to_lowercase();
    manifest
        .trigger_keywords
        .iter()
        .any(|kw| lower.contains(&kw.to_lowercase()))
}

pub fn list_skills_and_grants(db: &DbHandle) -> CoreResult<Value> {
    db.with_conn(|conn| {
        let mut s_stmt = conn
            .prepare(
                "SELECT skill_slug, version, artifact_kind, repo_scope, status,
                        oracle_cmd, manifest_path, source_episodes_json, created_at
                 FROM skills_registry ORDER BY skill_slug, version DESC",
            )
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        let skills: Vec<SkillRegistryEntry> = s_stmt
            .query_map([], |r| {
                Ok(SkillRegistryEntry {
                    skill_slug: r.get(0)?,
                    version: r.get(1)?,
                    artifact_kind: r.get(2)?,
                    repo_scope: r.get(3)?,
                    status: r.get(4)?,
                    oracle_cmd: r.get(5)?,
                    manifest_path: r.get(6)?,
                    source_episodes_json: r.get(7)?,
                    created_at: r.get(8)?,
                })
            })
            .map_err(|e| CoreError::Internal(e.to_string()))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(e.to_string()))?;

        let mut g_stmt = conn
            .prepare(
                "SELECT skill_slug, repo_scope, level, active_version, total_runs,
                        consecutive_clean_passes, oracle_pass_count, user_override_count,
                        rollback_count, updated_at
                 FROM autonomy_grants ORDER BY skill_slug, repo_scope",
            )
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        let grants: Vec<AutonomyGrantEntry> = g_stmt
            .query_map([], |r| {
                Ok(AutonomyGrantEntry {
                    skill_slug: r.get(0)?,
                    repo_scope: r.get(1)?,
                    level: r.get(2)?,
                    active_version: r.get(3)?,
                    total_runs: r.get(4)?,
                    consecutive_clean_passes: r.get(5)?,
                    oracle_pass_count: r.get(6)?,
                    user_override_count: r.get(7)?,
                    rollback_count: r.get(8)?,
                    updated_at: r.get(9)?,
                })
            })
            .map_err(|e| CoreError::Internal(e.to_string()))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(e.to_string()))?;

        Ok(json!({
            "skills": skills,
            "grants": grants,
        }))
    })
}

pub fn propose_candidates(
    db: &DbHandle,
    memory_dir: &Path,
    bot_id: &str,
    allowed_repo_ids: &[String],
    secrets: &[String],
) -> CoreResult<Value> {
    if !is_valid_bot_id(bot_id) {
        return Err(CoreError::InvalidInput(format!("Invalid bot_id: {bot_id}")));
    }
    let allowed: HashSet<&str> = allowed_repo_ids.iter().map(String::as_str).collect();
    let min_verified = 2usize;
    let default_oracle = "test -f SKILL.md";

    let outcome = publish_with_lock(
        db,
        memory_dir,
        secrets,
        "memory: stage episode candidates",
        |git, tx| {
            let mut stmt = tx
                .prepare(
                    "SELECT episode_id, title, goal, summary_md, verified_level,
                            user_corrections_json, git_commits_json
                     FROM episodes
                     WHERE deleted_at IS NULL
                     ORDER BY created_at DESC, episode_id LIMIT 500",
                )
                .map_err(|e| CoreError::Internal(e.to_string()))?;
            struct EpItem {
                id: String,
                title: String,
                goal: String,
                summary: String,
                verified_level: String,
                corrections: Vec<String>,
            }
            struct Cluster {
                repo_scope: String,
                keywords: Vec<String>,
                items: Vec<EpItem>,
            }
            let private_domain = format!("bot:{}", scope_hash(bot_id));
            let mut clusters: HashMap<String, Cluster> = HashMap::new();

            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, Option<String>>(5)?,
                        r.get::<_, Option<String>>(6)?,
                    ))
                })
                .map_err(|e| CoreError::Internal(e.to_string()))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| CoreError::Internal(e.to_string()))?;
            drop(stmt);

            for (ep_id, title, goal, summary, level, corr_json, commits_json) in rows {
                let Some((owner, scope, canonical)) =
                    parse_episode_scope_from_commits(commits_json.as_deref())
                else {
                    continue;
                };
                if owner != bot_id {
                    continue;
                }
                if scope == "bot_private" {
                    if let Some(ref cid) = canonical
                        && !allowed.contains(cid.as_str())
                    {
                        continue;
                    }
                } else if scope == "repo_shared" {
                    let Some(ref cid) = canonical else {
                        continue;
                    };
                    if !allowed.contains(cid.as_str()) {
                        continue;
                    }
                } else {
                    continue;
                }
                let repo_scope = if scope == "repo_shared"
                    && let Some(ref cid) = canonical
                {
                    cid.clone()
                } else if let Some(ref cid) = canonical {
                    format!("{private_domain}:{cid}")
                } else {
                    private_domain.clone()
                };
                let mut kw: Vec<String> = extract_keywords(&format!("{title} {goal}"))
                    .into_iter()
                    .filter(|w| w.len() <= 64)
                    .take(2)
                    .collect();
                kw.sort();
                let key = json!([bot_id, scope, canonical, kw]).to_string();
                let entry = clusters.entry(key).or_insert_with(|| Cluster {
                    repo_scope,
                    keywords: if kw.is_empty() {
                        vec!["general".to_string()]
                    } else {
                        kw.clone()
                    },
                    items: Vec::new(),
                });
                entry.items.push(EpItem {
                    id: ep_id,
                    title,
                    goal,
                    summary,
                    verified_level: level,
                    corrections: parse_string_list(corr_json.as_deref()),
                });
            }

            let mut cluster_keys: Vec<String> = clusters.keys().cloned().collect();
            cluster_keys.sort();
            let mut created = Vec::new();
            let clean = |s: &str| redact_text(s, secrets);

            for cluster_key in cluster_keys {
                let cluster = clusters.get(&cluster_key).unwrap();
                let verified_items: Vec<&EpItem> = cluster
                    .items
                    .iter()
                    .filter(|e| e.verified_level == "verified")
                    .collect();
                let corr_items: Vec<&EpItem> = cluster
                    .items
                    .iter()
                    .filter(|e| !e.corrections.is_empty())
                    .collect();
                if verified_items.len() < min_verified && corr_items.is_empty() {
                    continue;
                }
                let selected: Vec<&EpItem> = if verified_items.len() >= min_verified {
                    verified_items.into_iter().take(100).collect()
                } else {
                    corr_items.into_iter().take(100).collect()
                };
                let mut next_ids: Vec<String> = selected.iter().map(|e| e.id.clone()).collect();
                next_ids.sort();
                next_ids.dedup();

                let skill_slug = derive_slug(&cluster.repo_scope, &cluster.keywords, &cluster_key);
                let prev_sources: Option<String> = tx
                    .query_row(
                        "SELECT source_episodes_json FROM skills_registry
                         WHERE skill_slug = ?1 ORDER BY version DESC LIMIT 1",
                        params![skill_slug],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| CoreError::Internal(e.to_string()))?;
                if let Some(prev_json) = prev_sources {
                    let mut prev_ids = parse_string_list(Some(&prev_json));
                    prev_ids.sort();
                    if prev_ids == next_ids {
                        continue;
                    }
                }
                let max_ver: Option<i64> = tx
                    .query_row(
                        "SELECT MAX(version) FROM skills_registry WHERE skill_slug = ?1",
                        params![skill_slug],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| CoreError::Internal(e.to_string()))?
                    .flatten();
                let version = max_ver.unwrap_or(0) + 1;

                let combined = selected
                    .iter()
                    .map(|e| format!("{}\n{}\n{}", e.title, e.goal, e.summary))
                    .collect::<Vec<_>>()
                    .join("\n");
                let artifact_kind = classify_artifact_kind(&combined);
                let mut triggers = cluster.keywords.clone();
                let title_text = selected
                    .iter()
                    .map(|e| e.title.as_str())
                    .collect::<Vec<_>>()
                    .join(" ");
                for kw in extract_keywords(&title_text) {
                    if kw.len() <= 64 && !triggers.contains(&kw) {
                        triggers.push(kw);
                    }
                }
                triggers.truncate(6);
                let trigger_keywords: Vec<String> = triggers
                    .into_iter()
                    .map(|k| clean(&k).to_lowercase())
                    .collect();

                let now = now_ms();
                let title: String = clean(&selected[0].title).chars().take(256).collect();
                let summary: String = clean(
                    &selected
                        .iter()
                        .map(|e| {
                            let s: String = e.summary.chars().take(240).collect();
                            format!("- {}: {s}", e.title)
                        })
                        .collect::<Vec<_>>()
                        .join("\n"),
                )
                .chars()
                .take(8000)
                .collect();
                let corrections_text = selected
                    .iter()
                    .flat_map(|e| e.corrections.iter())
                    .map(|c| format!("- {}", clean(c)))
                    .collect::<Vec<_>>()
                    .join("\n");

                let manifest = CandidateManifest {
                    skill_slug: skill_slug.clone(),
                    version,
                    artifact_kind: artifact_kind.to_string(),
                    repo_scope: clean(&cluster.repo_scope),
                    title: title.clone(),
                    summary: summary.clone(),
                    oracle_cmd: default_oracle.to_string(),
                    trigger_keywords: trigger_keywords.clone(),
                    source_episodes: next_ids.clone(),
                    created_at: now,
                };
                let rel_dir = format!("skills/_candidates/{skill_slug}/v{version}");
                let abs_dir = git.root.join(&rel_dir);
                assert_candidate_write_path(git.root, &abs_dir.join("manifest.json"))?;

                let mut skill_md_lines = vec![
                    format!("# {title}"),
                    String::new(),
                    format!("- **Slug**: `{skill_slug}` (v{version})"),
                    format!("- **Kind**: `{artifact_kind}`"),
                    format!("- **Repo Scope**: `{}`", manifest.repo_scope),
                    format!("- **Oracle**: `{default_oracle}`"),
                    format!("- **Triggers**: {}", trigger_keywords.join(", ")),
                    String::new(),
                    "## Summary".to_string(),
                    String::new(),
                    summary,
                ];
                if !corrections_text.is_empty() {
                    skill_md_lines.push(String::new());
                    skill_md_lines.push("## Details".to_string());
                    skill_md_lines.push(String::new());
                    skill_md_lines.push(
                        format!("### User Corrections\n{corrections_text}")
                            .chars()
                            .take(32_000)
                            .collect(),
                    );
                }
                let skill_md = format!("{}\n", skill_md_lines.join("\n"));
                let oracle_sh = format!("#!/usr/bin/env sh\nset -eu\n{default_oracle}\n");
                let manifest_json = format!(
                    "{}\n",
                    serde_json::to_string_pretty(&manifest)
                        .map_err(|e| CoreError::Internal(e.to_string()))?
                );

                atomic_write_candidate_file(
                    git.root,
                    &abs_dir.join("manifest.json"),
                    &manifest_json,
                    0o600,
                )?;
                atomic_write_candidate_file(git.root, &abs_dir.join("SKILL.md"), &skill_md, 0o600)?;
                atomic_write_candidate_file(
                    git.root,
                    &abs_dir.join("oracle.sh"),
                    &oracle_sh,
                    0o700,
                )?;

                let manifest_path = format!("{rel_dir}/manifest.json");
                let source_json = serde_json::to_string(&next_ids)
                    .map_err(|e| CoreError::Internal(e.to_string()))?;
                tx.execute(
                    "INSERT INTO skills_registry(
                        skill_slug, version, artifact_kind, repo_scope, status,
                        oracle_cmd, manifest_path, source_episodes_json, created_at
                     ) VALUES (?1,?2,?3,?4,'candidate',?5,?6,?7,?8)",
                    params![
                        skill_slug,
                        version,
                        artifact_kind,
                        manifest.repo_scope,
                        default_oracle,
                        manifest_path,
                        source_json,
                        now as i64
                    ],
                )
                .map_err(|e| CoreError::Internal(e.to_string()))?;

                created.push(SkillRegistryEntry {
                    skill_slug,
                    version,
                    artifact_kind: artifact_kind.to_string(),
                    repo_scope: manifest.repo_scope,
                    status: "candidate".to_string(),
                    oracle_cmd: default_oracle.to_string(),
                    manifest_path,
                    source_episodes_json: source_json,
                    created_at: now as i64,
                });
            }

            // Candidate packages live under `_candidates/` and are NOT committed until adopted.
            Ok(PublishPlan {
                value: created,
                edits: Vec::new(),
            })
        },
    )?;

    Ok(json!({ "candidates": outcome.value }))
}

pub fn evaluate_candidate(
    db: &DbHandle,
    memory_dir: &Path,
    skill_slug: &str,
    version: i64,
    secrets: &[String],
) -> CoreResult<Value> {
    if !is_valid_skill_slug(skill_slug) || version < 1 {
        return Err(CoreError::InvalidInput("Invalid skill_slug or version".into()));
    }
    let reg = db.with_conn(|conn| {
        conn.query_row(
            "SELECT skill_slug, version, artifact_kind, repo_scope, status,
                    oracle_cmd, manifest_path, source_episodes_json, created_at
             FROM skills_registry WHERE skill_slug = ?1 AND version = ?2",
            params![skill_slug, version],
            |r| {
                Ok(SkillRegistryEntry {
                    skill_slug: r.get(0)?,
                    version: r.get(1)?,
                    artifact_kind: r.get(2)?,
                    repo_scope: r.get(3)?,
                    status: r.get(4)?,
                    oracle_cmd: r.get(5)?,
                    manifest_path: r.get(6)?,
                    source_episodes_json: r.get(7)?,
                    created_at: r.get(8)?,
                })
            },
        )
        .optional()
        .map_err(|e| CoreError::Internal(e.to_string()))
    })?;

    let empty = |reason: &str| {
        json!({
            "passed": false,
            "reason": reason,
            "skillSlug": skill_slug,
            "version": version,
            "positiveTotal": 0,
            "positivePassed": 0,
            "negativeTotal": 0,
            "falsePositives": 0,
            "passRate": 0.0,
            "oracleOutputs": [],
        })
    };

    let Some(reg) = reg else {
        return Ok(empty("candidate_not_found"));
    };
    if reg.oracle_cmd.trim().is_empty() {
        return Ok(empty("missing_oracle_cmd"));
    }
    let manifest_abs = memory_dir.join(&reg.manifest_path);
    let manifest_raw = match read_bot_file_under(memory_dir, &manifest_abs) {
        Ok(Some(raw)) => raw,
        _ => return Ok(empty("invalid_manifest")),
    };
    let manifest: CandidateManifest = match serde_json::from_str(&manifest_raw) {
        Ok(m) => m,
        Err(_) => return Ok(empty("invalid_manifest")),
    };
    if manifest.oracle_cmd.trim().is_empty() {
        return Ok(empty("missing_oracle_cmd"));
    }

    let samples: Vec<(String, String, String, String)> = db.with_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT repo_scope, kind, prompt_text, fixture_files_json
                 FROM evolution_holdout_samples WHERE skill_slug = ?1 ORDER BY created_at ASC",
            )
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        let rows = stmt
            .query_map(params![reg.skill_slug], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .map_err(|e| CoreError::Internal(e.to_string()))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        Ok(rows)
    })?;

    let positives: Vec<_> = samples.iter().filter(|s| s.1 == "positive").collect();
    let negatives: Vec<_> = samples.iter().filter(|s| s.1 == "negative").collect();
    if positives.is_empty() {
        return Ok(empty("no_positive_samples"));
    }

    let false_positives = negatives
        .iter()
        .filter(|n| matches_trigger(&manifest, &n.0, &n.2))
        .count();
    if false_positives > 0 {
        return Ok(json!({
            "passed": false,
            "reason": "negative_sample_false_positive",
            "skillSlug": reg.skill_slug,
            "version": reg.version,
            "positiveTotal": positives.len(),
            "positivePassed": 0,
            "negativeTotal": negatives.len(),
            "falsePositives": false_positives,
            "passRate": 0.0,
            "oracleOutputs": [],
        }));
    }

    let mut positive_passed = 0usize;
    let mut oracle_outputs = Vec::new();
    for pos in &positives {
        if !matches_trigger(&manifest, &pos.0, &pos.2) {
            return Ok(json!({
                "passed": false,
                "reason": "positive_sample_missed",
                "skillSlug": reg.skill_slug,
                "version": reg.version,
                "positiveTotal": positives.len(),
                "positivePassed": positive_passed,
                "negativeTotal": negatives.len(),
                "falsePositives": 0,
                "passRate": positive_passed as f64 / positives.len() as f64,
                "oracleOutputs": oracle_outputs,
            }));
        }
        let fixtures: BTreeMap<String, String> =
            serde_json::from_str(&pos.3).unwrap_or_default();
        let exec = run_oracle_in_isolation(
            &manifest.oracle_cmd,
            &fixtures,
            secrets,
            Duration::from_secs(15),
        )?;
        let passed = exec.get("passed").and_then(Value::as_bool).unwrap_or(false);
        oracle_outputs.push(exec);
        if !passed {
            return Ok(json!({
                "passed": false,
                "reason": "oracle_failed",
                "skillSlug": reg.skill_slug,
                "version": reg.version,
                "positiveTotal": positives.len(),
                "positivePassed": positive_passed,
                "negativeTotal": negatives.len(),
                "falsePositives": 0,
                "passRate": positive_passed as f64 / positives.len() as f64,
                "oracleOutputs": oracle_outputs,
            }));
        }
        positive_passed += 1;
    }

    let pass_rate = positive_passed as f64 / positives.len() as f64;
    let proposal_id = format!(
        "prop_{}_v{}_{}",
        reg.skill_slug,
        reg.version,
        &Uuid::new_v4().to_string()[..8]
    );
    let now_i64 = now_ms() as i64;
    let source_episodes: Value =
        serde_json::from_str(&reg.source_episodes_json).unwrap_or_else(|_| json!([]));
    let payload = json!({
        "proposal_id": proposal_id,
        "skill_slug": reg.skill_slug,
        "version": reg.version,
        "artifact_kind": reg.artifact_kind,
        "repo_scope": reg.repo_scope,
        "holdout_pass_rate": format!("{}% ({positive_passed}/{})", (pass_rate * 100.0).round() as i64, positives.len()),
        "source_episodes": source_episodes,
        "summary": manifest.summary,
    });
    let title = format!("成长提案: {} v{}", reg.skill_slug, reg.version);

    db.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        tx.execute(
            "UPDATE skills_registry SET status = 'shadow' WHERE skill_slug = ?1 AND version = ?2",
            params![reg.skill_slug, reg.version],
        )
        .map_err(|e| CoreError::Internal(e.to_string()))?;
        tx.execute(
            "INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, mail_state, version, created_at, updated_at)
             VALUES (?1, NULL, 'skill_proposal', 'needs_you', ?2, ?3, 'owed', 1, ?4, ?4)",
            params![proposal_id, title, payload.to_string(), now_i64],
        )
        .map_err(|e| CoreError::Internal(e.to_string()))?;
        tx.commit().map_err(|e| CoreError::Internal(e.to_string()))?;
        Ok(())
    })?;

    Ok(json!({
        "passed": true,
        "reason": "passed",
        "skillSlug": reg.skill_slug,
        "version": reg.version,
        "positiveTotal": positives.len(),
        "positivePassed": positive_passed,
        "negativeTotal": negatives.len(),
        "falsePositives": 0,
        "passRate": pass_rate,
        "proposalItemId": proposal_id,
        "oracleOutputs": oracle_outputs,
    }))
}

pub fn adopt_candidate(
    db: &DbHandle,
    memory_dir: &Path,
    skill_slug: &str,
    version: i64,
    repo_scope: &str,
    secrets: &[String],
) -> CoreResult<Value> {
    if !is_valid_skill_slug(skill_slug) || version < 1 {
        return Err(CoreError::InvalidInput("Invalid skill_slug or version".into()));
    }
    let rel_official_dir = format!("skills/{skill_slug}/v{version}");
    let subject = format!("memory: adopt {skill_slug} v{version}");
    let outcome = publish_with_lock(db, memory_dir, secrets, &subject, |git, tx| {
        let status: Option<String> = tx
            .query_row(
                "SELECT status FROM skills_registry WHERE skill_slug = ?1 AND version = ?2",
                params![skill_slug, version],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        let Some(status) = status else {
            return Err(CoreError::NotFound(format!(
                "Candidate not found: {skill_slug} v{version}"
            )));
        };
        if status != "shadow" {
            return Err(CoreError::Conflict {
                code: "candidate_not_shadow",
                message: format!(
                    "Candidate must pass holdout evaluation (shadow) before adoption; current status={status}"
                ),
            });
        }
        let candidate_dir = git
            .root
            .join("skills")
            .join("_candidates")
            .join(skill_slug)
            .join(format!("v{version}"));
        let mut edits = Vec::new();
        for name in ["manifest.json", "SKILL.md", "oracle.sh"] {
            let after = read_bot_file_under(git.root, &candidate_dir.join(name))?;
            let Some(after) = after else {
                if name == "manifest.json" {
                    return Err(CoreError::NotFound(format!("Candidate file missing: {name}")));
                }
                continue;
            };
            let rel_path = format!("{rel_official_dir}/{name}");
            let before = read_memory_file(git.root, &rel_path)?;
            edits.push(MemoryFileEdit {
                path: rel_path,
                before,
                after: Some(after),
            });
        }
        let now_i64 = now_ms() as i64;
        tx.execute(
            "UPDATE skills_registry SET status = 'archived'
             WHERE skill_slug = ?1 AND status = 'active' AND version != ?2",
            params![skill_slug, version],
        )
        .map_err(|e| CoreError::Internal(e.to_string()))?;
        tx.execute(
            "UPDATE skills_registry SET status = 'active', manifest_path = ?1
             WHERE skill_slug = ?2 AND version = ?3",
            params![format!("{rel_official_dir}/manifest.json"), skill_slug, version],
        )
        .map_err(|e| CoreError::Internal(e.to_string()))?;

        let existing = load_grant_in(tx, skill_slug, repo_scope)?;
        let next_level = existing.level.max(2);
        tx.execute(
            "INSERT INTO autonomy_grants(
                skill_slug, repo_scope, level, active_version, total_runs,
                consecutive_clean_passes, oracle_pass_count, user_override_count,
                rollback_count, updated_at
             ) VALUES (?1, ?2, ?3, ?4, 0, 0, 0, 0, 0, ?5)
             ON CONFLICT(skill_slug, repo_scope) DO UPDATE SET
                level = excluded.level,
                active_version = excluded.active_version,
                consecutive_clean_passes = 0,
                updated_at = excluded.updated_at",
            params![skill_slug, repo_scope, next_level, version, now_i64],
        )
        .map_err(|e| CoreError::Internal(e.to_string()))?;

        let grant = load_grant_in(tx, skill_slug, repo_scope)?;
        Ok(PublishPlan { value: grant, edits })
    })?;
    serde_json::to_value(outcome.value).map_err(|e| CoreError::Internal(e.to_string()))
}

pub fn approve_promotion(
    db: &DbHandle,
    skill_slug: &str,
    repo_scope: &str,
    target_level: i64,
) -> CoreResult<Value> {
    if !matches!(target_level, 3 | 4) {
        return Err(CoreError::InvalidInput(format!(
            "target_level must be 3 or 4, got {target_level}"
        )));
    }
    db.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        let grant = load_grant_in(&tx, skill_slug, repo_scope)?;
        let deny = |reason: String| -> CoreResult<Value> {
            Ok(json!({ "promoted": false, "reason": reason, "grant": grant }))
        };

        if target_level == 3 {
            if grant.level != 2 {
                return deny(format!(
                    "must_be_L2_to_promote_to_L3 (current=L{})",
                    grant.level
                ));
            }
            if grant.consecutive_clean_passes < 3 {
                return deny(format!(
                    "requires_3_consecutive_clean_passes (have={})",
                    grant.consecutive_clean_passes
                ));
            }
        } else {
            if grant.level != 3 {
                return deny(format!(
                    "must_be_L3_to_promote_to_L4 (current=L{})",
                    grant.level
                ));
            }
            if grant.consecutive_clean_passes < 5 {
                return deny(format!(
                    "requires_5_consecutive_clean_passes (have={})",
                    grant.consecutive_clean_passes
                ));
            }
            let mut stmt = tx
                .prepare(
                    "SELECT rewrite_ratio, oracle_passed FROM evolution_runs
                     WHERE skill_slug = ?1 AND repo_scope = ?2
                     ORDER BY created_at DESC LIMIT 5",
                )
                .map_err(|e| CoreError::Internal(e.to_string()))?;
            let recent: Vec<(f64, i64)> = stmt
                .query_map(params![skill_slug, repo_scope], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(|e| CoreError::Internal(e.to_string()))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| CoreError::Internal(e.to_string()))?;
            drop(stmt);
            let max_rewrite = recent.iter().fold(0.0_f64, |acc, r| acc.max(r.0));
            if recent.iter().any(|r| r.1 != 1) || max_rewrite >= 0.10 {
                return deny("rewrite_ratio_or_oracle_threshold_not_met".to_string());
            }
        }

        tx.execute(
            "UPDATE autonomy_grants SET level = ?1, consecutive_clean_passes = 0, updated_at = ?2
             WHERE skill_slug = ?3 AND repo_scope = ?4",
            params![target_level, now_ms() as i64, skill_slug, repo_scope],
        )
        .map_err(|e| CoreError::Internal(e.to_string()))?;
        let updated = load_grant_in(&tx, skill_slug, repo_scope)?;
        tx.commit().map_err(|e| CoreError::Internal(e.to_string()))?;
        Ok(json!({ "promoted": true, "reason": "promoted", "grant": updated }))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::episode_scope_record;
    use crate::memory_ops::{EpisodeInput, distill_episode};

    #[test]
    fn propose_evaluate_adopt_and_promote_lifecycle() {
        let root = std::env::temp_dir().join(format!("herdr-evo-{}", Uuid::new_v4()));
        let memory_dir = root.join("memory");
        let db = DbHandle::open_in_memory().unwrap();
        let secrets = Vec::new();
        let repo_id = "0123456789abcdef";

        for (id, title) in [("ep_1", "Cargo test retry"), ("ep_2", "Cargo test retry")] {
            distill_episode(
                &db,
                &memory_dir,
                &secrets,
                EpisodeInput {
                    episode_id: id.to_string(),
                    host_id: "h1".to_string(),
                    space_id: None,
                    repo_slug: Some("demo".to_string()),
                    harness: "claude".to_string(),
                    title: title.to_string(),
                    goal: "stabilize cargo test".to_string(),
                    summary_md: "run cargo test with --test-threads=1".to_string(),
                    pitfalls_md: None,
                    verified_level: "verified".to_string(),
                    user_corrections: Vec::new(),
                    git_commits: vec![episode_scope_record(
                        "main",
                        "repo_shared",
                        Some(repo_id),
                        "transcript",
                    )],
                    created_at: 1_700_000_000_000,
                },
            )
            .unwrap();
        }

        let proposed = propose_candidates(
            &db,
            &memory_dir,
            "main",
            &[repo_id.to_string()],
            &secrets,
        )
        .unwrap();
        let cands = proposed["candidates"].as_array().unwrap();
        assert_eq!(cands.len(), 1);
        let slug = cands[0]["skill_slug"].as_str().unwrap().to_string();
        let ver = cands[0]["version"].as_i64().unwrap();
        assert!(memory_dir.join(format!("skills/_candidates/{slug}/v{ver}/manifest.json")).is_file());

        // Candidate boundary rejects writes outside _candidates.
        assert!(assert_candidate_write_path(&memory_dir, &memory_dir.join("skills/evil/SKILL.md")).is_err());

        // Seed holdout sample matching trigger keyword and creating SKILL.md fixture.
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO evolution_holdout_samples(sample_id, skill_slug, repo_scope, kind, prompt_text, expected_trigger, fixture_files_json, source, created_at)
                 VALUES ('hs_1', ?1, ?2, 'positive', 'please stabilize cargo test', 1, '{\"SKILL.md\":\"ok\"}', 'holdout', 1)",
                params![slug, repo_id],
            ).unwrap();
            Ok(())
        }).unwrap();

        let eval = evaluate_candidate(&db, &memory_dir, &slug, ver, &secrets).unwrap();
        assert_eq!(eval["passed"], true);
        assert_eq!(eval["reason"], "passed");

        let adopted = adopt_candidate(&db, &memory_dir, &slug, ver, repo_id, &secrets).unwrap();
        assert_eq!(adopted["level"], 2);
        assert!(memory_dir.join(format!("skills/{slug}/v{ver}/manifest.json")).is_file());

        // Not enough clean passes yet -> denied.
        let denied = approve_promotion(&db, &slug, repo_id, 3).unwrap();
        assert_eq!(denied["promoted"], false);

        db.with_conn(|conn| {
            conn.execute(
                "UPDATE autonomy_grants SET consecutive_clean_passes = 3 WHERE skill_slug = ?1 AND repo_scope = ?2",
                params![slug, repo_id],
            ).unwrap();
            Ok(())
        }).unwrap();
        let promoted = approve_promotion(&db, &slug, repo_id, 3).unwrap();
        assert_eq!(promoted["promoted"], true);
        assert_eq!(promoted["grant"]["level"], 3);

        let listed = list_skills_and_grants(&db).unwrap();
        assert_eq!(listed["skills"].as_array().unwrap().len(), 1);
        assert_eq!(listed["grants"].as_array().unwrap().len(), 1);

        let _ = fs::remove_dir_all(&root);
    }
}
