use std::env;

use herdr_bot_core::{
    DbHandle, MemoryAccess, MemorySearchOptions, RepositoryScope, adopt_candidate,
    approve_promotion, backfill_transcripts, collect_runtime_secrets, describe_bot,
    ensure_private_directory, evaluate_candidate, find_bot_directory, forget_episode, get_stats,
    list_skills_and_grants, load_bot_config, propose_candidates, reconcile_memory_on_startup,
    repo_pitfalls_in, repository_slug, rollback_memory_commit, run_memory_gc, run_reflection,
    sanitize_repo_slug, search_memory_in, try_canonical_repo_id, undo_last_memory_commit,
};
use herdr_bot_protocol::{default_config_dir, default_state_dir};
use serde_json::json;

use crate::flags::{env_map, home_dir, parse_flags, resolve_path, write_json};

fn open_bot_env() -> Result<(herdr_bot_core::BotConfig, DbHandle, Vec<String>, RepositoryScope), String> {
    let env = env_map();
    let bot_id = env
        .get("HERDR_BOT_ID")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "main".to_string());
    let state_dir = default_state_dir();
    let config_dir = default_config_dir();
    ensure_private_directory(&state_dir).map_err(|e| e.to_string())?;
    let config = load_bot_config(&config_dir, &state_dir, &bot_id).map_err(|e| e.to_string())?;
    let secrets = collect_runtime_secrets(&config, &env);
    let db = DbHandle::open(&config.db_path).map_err(|e| e.to_string())?;
    let cwd = env::current_dir().unwrap_or_else(|_| config.home.clone());
    let scope = match find_bot_directory(&config_dir, &bot_id)
        .and_then(|dir| describe_bot(&dir, &bot_id).ok())
    {
        Some(desc) => RepositoryScope::for_bot(&config, &desc, &cwd),
        None => RepositoryScope::new(if bot_id == "main" { None } else { Some(&[]) }, &[(cwd, None)]),
    };
    Ok((config, db, secrets, scope))
}

pub fn run_mem_command(args: &[String]) -> Result<i32, String> {
    let Some(sub) = args.first().map(String::as_str) else {
        return Err("Usage: hc-bot mem <backfill|search|forget|undo|reflect|gc|rollback>".into());
    };
    let parsed = parse_flags(&args[1..]);
    let (config, db, secrets, scope) = open_bot_env()?;

    match sub {
        "backfill" => {
            let days: u32 = parsed
                .first("days")
                .unwrap_or("14")
                .parse()
                .map_err(|_| "Invalid --days".to_string())?;
            if days > 36_500 {
                return Err("--days must be <= 36500".into());
            }
            let result = backfill_transcripts(&db, &config, days, &home_dir())
                .map_err(|e| e.to_string())?;
            write_json(&json!({
                "files": result.files,
                "imported": result.imported,
                "skipped": result.skipped,
            }));
            Ok(0)
        }
        "search" => {
            reconcile_memory_on_startup(&db, &config.memory_dir, &secrets)
                .map_err(|e| e.to_string())?;
            let limit: usize = parsed
                .first("limit")
                .unwrap_or("10")
                .parse()
                .map_err(|_| "Invalid --limit".to_string())?;
            if !(1..=200).contains(&limit) {
                return Err("--limit must be between 1 and 200".into());
            }
            let query = parsed.positional.join(" ").trim().to_string();
            let repo_slug = parsed.first("repo").and_then(sanitize_repo_slug);
            let canonical = scope.resolve(repo_slug.as_deref());
            let access = MemoryAccess {
                bot_id: &config.bot_id,
                allowed_repo_ids: scope.ids.as_deref(),
            };
            let hits = db
                .with_conn(|conn| {
                    search_memory_in(
                        conn,
                        &MemorySearchOptions {
                            query: &query,
                            repo_slug: repo_slug.as_deref(),
                            canonical_repo_id: canonical.as_deref(),
                            limit,
                            only_repo: false,
                            pitfalls_only: false,
                        },
                        &access,
                        &secrets,
                    )
                })
                .map_err(|e| e.to_string())?;
            let items: Vec<_> = hits
                .into_iter()
                .map(|h| {
                    json!({
                        "episode_id": h.episode_id,
                        "title": h.title,
                        "repo_slug": h.repo_slug,
                        "verified_level": h.verified_level,
                        "summary_md": h.summary_md,
                        "pitfalls_md": h.pitfalls_md,
                        "md_path": h.md_path,
                        "created_at": h.created_at,
                        "score": h.score,
                    })
                })
                .collect();
            write_json(&json!({ "hits": items }));
            Ok(0)
        }
        "forget" => {
            let Some(episode_id) = parsed.positional.first() else {
                return Err("Usage: hc-bot mem forget <episode_id>".into());
            };
            let forgotten = forget_episode(&db, &config.memory_dir, &secrets, episode_id)
                .map_err(|e| e.to_string())?;
            write_json(&json!({ "ok": true, "episode_id": episode_id, "forgotten": forgotten }));
            Ok(0)
        }
        "undo" => {
            let undone = undo_last_memory_commit(&db, &config.memory_dir, &secrets)
                .map_err(|e| e.to_string())?;
            write_json(&json!({ "ok": true, "undone": undone }));
            Ok(0)
        }
        "reflect" => {
            if !parsed.positional.is_empty() || !parsed.flags.is_empty() {
                return Err("Usage: hc-bot mem reflect".into());
            }
            let res = run_reflection(
                &db,
                &config.config_dir,
                &config.memory_dir,
                &config.bot_id,
                &secrets,
            )
            .map_err(|e| e.to_string())?;
            write_json(&merge_ok(res));
            Ok(0)
        }
        "gc" => {
            if !parsed.positional.is_empty() || !parsed.flags.is_empty() {
                return Err("Usage: hc-bot mem gc".into());
            }
            let res = run_memory_gc(&db, &config.config_dir, &config.memory_dir, &secrets)
                .map_err(|e| e.to_string())?;
            write_json(&merge_ok(res));
            Ok(0)
        }
        "rollback" => {
            if parsed.positional.len() != 1 || !parsed.flags.is_empty() {
                return Err("Usage: hc-bot mem rollback <commit>".into());
            }
            let res = rollback_memory_commit(
                &db,
                &config.memory_dir,
                &secrets,
                &parsed.positional[0],
            )
            .map_err(|e| e.to_string())?;
            write_json(&merge_ok(res));
            Ok(0)
        }
        _ => Err("Usage: hc-bot mem <backfill|search|forget|undo|reflect|gc|rollback>".into()),
    }
}

