use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use herdr_bot_protocol::{
    ChatEnsureResponse, ChatEventRecord, ChatTurnRecord, ChatTurnsResponse, CorrectionRecord,
    CorrectionRequest, EventsPage, ModelSelection,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::config::is_valid_bot_id;
use crate::migrate::migrate_database;
use crate::redact::{redact_json, redact_text, sha256_utf16le_hex};
use crate::{CoreError, CoreResult};

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct ChatRow {
    pub chat_id: String,
    pub bot_id: String,
    pub channel: String,
    pub external_thread_id: Option<String>,
    pub scope_space_id: Option<String>,
    pub scope_repo: Option<String>,
    pub title: Option<String>,
    pub frozen_memory_epoch: i64,
    pub archived_at: Option<u64>,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConversationMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone)]
pub struct EnsureChatParams<'a> {
    pub chat_id: &'a str,
    pub bot_id: Option<&'a str>,
    pub channel: Option<&'a str>,
    pub external_thread_id: Option<&'a str>,
    pub scope_space_id: Option<&'a str>,
    pub scope_repo: Option<&'a str>,
}

#[derive(Clone)]
pub struct DbHandle {
    conn: Arc<Mutex<Connection>>,
}

impl DbHandle {
    pub fn open(path: &Path) -> CoreResult<Self> {
        let mut conn = Connection::open(path)
            .map_err(|e| CoreError::Internal(format!("Open SQLite {}: {e}", path.display())))?;
        migrate_database(&mut conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    #[cfg(test)]
    pub fn open_in_memory() -> CoreResult<Self> {
        let mut conn = Connection::open_in_memory()
            .map_err(|e| CoreError::Internal(format!("Open in-memory SQLite: {e}")))?;
        migrate_database(&mut conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn with_conn<F, R>(&self, f: F) -> CoreResult<R>
    where
        F: FnOnce(&mut Connection) -> CoreResult<R>,
    {
        let mut guard = self
            .conn
            .lock()
            .map_err(|_| CoreError::Internal("SQLite mutex poisoned".to_string()))?;
        f(&mut guard)
    }

    pub fn get_chat(&self, chat_id: &str) -> CoreResult<Option<ChatRow>> {
        self.with_conn(|conn| get_chat_in(conn, chat_id))
    }

    pub fn get_turn(&self, turn_id: &str) -> CoreResult<Option<ChatTurnRecord>> {
        self.with_conn(|conn| get_turn_in(conn, turn_id))
    }

    pub fn ensure_chat(&self, params: EnsureChatParams<'_>, secrets: &[String]) -> CoreResult<ChatRow> {
        self.with_conn(|conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(sqlite_err)?;
            let row = ensure_chat_in(&tx, &params, secrets)?;
            tx.commit().map_err(sqlite_err)?;
            Ok(row)
        })
    }

    pub fn ensure_chat_response(
        &self,
        chat_id: &str,
        requested_bot: Option<&str>,
        scope_repo: Option<&str>,
        secrets: &[String],
    ) -> CoreResult<ChatEnsureResponse> {
        self.with_conn(|conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(sqlite_err)?;
            let existing = get_chat_in(&tx, chat_id)?;
            if let (Some(req_b), Some(ex)) = (requested_bot, existing.as_ref())
                && ex.bot_id != req_b
            {
                return Err(CoreError::Conflict {
                    code: "bot_mismatch",
                    message: format!(
                        "Chat {chat_id} belongs to bot {}, not {req_b}",
                        ex.bot_id
                    ),
                });
            }
            let bot_id = requested_bot
                .or_else(|| existing.as_ref().map(|e| e.bot_id.as_str()))
                .unwrap_or("main");
            if existing.is_none()
                || (scope_repo.is_some()
                    && scope_repo != existing.as_ref().and_then(|e| e.scope_repo.as_deref()))
            {
                ensure_chat_in(
                    &tx,
                    &EnsureChatParams {
                        chat_id,
                        bot_id: Some(bot_id),
                        channel: Some("herdr_local"),
                        external_thread_id: None,
                        scope_space_id: None,
                        scope_repo,
                    },
                    secrets,
                )?;
            }
            let last_seq = latest_event_seq_in(&tx, chat_id)?;
            tx.commit().map_err(sqlite_err)?;
            Ok(ChatEnsureResponse {
                ok: true,
                chat_id: chat_id.to_string(),
                bot_id: bot_id.to_string(),
                last_seq,
            })
        })
    }

    pub fn submit_turn(
        &self,
        chat_params: EnsureChatParams<'_>,
        client_msg_id: &str,
        user_text: &str,
        turn_kind: &str,
        secrets: &[String],
    ) -> CoreResult<(ChatRow, ChatTurnRecord, bool)> {
        if chat_params.chat_id.trim().is_empty() || chat_params.chat_id.len() > 512 {
            return Err(CoreError::InvalidInput("Invalid chat_id".to_string()));
        }
        if client_msg_id.trim().is_empty() || client_msg_id.len() > 512 {
            return Err(CoreError::InvalidInput("Invalid client_msg_id".to_string()));
        }
        if !matches!(turn_kind, "user" | "run_summary" | "bot_delegate") {
            return Err(CoreError::InvalidInput(format!(
                "Invalid turn_kind: {turn_kind}"
            )));
        }

        let fingerprint = sha256_utf16le_hex(user_text);
        let redacted_text = redact_text(user_text, secrets);

        self.with_conn(|conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(sqlite_err)?;
            let chat = ensure_chat_in(&tx, &chat_params, secrets)?;

            let existing: Option<(ChatTurnRecord, Option<String>)> = tx
                .query_row(
                    "SELECT t.turn_id, t.chat_id, t.client_msg_id, t.turn_kind, t.status,
                            t.user_text, t.reply_md, t.started_at, t.completed_at, f.fingerprint
                     FROM chat_turns t
                     LEFT JOIN chat_turn_fingerprints f USING(turn_id)
                     WHERE t.chat_id = ?1 AND t.client_msg_id = ?2",
                    params![chat.chat_id, client_msg_id],
                    |row| {
                        Ok((
                            ChatTurnRecord {
                                turn_id: row.get(0)?,
                                chat_id: row.get(1)?,
                                client_msg_id: row.get(2)?,
                                turn_kind: row.get(3)?,
                                status: row.get(4)?,
                                user_text: row.get(5)?,
                                reply_md: row.get(6)?,
                                started_at: row.get::<_, Option<i64>>(7)?.map(|v| v.max(0) as u64),
                                completed_at: row.get::<_, Option<i64>>(8)?.map(|v| v.max(0) as u64),
                            },
                            row.get::<_, Option<String>>(9)?,
                        ))
                    },
                )
                .optional()
                .map_err(sqlite_err)?;

            if let Some((turn, existing_fp)) = existing {
                let mismatch = match existing_fp {
                    Some(fp) => fp != fingerprint,
                    None => turn.user_text != redacted_text,
                };
                if mismatch || turn.turn_kind != turn_kind {
                    return Err(CoreError::Conflict {
                        code: "idempotency_conflict",
                        message: format!(
                            "Idempotency conflict for ({}, {client_msg_id})",
                            chat.chat_id
                        ),
                    });
                }
                tx.commit().map_err(sqlite_err)?;
                return Ok((chat, turn, true));
            }

            let turn_id = format!("turn_{}", Uuid::new_v4());
            tx.execute(
                "INSERT INTO chat_turns (turn_id, chat_id, client_msg_id, user_text, turn_kind, status)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'queued')",
                params![turn_id, chat.chat_id, client_msg_id, redacted_text, turn_kind],
            )
            .map_err(sqlite_err)?;
            tx.execute(
                "INSERT INTO chat_turn_fingerprints (turn_id, fingerprint) VALUES (?1, ?2)",
                params![turn_id, fingerprint],
            )
            .map_err(sqlite_err)?;
            tx.execute(
                "UPDATE chats SET archived_at = NULL WHERE chat_id = ?1 AND archived_at IS NOT NULL",
                params![chat.chat_id],
            )
            .map_err(sqlite_err)?;

            let created = get_turn_in(&tx, &turn_id)?
                .ok_or_else(|| CoreError::Internal("Inserted turn disappeared".to_string()))?;
            tx.commit().map_err(sqlite_err)?;
            Ok((chat, created, false))
        })
    }

    pub fn update_turn_status(
        &self,
        turn_id: &str,
        status: &str,
        started_at: Option<u64>,
        completed_at: Option<u64>,
        reply_md: Option<Option<&str>>,
        secrets: &[String],
    ) -> CoreResult<ChatTurnRecord> {
        self.with_conn(|conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(sqlite_err)?;
            let updated =
                update_turn_status_in(&tx, turn_id, status, started_at, completed_at, reply_md, secrets)?;
            tx.commit().map_err(sqlite_err)?;
            Ok(updated)
        })
    }

