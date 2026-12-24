use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{SystemTime, UNIX_EPOCH};

use herdr_bot_protocol::{
    ApprovalDecision, ApprovalResolutionReason, DecideApprovalRequest, DecideApprovalResponse,
    ToolApprovalRequestPayload, ToolApprovalResolvedPayload,
};
use serde_json::Value;
use tokio::sync::oneshot;
use url::Url;
use uuid::Uuid;

use crate::adapters::{ControlCanUseToolRequest, truncate_chars};
use crate::redact::{redact_text, strip_vt};
use crate::{CoreError, CoreResult};

const MAX_APPROVAL_TEXT_CHARS: usize = 240;
const MAX_BASH_RULE_BYTES: usize = 240;
const MAX_RESOLVED_HISTORY: usize = 512;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn sanitize_text(raw: &str, secrets: &[String]) -> String {
    let stripped = strip_vt(raw);
    let redacted = redact_text(&stripped, secrets);
    let collapsed = redacted.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars(&collapsed, MAX_APPROVAL_TEXT_CHARS)
}

fn sanitize_opt_text(raw: Option<&str>, secrets: &[String]) -> Option<String> {
    let s = raw?;
    let clean = sanitize_text(s, secrets);
    (!clean.is_empty()).then_some(clean)
}

pub fn summarize_approval_input(tool_name: &str, raw_input: &Value, secrets: &[String]) -> String {
    let raw = match tool_name {
        "Bash" => raw_input
            .get("command")
            .and_then(Value::as_str)
            .unwrap_or(""),
        "WebFetch" => raw_input.get("url").and_then(Value::as_str).unwrap_or(""),
        "WebSearch" => raw_input.get("query").and_then(Value::as_str).unwrap_or(""),
        _ => "",
    };
    if !raw.is_empty() {
        return sanitize_text(raw, secrets);
    }
    let serialized = serde_json::to_string(raw_input).unwrap_or_default();
    sanitize_text(&serialized, secrets)
}

/// Derives a safe session-scoped approval rule key matching the frozen cross-runtime contract.
/// Complex shell chains or unparseable URLs are never eligible for `allow_session`.
pub fn derive_approval_rule(tool_name: &str, raw_input: &Value) -> (Option<String>, bool) {
    match tool_name {
        "WebSearch" => (Some("WebSearch".to_string()), true),
        "WebFetch" => {
            let Some(url_str) = raw_input.get("url").and_then(Value::as_str) else {
                return (None, false);
            };
            let Ok(parsed) = Url::parse(url_str.trim()) else {
                return (None, false);
            };
            if !matches!(parsed.scheme(), "http" | "https") {
                return (None, false);
            }
            let Some(host) = parsed.host_str().filter(|h| !h.is_empty()) else {
                return (None, false);
            };
            (
                Some(format!("WebFetch(domain:{})", host.to_ascii_lowercase())),
                true,
            )
        }
        "Bash" => {
            let cmd = raw_input
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if cmd.is_empty() || cmd.len() > MAX_BASH_RULE_BYTES {
                return (None, false);
            }
            if cmd.contains('\n')
                || cmd.contains('\r')
                || cmd.contains(';')
                || cmd.contains('|')
                || cmd.contains('&')
                || cmd.contains('`')
                || cmd.contains("$(")
                || cmd.contains('>')
                || cmd.contains('<')
            {
                return (None, false);
            }
            (Some(format!("Bash({cmd})")), true)
        }
        _ => (None, false),
    }
}

pub trait ApprovalEventSink: Send + Sync {
    fn on_request(&self, req: &ToolApprovalRequestPayload, became_blocked: bool);
    fn on_resolved(&self, ev: &ToolApprovalResolvedPayload, cleared_blocked: bool);
}

#[derive(Debug, Clone)]
pub struct ApprovalOutcome {
    pub decision: ApprovalDecision,
    pub message: Option<String>,
}

pub enum ApprovalRegistration {
    AutoAllowed {
        #[allow(dead_code)]
        resolved: ToolApprovalResolvedPayload,
    },
    Pending {
        payload: ToolApprovalRequestPayload,
        rx: oneshot::Receiver<ApprovalOutcome>,
    },
}

struct PendingEntry {
    seq: u64,
    payload: ToolApprovalRequestPayload,
    match_rule_key: Option<String>,
    tx: oneshot::Sender<ApprovalOutcome>,
}