pub fn run_recall_command(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flags(args);
    let cwd = parsed
        .first("cwd")
        .map(resolve_path)
        .unwrap_or_else(|| env::current_dir().unwrap_or_else(|_| "/".into()));
    let query = parsed.first("query");
    let limit: usize = parsed
        .first("limit")
        .unwrap_or("10")
        .parse()
        .map_err(|_| "Invalid --limit".to_string())?;
    if !(1..=50).contains(&limit) {
        return Err("--limit must be between 1 and 50".into());
    }
    let (config, db, secrets, scope) = open_bot_env()?;
    let slug = repository_slug(&cwd);
    let canonical = try_canonical_repo_id(&cwd).filter(|cid| scope.permits(cid));
    let access = MemoryAccess {
        bot_id: &config.bot_id,
        allowed_repo_ids: scope.ids.as_deref(),
    };
    let (pitfalls, user_corrections, episodes) = db
        .with_conn(|conn| {
            let (pitfalls, corrections) = repo_pitfalls_in(
                conn,
                (!slug.is_empty()).then_some(slug.as_str()),
                canonical.as_deref(),
                limit,
                &access,
                &secrets,
            )?;
            let episodes = match query {
                Some(q) if !q.trim().is_empty() => search_memory_in(
                    conn,
                    &MemorySearchOptions {
                        query: q.trim(),
                        repo_slug: (!slug.is_empty()).then_some(slug.as_str()),
                        canonical_repo_id: canonical.as_deref(),
                        limit,
                        only_repo: false,
                        pitfalls_only: false,
                    },
                    &access,
                    &secrets,
                )?,
                _ => Vec::new(),
            };
            Ok((pitfalls, corrections, episodes))
        })
        .map_err(|e| e.to_string())?;

    let ep_json: Vec<_> = episodes
        .into_iter()
        .map(|h| {
            json!({
                "episode_id": h.episode_id,
                "title": h.title,
                "repo_slug": h.repo_slug,
                "verified_level": h.verified_level,
                "summary_md": h.summary_md,
                "pitfalls_md": h.pitfalls_md,
                "md_path": h.md_path,
                "created_at": h.created_at,
                "score": h.score,
            })
        })
        .collect();
    let user_preferences = std::fs::read_to_string(config.memory_dir.join("USER.md"))
        .map(|s| herdr_bot_core::redact_text(&s, &secrets))
        .unwrap_or_default();
    let knowledge_md = (!slug.is_empty())
        .then(|| std::fs::read_to_string(config.memory_dir.join(format!("knowledge/{slug}.md"))).ok())
        .flatten()
        .map(|s| herdr_bot_core::redact_text(&s, &secrets))
        .unwrap_or_default();

    write_json(&json!({
        "repo_slug": (!slug.is_empty()).then_some(slug),
        "pitfalls": pitfalls,
        "user_corrections": user_corrections,
        "knowledge_md": knowledge_md,
        "episodes": ep_json,
        "user_preferences": user_preferences,
    }));
    Ok(0)
}