    pub fn append_event(
        &self,
        chat_id: &str,
        turn_id: Option<&str>,
        kind: &str,
        payload: &Value,
        secrets: &[String],
    ) -> CoreResult<ChatEventRecord> {
        self.with_conn(|conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(sqlite_err)?;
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
            let ev = append_event_in(&tx, chat_id, turn_id, kind, payload, secrets)?;
            tx.commit().map_err(sqlite_err)?;
            Ok(ev)
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn complete_turn_atomic(
        &self,
        chat_id: &str,
        turn_id: &str,
        status: &str,
        reply_md: Option<&str>,
        completed_at: u64,
        done_payload: &Value,
        secrets: &[String],
    ) -> CoreResult<(ChatTurnRecord, ChatEventRecord)> {
        self.with_conn(|conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(sqlite_err)?;
            let turn = update_turn_status_in(
                &tx,
                turn_id,
                status,
                None,
                Some(completed_at),
                Some(reply_md),
                secrets,
            )?;
            tx.execute(
                "UPDATE chats SET updated_at = ?1 WHERE chat_id = ?2",
                params![completed_at as i64, chat_id],
            )
            .map_err(sqlite_err)?;
            let ev = append_event_in(&tx, chat_id, Some(turn_id), "turn_done", done_payload, secrets)?;
            tx.commit().map_err(sqlite_err)?;
            Ok((turn, ev))
        })
    }

    pub fn list_events_after(
        &self,
        chat_id: Option<&str>,
        after_seq: u64,
        limit: usize,
    ) -> CoreResult<EventsPage> {
        let clamped = limit.clamp(1, 5000) as i64;
        self.with_conn(|conn| {
            let mut events = Vec::new();
            if let Some(cid) = chat_id {
                let mut stmt = conn
                    .prepare(
                        "SELECT seq, chat_id, turn_id, kind, payload_json, created_at
                         FROM chat_events
                         WHERE chat_id = ?1 AND seq > ?2
                         ORDER BY seq ASC LIMIT ?3",
                    )
                    .map_err(sqlite_err)?;
                let rows = stmt
                    .query_map(params![cid, after_seq as i64, clamped], map_event_row)
                    .map_err(sqlite_err)?;
                for r in rows {
                    events.push(r.map_err(sqlite_err)?);
                }
            } else {
                let mut stmt = conn
                    .prepare(
                        "SELECT seq, chat_id, turn_id, kind, payload_json, created_at
                         FROM chat_events
                         WHERE seq > ?1
                         ORDER BY seq ASC LIMIT ?2",
                    )
                    .map_err(sqlite_err)?;
                let rows = stmt
                    .query_map(params![after_seq as i64, clamped], map_event_row)
                    .map_err(sqlite_err)?;
                for r in rows {
                    events.push(r.map_err(sqlite_err)?);
                }
            }
            let last_seq = events.last().map(|e| e.seq).unwrap_or(after_seq);
            Ok(EventsPage {
                ok: true,
                events,
                last_seq: Some(last_seq),
            })
        })
    }

    pub fn read_turn_snapshot(&self, chat_id: &str, limit: usize) -> CoreResult<ChatTurnsResponse> {
        let clamped = limit.clamp(1, 100) as i64;
        self.with_conn(|conn| {
            let tx = conn.transaction().map_err(sqlite_err)?;
            let bot_id = get_chat_in(&tx, chat_id)?
                .map(|c| c.bot_id)
                .unwrap_or_else(|| "main".to_string());
            let last_seq = latest_event_seq_in(&tx, chat_id)?;
            let mut stmt = tx
                .prepare(
                    "SELECT turn_id, chat_id, client_msg_id, turn_kind, status,
                            user_text, reply_md, started_at, completed_at
                     FROM chat_turns
                     WHERE chat_id = ?1
                     ORDER BY rowid DESC LIMIT ?2",
                )
                .map_err(sqlite_err)?;
            let mut turns: Vec<ChatTurnRecord> = stmt
                .query_map(params![chat_id, clamped], map_turn_row)
                .map_err(sqlite_err)?
                .collect::<Result<_, _>>()
                .map_err(sqlite_err)?;
            turns.reverse();
            drop(stmt);
            tx.commit().map_err(sqlite_err)?;
            Ok(ChatTurnsResponse {
                ok: true,
                chat_id: chat_id.to_string(),
                bot_id,
                last_seq,
                turns,
            })
        })
    }

    /// Loads up to 20 most recent successful `user` turns (excluding `exclude_turn_id`)
    /// in chronological order, plus the `previous_turn_id` anchor for persistent CLI reuse.
    pub fn build_history(
        &self,
        chat_id: &str,
        exclude_turn_id: &str,
    ) -> CoreResult<(Vec<ConversationMessage>, Option<String>)> {
        self.with_conn(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT turn_id, user_text, reply_md
                     FROM chat_turns
                     WHERE chat_id = ?1 AND turn_id <> ?2 AND turn_kind = 'user'
                       AND status = 'succeeded' AND reply_md IS NOT NULL
                     ORDER BY rowid DESC LIMIT 20",
                )
                .map_err(sqlite_err)?;
            let mut rows: Vec<(String, String, String)> = stmt
                .query_map(params![chat_id, exclude_turn_id], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })
                .map_err(sqlite_err)?
                .collect::<Result<_, _>>()
                .map_err(sqlite_err)?;
            rows.reverse();
            let previous_turn_id = rows.last().map(|(tid, _, _)| tid.clone());
            let mut history = Vec::with_capacity(rows.len() * 2);
            for (_, user_text, reply_md) in rows {
                history.push(ConversationMessage {
                    role: "user".to_string(),
                    content: user_text,
                });
                history.push(ConversationMessage {
                    role: "assistant".to_string(),
                    content: reply_md,
                });
            }
            Ok((history, previous_turn_id))
        })
    }

    /// Marks orphaned `queued`/`running` user turns as `interrupted` and emits `turn_done`.
    /// Never touches `run_summary` turns.
    pub fn recover_interrupted_turns(
        &self,
        bot_id: Option<&str>,
        secrets: &[String],
    ) -> CoreResult<Vec<ChatEventRecord>> {
        self.with_conn(|conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(sqlite_err)?;
            let mut stmt = tx
                .prepare(
                    "SELECT t.turn_id, t.chat_id
                     FROM chat_turns t
                     JOIN chats c USING(chat_id)
                     WHERE t.status IN ('queued', 'running')
                       AND t.turn_kind = 'user'
                       AND (?1 IS NULL OR c.bot_id = ?1)",
                )
                .map_err(sqlite_err)?;
            let orphans: Vec<(String, String)> = stmt
                .query_map(params![bot_id], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(sqlite_err)?
                .collect::<Result<_, _>>()
                .map_err(sqlite_err)?;
            drop(stmt);

            let now = now_ms();
            let mut events = Vec::with_capacity(orphans.len());
            for (turn_id, chat_id) in orphans {
                tx.execute(
                    "UPDATE chat_turns SET status = 'interrupted', completed_at = ?1 WHERE turn_id = ?2",
                    params![now as i64, turn_id],
                )
                .map_err(sqlite_err)?;
                tx.execute(
                    "UPDATE chats SET updated_at = ?1 WHERE chat_id = ?2",
                    params![now as i64, chat_id],
                )
                .map_err(sqlite_err)?;
                let ev = append_event_in(
                    &tx,
                    &chat_id,
                    Some(&turn_id),
                    "turn_done",
                    &json!({"status": "interrupted", "turn_kind": "user"}),
                    secrets,
                )?;
                events.push(ev);
            }
            tx.commit().map_err(sqlite_err)?;
            Ok(events)
        })
    }

    pub fn sync_model_selection_events(
        &self,
        bot_id: &str,
        active: &ModelSelection,
        source_chat_id: Option<&str>,
        subscribed_chat_ids: &[String],
        secrets: &[String],
    ) -> CoreResult<Vec<ChatEventRecord>> {
        self.with_conn(|conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(sqlite_err)?;
            let now = now_ms();
            if active.provider != "deterministic" {
                tx.execute(
                    "UPDATE bot_thread_sessions SET provider = ?1, model = ?2, effort = ?3, updated_at = ?4
                     WHERE bot_id = ?5",
                    params![active.provider, active.model, active.effort, now as i64, bot_id],
                )
                .map_err(sqlite_err)?;
            }

            let mut target_chats: Vec<String> = Vec::new();
            for cid in subscribed_chat_ids {
                let owner = get_chat_in(&tx, cid)?
                    .map(|c| c.bot_id)
                    .unwrap_or_else(|| "main".to_string());
                if owner == bot_id && !target_chats.contains(cid) {
                    target_chats.push(cid.clone());
                }
            }

            let mut stmt = tx
                .prepare(
                    "SELECT s.chat_id
                     FROM bot_thread_sessions s
                     JOIN chats c USING(chat_id)
                     WHERE s.status = 'running' AND s.bot_id = ?1 AND s.bot_id = c.bot_id",
                )
                .map_err(sqlite_err)?;
            let running_chats: Vec<String> = stmt
                .query_map(params![bot_id], |r| r.get(0))
                .map_err(sqlite_err)?
                .collect::<Result<_, _>>()
                .map_err(sqlite_err)?;
            drop(stmt);

            for cid in running_chats {
                if !target_chats.contains(&cid) {
                    target_chats.push(cid);
                }
            }
            if let Some(src) = source_chat_id {
                target_chats.retain(|c| c != src);
            }

            let label = active.engine_label();
            let payload = json!({
                "text": format!("已切换引擎为 {label}"),
                "provider": active.provider,
                "model": active.model,
                "effort": active.effort,
                "bot_id": bot_id,
            });
            let mut events = Vec::with_capacity(target_chats.len());
            for cid in target_chats {
                ensure_chat_in(
                    &tx,
                    &EnsureChatParams {
                        chat_id: &cid,
                        bot_id: Some(bot_id),
                        channel: Some("herdr_local"),
                        external_thread_id: None,
                        scope_space_id: None,
                        scope_repo: None,
                    },
                    secrets,
                )?;
                let ev = append_event_in(&tx, &cid, None, "system_notice", &payload, secrets)?;
                events.push(ev);
            }
            tx.commit().map_err(sqlite_err)?;
            Ok(events)
        })
    }

    pub fn save_correction(
        &self,
        input: &CorrectionRequest,
        secrets: &[String],
    ) -> CoreResult<CorrectionRecord> {
        if input.quoted_text.trim().is_empty() {
            return Err(CoreError::InvalidInput("quoted_text is required".to_string()));
        }
        let chat_id = input
            .chat_id
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("default")
            .to_string();
        let record = CorrectionRecord {
            correction_id: format!("corr_{}", Uuid::new_v4()),
            chat_id,
            turn_id: input.turn_id.clone(),
            message_id: input.message_id.clone(),
            quoted_text: redact_text(&input.quoted_text, secrets),
            note: input.note.as_deref().map(|s| redact_text(s, secrets)),
            repo_slug: input.repo_slug.as_deref().map(|s| redact_text(s, secrets)),
            created_at: now_ms(),
        };
        self.with_conn(|conn| {
            conn.execute(
                "INSERT INTO chat_corrections
                 (correction_id, chat_id, turn_id, message_id, quoted_text, note, repo_slug, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    record.correction_id,
                    record.chat_id,
                    record.turn_id,
                    record.message_id,
                    record.quoted_text,
                    record.note,
                    record.repo_slug,
                    record.created_at as i64,
                ],
            )
            .map_err(sqlite_err)?;
            Ok(record.clone())
        })
    }
}