#[derive(Clone)]
struct ResolvedEntry {
    chat_id: String,
    turn_id: String,
    decision: ApprovalDecision,
}

#[derive(Default)]
struct BrokerState {
    next_seq: u64,
    pending: HashMap<String, PendingEntry>,
    resolved: HashMap<String, ResolvedEntry>,
    resolved_order: VecDeque<String>,
    session_rules: HashMap<String, HashSet<String>>,
}

impl BrokerState {
    fn record_resolved(
        &mut self,
        approval_id: String,
        chat_id: String,
        turn_id: String,
        decision: ApprovalDecision,
    ) {
        if self
            .resolved
            .insert(
                approval_id.clone(),
                ResolvedEntry {
                    chat_id,
                    turn_id,
                    decision,
                },
            )
            .is_none()
        {
            self.resolved_order.push_back(approval_id);
        }
        while self.resolved_order.len() > MAX_RESOLVED_HISTORY {
            if let Some(oldest) = self.resolved_order.pop_front() {
                self.resolved.remove(&oldest);
            }
        }
    }

    fn count_for_turn(&self, turn_id: &str) -> usize {
        self.pending
            .values()
            .filter(|entry| entry.payload.turn_id == turn_id)
            .count()
    }
}

pub struct ApprovalBroker {
    state: StdMutex<BrokerState>,
    sink: Arc<dyn ApprovalEventSink>,
    secrets: Vec<String>,
}

impl ApprovalBroker {
    pub fn new(sink: Arc<dyn ApprovalEventSink>, secrets: Vec<String>) -> Self {
        Self {
            state: StdMutex::new(BrokerState::default()),
            sink,
            secrets,
        }
    }

    pub fn register_or_auto_allow(
        &self,
        chat_id: &str,
        turn_id: &str,
        req: &ControlCanUseToolRequest,
        timeout_ms: u64,
    ) -> ApprovalRegistration {
        let (match_rule_key, allow_session_supported) =
            derive_approval_rule(&req.tool_name, &req.input);
        let safe_request_id = sanitize_text(&req.request_id, &self.secrets);
        let safe_rule_key = match_rule_key
            .as_deref()
            .map(|k| sanitize_text(k, &self.secrets));
        let summary = summarize_approval_input(&req.tool_name, &req.input, &self.secrets);
        let approval_id = format!("appr_{}", Uuid::new_v4());
        let created_at = now_ms();
        let expires_at = created_at.saturating_add(timeout_ms);

        let mut auto_resolved = None;
        let mut pending_emit = None;

        {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());

            if allow_session_supported
                && let Some(ref key) = match_rule_key
                && guard
                    .session_rules
                    .get(chat_id)
                    .is_some_and(|rules| rules.contains(key))
            {
                let resolved = ToolApprovalResolvedPayload {
                    approval_id: approval_id.clone(),
                    request_id: safe_request_id,
                    chat_id: chat_id.to_string(),
                    turn_id: turn_id.to_string(),
                    tool_name: req.tool_name.clone(),
                    summary,
                    decision: ApprovalDecision::AllowSession,
                    reason: ApprovalResolutionReason::SessionRule,
                    rule_key: safe_rule_key,
                };
                guard.record_resolved(
                    approval_id,
                    chat_id.to_string(),
                    turn_id.to_string(),
                    ApprovalDecision::AllowSession,
                );
                auto_resolved = Some(resolved);
            } else {
                let prev_turn_count = guard.count_for_turn(turn_id);
                guard.next_seq += 1;
                let seq = guard.next_seq;
                let payload = ToolApprovalRequestPayload {
                    approval_id: approval_id.clone(),
                    request_id: safe_request_id,
                    chat_id: chat_id.to_string(),
                    turn_id: turn_id.to_string(),
                    tool_name: req.tool_name.clone(),
                    display_name: sanitize_text(&req.display_name, &self.secrets),
                    summary,
                    description: sanitize_opt_text(req.description.as_deref(), &self.secrets),
                    decision_reason: sanitize_opt_text(
                        req.decision_reason.as_deref(),
                        &self.secrets,
                    ),
                    rule_key: safe_rule_key,
                    allow_session_supported,
                    created_at,
                    expires_at,
                };
                let (tx, rx) = oneshot::channel();
                guard.pending.insert(
                    approval_id,
                    PendingEntry {
                        seq,
                        payload: payload.clone(),
                        match_rule_key,
                        tx,
                    },
                );
                pending_emit = Some((payload, rx, prev_turn_count == 0));
            }
        }