pub fn run_stats_command(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flags(args);
    let (_, db, _, _) = open_bot_env()?;
    let stats = get_stats(&db, parsed.first("repo")).map_err(|e| e.to_string())?;
    write_json(&stats);
    Ok(0)
}

pub fn run_skill_command(args: &[String]) -> Result<i32, String> {
    let Some(sub) = args.first().map(String::as_str) else {
        return Err("Usage: hc-bot skill <list|propose|evaluate|adopt|promote>".into());
    };
    let parsed = parse_flags(&args[1..]);
    let (config, db, secrets, scope) = open_bot_env()?;

    match sub {
        "list" => {
            let res = list_skills_and_grants(&db).map_err(|e| e.to_string())?;
            write_json(&res);
            Ok(0)
        }
        "propose" => {
            let allowed = scope.ids.unwrap_or_default();
            let proposed = propose_candidates(
                &db,
                &config.memory_dir,
                &config.bot_id,
                &allowed,
                &secrets,
            )
            .map_err(|e| e.to_string())?;
            write_json(&json!({ "proposed": proposed }));
            Ok(0)
        }
        "evaluate" => {
            let Some(slug) = parsed.positional.first() else {
                return Err("Usage: hc-bot skill evaluate <slug> <version>".into());
            };
            let version: i64 = parsed
                .positional
                .get(1)
                .and_then(|v| v.parse().ok())
                .filter(|&v| v > 0)
                .ok_or_else(|| "Usage: hc-bot skill evaluate <slug> <version>".to_string())?;
            let res = evaluate_candidate(&db, &config.memory_dir, slug, version, &secrets)
                .map_err(|e| e.to_string())?;
            write_json(&res);
            Ok(0)
        }
        "adopt" => {
            let Some(slug) = parsed.positional.first() else {
                return Err("Usage: hc-bot skill adopt <slug> <version> [--repo <scope>]".into());
            };
            let version: i64 = parsed
                .positional
                .get(1)
                .and_then(|v| v.parse().ok())
                .filter(|&v| v > 0)
                .ok_or_else(|| "Usage: hc-bot skill adopt <slug> <version> [--repo <scope>]".to_string())?;
            let repo_scope = parsed.first("repo").unwrap_or("*");
            let grant = adopt_candidate(&db, &config.memory_dir, slug, version, repo_scope, &secrets)
                .map_err(|e| e.to_string())?;
            write_json(&json!({ "ok": true, "grant": grant }));
            Ok(0)
        }
        "promote" => {
            let Some(slug) = parsed.positional.first() else {
                return Err("Usage: hc-bot skill promote <slug> <3|4> [--repo <scope>]".into());
            };
            let level: i64 = parsed
                .positional
                .get(1)
                .and_then(|v| v.parse().ok())
                .filter(|&v| v == 3 || v == 4)
                .ok_or_else(|| "Level must be 3 or 4".to_string())?;
            let repo_scope = parsed.first("repo").unwrap_or("*");
            let res = approve_promotion(&db, slug, repo_scope, level).map_err(|e| e.to_string())?;
            write_json(&res);
            Ok(0)
        }
        _ => Err("Usage: hc-bot skill <list|propose|evaluate|adopt|promote>".into()),
    }
}

fn merge_ok(val: serde_json::Value) -> serde_json::Value {
    match val {
        serde_json::Value::Object(mut map) => {
            map.entry("ok".to_string()).or_insert(json!(true));
            serde_json::Value::Object(map)
        }
        other => json!({ "ok": true, "result": other }),
    }
}