pub(crate) fn sqlite_err(err: rusqlite::Error) -> CoreError {
    CoreError::Internal(format!("SQLite error: {err}"))
}

pub(crate) fn get_chat_in(conn: &Connection, chat_id: &str) -> CoreResult<Option<ChatRow>> {
    conn.query_row(
        "SELECT chat_id, bot_id, channel, external_thread_id, scope_space_id, scope_repo,
                title, frozen_memory_epoch, archived_at, created_at, updated_at
         FROM chats WHERE chat_id = ?1",
        params![chat_id],
        |r| {
            Ok(ChatRow {
                chat_id: r.get(0)?,
                bot_id: r.get(1)?,
                channel: r.get(2)?,
                external_thread_id: r.get(3)?,
                scope_space_id: r.get(4)?,
                scope_repo: r.get(5)?,
                title: r.get(6)?,
                frozen_memory_epoch: r.get(7)?,
                archived_at: r.get::<_, Option<i64>>(8)?.map(|v| v.max(0) as u64),
                created_at: r.get::<_, i64>(9)?.max(0) as u64,
                updated_at: r.get::<_, i64>(10)?.max(0) as u64,
            })
        },
    )
    .optional()
    .map_err(sqlite_err)
}

pub(crate) fn get_turn_in(conn: &Connection, turn_id: &str) -> CoreResult<Option<ChatTurnRecord>> {
    conn.query_row(
        "SELECT turn_id, chat_id, client_msg_id, turn_kind, status,
                user_text, reply_md, started_at, completed_at
         FROM chat_turns WHERE turn_id = ?1",
        params![turn_id],
        map_turn_row,
    )
    .optional()
    .map_err(sqlite_err)
}