        if let Some(resolved) = auto_resolved {
            self.sink.on_resolved(&resolved, false);
            return ApprovalRegistration::AutoAllowed { resolved };
        }

        let (payload, rx, became_blocked) = pending_emit.expect("pending entry initialized");
        self.sink.on_request(&payload, became_blocked);
        ApprovalRegistration::Pending { payload, rx }
    }

    pub fn decide(&self, req: &DecideApprovalRequest) -> CoreResult<DecideApprovalResponse> {
        let approval_id = req.approval_id.trim();
        let chat_id = req.chat_id.trim();
        if approval_id.is_empty() || chat_id.is_empty() {
            return Err(CoreError::InvalidInput(
                "approval_id and chat_id must not be empty".to_string(),
            ));
        }
        let message = req
            .message
            .as_deref()
            .map(|m| sanitize_text(m, &self.secrets))
            .filter(|m| !m.is_empty());

        let emit: (
            oneshot::Sender<ApprovalOutcome>,
            ApprovalOutcome,
            ToolApprovalResolvedPayload,
            bool,
        ) = {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());

            if let Some(existing) = guard.pending.get(approval_id) {
                if existing.payload.chat_id != chat_id {
                    return Err(CoreError::Forbidden(
                        "approval_chat_mismatch: Approval request belongs to a different chat"
                            .to_string(),
                    ));
                }
                if let Some(ref tid) = req.turn_id
                    && !tid.trim().is_empty()
                    && existing.payload.turn_id != tid.trim()
                {
                    return Err(CoreError::Conflict {
                        code: "approval_turn_mismatch",
                        message: "Approval request belongs to a different turn".to_string(),
                    });
                }
                if req.decision == ApprovalDecision::AllowSession
                    && !existing.payload.allow_session_supported
                {
                    return Err(CoreError::InvalidInput(
                        "allow_session is not supported for this tool request".to_string(),
                    ));
                }
                let entry = guard.pending.remove(approval_id).expect("checked present");
                if req.decision == ApprovalDecision::AllowSession
                    && let Some(ref key) = entry.match_rule_key
                {
                    guard
                        .session_rules
                        .entry(entry.payload.chat_id.clone())
                        .or_default()
                        .insert(key.clone());
                }
                let remaining = guard.count_for_turn(&entry.payload.turn_id);
                guard.record_resolved(
                    entry.payload.approval_id.clone(),
                    entry.payload.chat_id.clone(),
                    entry.payload.turn_id.clone(),
                    req.decision,
                );
                let resolved = ToolApprovalResolvedPayload {
                    approval_id: entry.payload.approval_id,
                    request_id: entry.payload.request_id,
                    chat_id: entry.payload.chat_id,
                    turn_id: entry.payload.turn_id,
                    tool_name: entry.payload.tool_name,
                    summary: entry.payload.summary,
                    decision: req.decision,
                    reason: ApprovalResolutionReason::User,
                    rule_key: entry.payload.rule_key,
                };
                (
                    entry.tx,
                    ApprovalOutcome {
                        decision: req.decision,
                        message,
                    },
                    resolved,
                    remaining == 0,
                )
            } else if let Some(prev) = guard.resolved.get(approval_id) {
                if prev.chat_id != chat_id {
                    return Err(CoreError::Forbidden(
                        "approval_chat_mismatch: Approval request belongs to a different chat"
                            .to_string(),
                    ));
                }
                if let Some(ref tid) = req.turn_id
                    && !tid.trim().is_empty()
                    && prev.turn_id != tid.trim()
                {
                    return Err(CoreError::Conflict {
                        code: "approval_turn_mismatch",
                        message: "Approval request belongs to a different turn".to_string(),
                    });
                }
                return Ok(DecideApprovalResponse {
                    ok: true,
                    approval_id: approval_id.to_string(),
                    decision: prev.decision,
                    already_resolved: true,
                });
            } else {
                return Err(CoreError::NotFound("approval_not_found".to_string()));
            }
        };

        let (tx, outcome, resolved, cleared_blocked) = emit;
        let _ = tx.send(outcome);
        self.sink.on_resolved(&resolved, cleared_blocked);
        Ok(DecideApprovalResponse {
            ok: true,
            approval_id: resolved.approval_id,
            decision: req.decision,
            already_resolved: false,
        })
    }

    pub fn resolve_internal(
        &self,
        approval_id: &str,
        decision: ApprovalDecision,
        reason: ApprovalResolutionReason,
        message: Option<String>,
    ) -> bool {
        let emit = {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let Some(entry) = guard.pending.remove(approval_id) else {
                return false;
            };
            let remaining = guard.count_for_turn(&entry.payload.turn_id);
            guard.record_resolved(
                entry.payload.approval_id.clone(),
                entry.payload.chat_id.clone(),
                entry.payload.turn_id.clone(),
                decision,
            );
            let resolved = ToolApprovalResolvedPayload {
                approval_id: entry.payload.approval_id,
                request_id: entry.payload.request_id,
                chat_id: entry.payload.chat_id,
                turn_id: entry.payload.turn_id,
                tool_name: entry.payload.tool_name,
                summary: entry.payload.summary,
                decision,
                reason,
                rule_key: entry.payload.rule_key,
            };
            (entry.tx, ApprovalOutcome { decision, message }, resolved, remaining == 0)
        };
        let (tx, outcome, resolved, cleared_blocked) = emit;
        let _ = tx.send(outcome);
        self.sink.on_resolved(&resolved, cleared_blocked);
        true
    }

    pub fn cancel_turn(&self, turn_id: &str, reason: ApprovalResolutionReason) -> usize {
        let message = match reason {
            ApprovalResolutionReason::Cancelled => "Turn cancelled by user",
            ApprovalResolutionReason::ProcessExit => "CLI session exited",
            ApprovalResolutionReason::ModeDowngrade => "Permission mode changed to none",
            ApprovalResolutionReason::Timeout => "Approval timed out",
            _ => "Approval cancelled",
        };
        let drained = {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let ids: Vec<String> = guard
                .pending
                .iter()
                .filter(|(_, e)| e.payload.turn_id == turn_id)
                .map(|(id, _)| id.clone())
                .collect();
            let mut out = Vec::with_capacity(ids.len());
            for id in ids {
                if let Some(entry) = guard.pending.remove(&id) {
                    guard.record_resolved(
                        entry.payload.approval_id.clone(),
                        entry.payload.chat_id.clone(),
                        entry.payload.turn_id.clone(),
                        ApprovalDecision::Deny,
                    );
                    out.push((
                        entry.tx,
                        ToolApprovalResolvedPayload {
                            approval_id: entry.payload.approval_id,
                            request_id: entry.payload.request_id,
                            chat_id: entry.payload.chat_id,
                            turn_id: entry.payload.turn_id,
                            tool_name: entry.payload.tool_name,
                            summary: entry.payload.summary,
                            decision: ApprovalDecision::Deny,
                            reason,
                            rule_key: entry.payload.rule_key,
                        },
                    ));
                }
            }
            out
        };
        let count = drained.len();
        for (idx, (tx, resolved)) in drained.into_iter().enumerate() {
            let _ = tx.send(ApprovalOutcome {
                decision: ApprovalDecision::Deny,
                message: Some(message.to_string()),
            });
            self.sink.on_resolved(&resolved, idx + 1 == count);
        }
        count
    }

    pub fn cancel_all(&self, reason: ApprovalResolutionReason) -> usize {
        self.drain_all(reason, false)
    }

    pub fn downgrade_all(&self) -> usize {
        self.drain_all(ApprovalResolutionReason::ModeDowngrade, true)
    }

    fn drain_all(&self, reason: ApprovalResolutionReason, clear_rules: bool) -> usize {
        let message = match reason {
            ApprovalResolutionReason::ModeDowngrade => "Permission mode changed to none",
            ApprovalResolutionReason::ProcessExit => "CLI session exited",
            _ => "Turn cancelled",
        };
        let drained = {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if clear_rules {
                guard.session_rules.clear();
            }
            let entries: Vec<PendingEntry> = guard.pending.drain().map(|(_, e)| e).collect();
            let mut remaining_by_turn: HashMap<String, usize> = HashMap::new();
            let mut out = Vec::with_capacity(entries.len());
            for entry in entries {
                *remaining_by_turn.entry(entry.payload.turn_id.clone()).or_insert(0) += 1;
                guard.record_resolved(
                    entry.payload.approval_id.clone(),
                    entry.payload.chat_id.clone(),
                    entry.payload.turn_id.clone(),
                    ApprovalDecision::Deny,
                );
                out.push((
                    entry.tx,
                    ToolApprovalResolvedPayload {
                        approval_id: entry.payload.approval_id,
                        request_id: entry.payload.request_id,
                        chat_id: entry.payload.chat_id,
                        turn_id: entry.payload.turn_id,
                        tool_name: entry.payload.tool_name,
                        summary: entry.payload.summary,
                        decision: ApprovalDecision::Deny,
                        reason,
                        rule_key: entry.payload.rule_key,
                    },
                ));
            }
            (out, remaining_by_turn)
        };
        let (items, mut remaining_by_turn) = drained;
        let count = items.len();
        for (tx, resolved) in items {
            let left = remaining_by_turn
                .get_mut(&resolved.turn_id)
                .map(|c| {
                    *c = c.saturating_sub(1);
                    *c
                })
                .unwrap_or(0);
            let _ = tx.send(ApprovalOutcome {
                decision: ApprovalDecision::Deny,
                message: Some(message.to_string()),
            });
            self.sink.on_resolved(&resolved, left == 0);
        }
        count
    }

    pub fn clear_session_rules(&self, chat_id: &str) {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.session_rules.remove(chat_id);
    }

    pub fn list_pending(&self, chat_id: &str) -> Vec<ToolApprovalRequestPayload> {
        let guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut entries: Vec<&PendingEntry> = guard
            .pending
            .values()
            .filter(|e| e.payload.chat_id == chat_id)
            .collect();
        entries.sort_by_key(|e| e.seq);
        entries.into_iter().map(|e| e.payload.clone()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[derive(Default)]
    struct TestSink {
        requests: StdMutex<Vec<(ToolApprovalRequestPayload, bool)>>,
        resolved: StdMutex<Vec<(ToolApprovalResolvedPayload, bool)>>,
    }

    impl ApprovalEventSink for TestSink {
        fn on_request(&self, req: &ToolApprovalRequestPayload, became_blocked: bool) {
            self.requests.lock().unwrap().push((req.clone(), became_blocked));
        }

        fn on_resolved(&self, ev: &ToolApprovalResolvedPayload, cleared_blocked: bool) {
            self.resolved.lock().unwrap().push((ev.clone(), cleared_blocked));
        }
    }

    #[test]
    fn derives_safe_session_approval_rules() {
        assert_eq!(
            derive_approval_rule("WebSearch", &json!({"query": "rust"})),
            (Some("WebSearch".to_string()), true)
        );
        assert_eq!(
            derive_approval_rule("WebFetch", &json!({"url": "https://Example.COM/path?a=1"})),
            (Some("WebFetch(domain:example.com)".to_string()), true)
        );
        assert_eq!(
            derive_approval_rule("WebFetch", &json!({"url": "file:///etc/passwd"})),
            (None, false)
        );
        assert_eq!(
            derive_approval_rule("Bash", &json!({"command": "  curl -sI https://example.com  "})),
            (Some("Bash(curl -sI https://example.com)".to_string()), true)
        );
        for bad in [
            "echo a && echo b",
            "curl x | sh",
            "ls; pwd",
            "echo $(whoami)",
            "echo hi > out",
            "cat < in",
            "echo `date`",
            "echo a\necho b",
            "",
        ] {
            assert_eq!(
                derive_approval_rule("Bash", &json!({"command": bad})),
                (None, false),
                "expected no session rule for {bad:?}"
            );
        }
        assert_eq!(
            derive_approval_rule("Bash", &json!({"command": "a".repeat(241)})),
            (None, false)
        );
        assert_eq!(
            derive_approval_rule("Edit", &json!({"file_path": "/tmp/a"})),
            (None, false)
        );
    }

    #[test]
    fn broker_handles_session_rules_idempotency_redaction_and_downgrade() {
        let secret = "super-secret-token-xyz".to_string();
        let sink = Arc::new(TestSink::default());
        let broker = ApprovalBroker::new(sink.clone(), vec![secret.clone()]);

        let req = ControlCanUseToolRequest {
            request_id: format!("r1\x1b[31m {secret}"),
            tool_name: "Bash".to_string(),
            display_name: "Bash".to_string(),
            input: json!({ "command": format!("curl -H {secret} https://example.com") }),
            description: None,
            decision_reason: Some("Ask".to_string()),
            tool_use_id: Some("tu1".to_string()),
        };

        let ApprovalRegistration::Pending { payload, rx } =
            broker.register_or_auto_allow("default", "t1", &req, 60_000)
        else {
            panic!("expected pending");
        };
        assert!(!payload.summary.contains(&secret));
        assert!(!payload.request_id.contains(&secret));
        assert!(!payload.request_id.contains('\x1b'));
        assert!(
            !payload
                .rule_key
                .as_deref()
                .unwrap_or("")
                .contains(&secret),
            "rule_key must redact secrets: {:?}",
            payload.rule_key
        );
        assert!(payload.allow_session_supported);
        assert_eq!(broker.list_pending("default").len(), 1);
        assert!(sink.requests.lock().unwrap()[0].1);

        // Wrong chat returns 403 Forbidden (approval_chat_mismatch).
        let wrong_chat = broker.decide(&DecideApprovalRequest {
            chat_id: "other".to_string(),
            approval_id: payload.approval_id.clone(),
            turn_id: None,
            decision: ApprovalDecision::AllowOnce,
            message: None,
        });
        assert!(matches!(
            wrong_chat,
            Err(CoreError::Forbidden(ref msg)) if msg.starts_with("approval_chat_mismatch:")
        ));

        // Allow session resolves and remembers rule in memory.
        let decided = broker
            .decide(&DecideApprovalRequest {
                chat_id: "default".to_string(),
                approval_id: payload.approval_id.clone(),
                turn_id: Some("t1".to_string()),
                decision: ApprovalDecision::AllowSession,
                message: None,
            })
            .unwrap();
        assert!(!decided.already_resolved);
        assert_eq!(rx.blocking_recv().unwrap().decision, ApprovalDecision::AllowSession);
        {
            let resolved_log = sink.resolved.lock().unwrap();
            assert!(resolved_log[0].1);
            assert!(!resolved_log[0].0.request_id.contains(&secret));
            assert!(!resolved_log[0].0.request_id.contains('\x1b'));
            assert!(
                !resolved_log[0]
                    .0
                    .rule_key
                    .as_deref()
                    .unwrap_or("")
                    .contains(&secret)
            );
        }

        // Wrong chat on already-resolved approval still returns 403 Forbidden.
        let wrong_chat_resolved = broker.decide(&DecideApprovalRequest {
            chat_id: "other".to_string(),
            approval_id: payload.approval_id.clone(),
            turn_id: Some("t1".to_string()),
            decision: ApprovalDecision::Deny,
            message: None,
        });
        assert!(matches!(
            wrong_chat_resolved,
            Err(CoreError::Forbidden(ref msg)) if msg.starts_with("approval_chat_mismatch:")
        ));

        // Wrong turn_id on already-resolved approval returns 409 Conflict.
        let wrong_turn_resolved = broker.decide(&DecideApprovalRequest {
            chat_id: "default".to_string(),
            approval_id: payload.approval_id.clone(),
            turn_id: Some("other-turn".to_string()),
            decision: ApprovalDecision::Deny,
            message: None,
        });
        assert!(matches!(
            wrong_turn_resolved,
            Err(CoreError::Conflict { code: "approval_turn_mismatch", .. })
        ));

        // Duplicate decide is idempotent.
        let dup = broker
            .decide(&DecideApprovalRequest {
                chat_id: "default".to_string(),
                approval_id: payload.approval_id,
                turn_id: Some("t1".to_string()),
                decision: ApprovalDecision::Deny,
                message: None,
            })
            .unwrap();
        assert!(dup.already_resolved);
        assert_eq!(dup.decision, ApprovalDecision::AllowSession);

        // Matching follow-up auto-allows via internal unredacted match_rule_key,
        // and emitted resolved payload stays redacted.
        let reg2 = broker.register_or_auto_allow("default", "t1", &req, 60_000);
        match reg2 {
            ApprovalRegistration::AutoAllowed { resolved } => {
                assert!(!resolved.request_id.contains(&secret));
                assert!(
                    !resolved
                        .rule_key
                        .as_deref()
                        .unwrap_or("")
                        .contains(&secret)
                );
            }
            ApprovalRegistration::Pending { .. } => panic!("expected auto-allow"),
        }

        // Downgrade clears rules and denies pending.
        broker.downgrade_all();
        let reg3 = broker.register_or_auto_allow("default", "t2", &req, 60_000);
        assert!(matches!(reg3, ApprovalRegistration::Pending { .. }));
        let denied = broker.downgrade_all();
        assert_eq!(denied, 1);
        assert!(broker.list_pending("default").is_empty());
    }
}