pub(crate) fn ensure_chat_in(
    conn: &Connection,
    params_in: &EnsureChatParams<'_>,
    secrets: &[String],
) -> CoreResult<ChatRow> {
    let existing = get_chat_in(conn, params_in.chat_id)?;
    let now = now_ms();
    let space_id = params_in.scope_space_id.map(|s| redact_text(s, secrets));
    let repo = params_in.scope_repo.map(|s| redact_text(s, secrets));

    if let Some(ex) = existing {
        if let Some(req_bot) = params_in.bot_id
            && req_bot != ex.bot_id
        {
            return Err(CoreError::Conflict {
                code: "bot_mismatch",
                message: format!(
                    "Chat {} belongs to bot {}, not {req_bot}",
                    ex.chat_id, ex.bot_id
                ),
            });
        }
        let next_space = space_id.or(ex.scope_space_id);
        let next_repo = repo.or(ex.scope_repo);
        conn.execute(
            "UPDATE chats SET scope_space_id = ?1, scope_repo = ?2, updated_at = ?3 WHERE chat_id = ?4",
            params![next_space, next_repo, now as i64, ex.chat_id],
        )
        .map_err(sqlite_err)?;
        return Ok(ChatRow {
            scope_space_id: next_space,
            scope_repo: next_repo,
            updated_at: now,
            ..ex
        });
    }

    let bot_id = params_in
        .bot_id
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| infer_bot_from_chat_id(params_in.chat_id));
    if !is_valid_bot_id(&bot_id) {
        return Err(CoreError::InvalidInput(format!("Invalid bot_id: {bot_id}")));
    }
    let channel = redact_text(params_in.channel.unwrap_or("herdr_local"), secrets);
    conn.execute(
        "INSERT INTO chats (chat_id, bot_id, channel, external_thread_id, scope_space_id, scope_repo, frozen_memory_epoch, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8)",
        params![
            params_in.chat_id,
            bot_id,
            channel,
            params_in.external_thread_id,
            space_id,
            repo,
            now as i64,
            now as i64,
        ],
    )
    .map_err(sqlite_err)?;
    get_chat_in(conn, params_in.chat_id)?
        .ok_or_else(|| CoreError::Internal("Inserted chat disappeared".to_string()))
}

fn infer_bot_from_chat_id(chat_id: &str) -> String {
    if let Some((prefix, _)) = chat_id.split_once(':')
        && is_valid_bot_id(prefix)
    {
        return prefix.to_string();
    }
    "main".to_string()
}

pub(crate) fn update_turn_status_in(
    conn: &Connection,
    turn_id: &str,
    status: &str,
    started_at: Option<u64>,
    completed_at: Option<u64>,
    reply_md: Option<Option<&str>>,
    secrets: &[String],
) -> CoreResult<ChatTurnRecord> {
    let existing = get_turn_in(conn, turn_id)?
        .ok_or_else(|| CoreError::NotFound(format!("Turn not found: {turn_id}")))?;
    let next_reply = match reply_md {
        None => existing.reply_md.clone(),
        Some(None) => None,
        Some(Some(s)) => Some(redact_text(s, secrets)),
    };
    let next_started = started_at.or(existing.started_at);
    let next_completed = completed_at.or(existing.completed_at);

    conn.execute(
        "UPDATE chat_turns SET status = ?1, reply_md = ?2, started_at = ?3, completed_at = ?4 WHERE turn_id = ?5",
        params![
            status,
            next_reply,
            next_started.map(|v| v as i64),
            next_completed.map(|v| v as i64),
            turn_id,
        ],
    )
    .map_err(sqlite_err)?;
    get_turn_in(conn, turn_id)?
        .ok_or_else(|| CoreError::Internal("Updated turn disappeared".to_string()))
}

pub(crate) fn append_event_in(
    conn: &Connection,
    chat_id: &str,
    turn_id: Option<&str>,
    kind: &str,
    payload: &Value,
    secrets: &[String],
) -> CoreResult<ChatEventRecord> {
    let now = now_ms();
    let safe_payload = redact_json(payload, secrets);
    let payload_json = serde_json::to_string(&safe_payload)
        .map_err(|e| CoreError::Internal(format!("Serialize event payload: {e}")))?;
    conn.execute(
        "INSERT INTO chat_events (chat_id, turn_id, kind, payload_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![chat_id, turn_id, kind, payload_json, now as i64],
    )
    .map_err(sqlite_err)?;
    let seq = conn.last_insert_rowid().max(0) as u64;
    Ok(ChatEventRecord {
        seq,
        chat_id: chat_id.to_string(),
        turn_id: turn_id.map(ToOwned::to_owned),
        kind: kind.to_string(),
        payload: safe_payload,
        created_at: Some(now),
    })
}

pub(crate) fn latest_event_seq_in(conn: &Connection, chat_id: &str) -> CoreResult<u64> {
    let seq: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(seq), 0) FROM chat_events WHERE chat_id = ?1",
            params![chat_id],
            |r| r.get(0),
        )
        .map_err(sqlite_err)?;
    Ok(seq.max(0) as u64)
}

fn map_turn_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ChatTurnRecord> {
    Ok(ChatTurnRecord {
        turn_id: row.get(0)?,
        chat_id: row.get(1)?,
        client_msg_id: row.get(2)?,
        turn_kind: row.get(3)?,
        status: row.get(4)?,
        user_text: row.get(5)?,
        reply_md: row.get(6)?,
        started_at: row.get::<_, Option<i64>>(7)?.map(|v| v.max(0) as u64),
        completed_at: row.get::<_, Option<i64>>(8)?.map(|v| v.max(0) as u64),
    })
}

fn map_event_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ChatEventRecord> {
    let raw_json: String = row.get(4)?;
    let payload = serde_json::from_str(&raw_json).unwrap_or(Value::Null);
    Ok(ChatEventRecord {
        seq: row.get::<_, i64>(0)?.max(0) as u64,
        chat_id: row.get(1)?,
        turn_id: row.get(2)?,
        kind: row.get(3)?,
        payload,
        created_at: Some(row.get::<_, i64>(5)?.max(0) as u64),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idempotency_uses_utf16le_fingerprint_and_rejects_conflicts() {
        let db = DbHandle::open_in_memory().unwrap();
        let params = EnsureChatParams {
            chat_id: "default",
            bot_id: Some("main"),
            channel: Some("herdr_local"),
            external_thread_id: None,
            scope_space_id: None,
            scope_repo: None,
        };
        let (_, t1, dup1) = db
            .submit_turn(params.clone(), "msg-1", "你好世界", "user", &[])
            .unwrap();
        assert!(!dup1);

        // Same text + same client_msg_id -> duplicate=true (200).
        let (_, t2, dup2) = db
            .submit_turn(params.clone(), "msg-1", "你好世界", "user", &[])
            .unwrap();
        assert!(dup2);
        assert_eq!(t1.turn_id, t2.turn_id);

        // Different text + same client_msg_id -> 409 idempotency_conflict.
        let err = db
            .submit_turn(params.clone(), "msg-1", "不同内容", "user", &[])
            .unwrap_err();
        assert!(matches!(
            err,
            CoreError::Conflict {
                code: "idempotency_conflict",
                ..
            }
        ));

        // Ensure chat with mismatched bot_id -> 409 bot_mismatch.
        let mismatch = db
            .ensure_chat_response("default", Some("other_bot"), None, &[])
            .unwrap_err();
        assert!(matches!(
            mismatch,
            CoreError::Conflict {
                code: "bot_mismatch",
                ..
            }
        ));
    }

    #[test]
    fn recover_interrupted_turns_marks_only_user_turns_and_keeps_run_summary() {
        let db = DbHandle::open_in_memory().unwrap();
        let params = EnsureChatParams {
            chat_id: "c1",
            bot_id: Some("main"),
            channel: Some("herdr_local"),
            external_thread_id: None,
            scope_space_id: None,
            scope_repo: None,
        };
        let (_, u_queued, _) = db.submit_turn(params.clone(), "u1", "q1", "user", &[]).unwrap();
        let (_, u_running, _) = db.submit_turn(params.clone(), "u2", "q2", "user", &[]).unwrap();
        db.update_turn_status(&u_running.turn_id, "running", Some(100), None, None, &[])
            .unwrap();
        let (_, summary_turn, _) = db
            .submit_turn(params, "sum1", "[run:r1 summary]", "run_summary", &[])
            .unwrap();

        let recovered = db.recover_interrupted_turns(None, &[]).unwrap();
        assert_eq!(recovered.len(), 2);
        assert_eq!(db.get_turn(&u_queued.turn_id).unwrap().unwrap().status, "interrupted");
        assert_eq!(db.get_turn(&u_running.turn_id).unwrap().unwrap().status, "interrupted");
        // run_summary MUST remain untouched!
        assert_eq!(db.get_turn(&summary_turn.turn_id).unwrap().unwrap().status, "queued");
    }
}
