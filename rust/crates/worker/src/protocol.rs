use std::path::{Path, PathBuf};

use herdr_bot_core::{redact_text, strip_vt};
use serde::{Deserialize, Deserializer, Serialize, de::DeserializeOwned};

use crate::attempt_dir::{AttemptDirectory, ReadFailure};
use crate::{WorkerError, WorkerResult};

pub const ATTEMPT_PROTOCOL_VERSION: u8 = 1;
pub const MAX_EVENT_FILE_BYTES: usize = 64 * 1024;
pub const MAX_EVENTS_PER_ATTEMPT: usize = 50;
pub(crate) const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

pub(crate) fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(de: D) -> Result<Option<T>, D::Error> {
    T::deserialize(de).map(Some)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkerEventKind { Done, Question, Escalation }

impl WorkerEventKind {
    pub fn as_str(self) -> &'static str {
        match self { Self::Done => "done", Self::Question => "question", Self::Escalation => "escalation" }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerEvent {
    pub protocol_version: u8,
    pub event_id: String,
    pub seq: u64,
    pub kind: WorkerEventKind,
    pub text: String,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub choices: Option<Vec<String>>,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub allow_text: Option<bool>,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub diff_summary: Option<String>,
}

impl WorkerEvent {
    pub fn validate(&mut self) -> WorkerResult<()> {
        if self.protocol_version != ATTEMPT_PROTOCOL_VERSION || !valid_event_id(&self.event_id)
            || !(1..=MAX_SAFE_INTEGER).contains(&self.seq) || utf16_len(&self.text) > 60_000
            || self.diff_summary.as_ref().is_some_and(|text| utf16_len(text) > 32_000)
            || !normalize_choices(self.choices.as_mut()) {
            return Err(WorkerError::InvalidInput("Invalid Worker event schema"));
        }
        Ok(())
    }

    pub(crate) fn redact(&mut self, secrets: &[String]) {
        self.text = redact_text(&self.text, secrets);
        if let Some(choices) = &mut self.choices {
            for choice in choices { *choice = redact_text(choice, secrets); }
        }
        if let Some(diff) = &mut self.diff_summary { *diff = redact_text(diff, secrets); }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkerAnswerStatus { Answered, Rejected, Dismissed }

impl WorkerAnswerStatus {
    fn as_str(self) -> &'static str {
        match self { Self::Answered => "answered", Self::Rejected => "rejected", Self::Dismissed => "dismissed" }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerAnswer {
    pub protocol_version: u8,
    pub event_id: String,
    pub status: WorkerAnswerStatus,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub choice: Option<String>,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub answered_by: Option<String>,
    pub answered_at: u64,
}

impl WorkerAnswer {
    pub fn new(event_id: String, status: WorkerAnswerStatus, answered_at: u64) -> Self {
        Self { protocol_version: ATTEMPT_PROTOCOL_VERSION, event_id, status, choice: None,
            text: None, reason: None, answered_by: None, answered_at }
    }

    pub fn validate(&self) -> WorkerResult<()> {
        if self.protocol_version != ATTEMPT_PROTOCOL_VERSION || !valid_event_id(&self.event_id)
            || self.answered_at > MAX_SAFE_INTEGER
            || self.text.as_ref().is_some_and(|v| utf16_len(v) > 8_000)
            || self.reason.as_ref().is_some_and(|v| utf16_len(v) > 500)
            || self.answered_by.as_ref().is_some_and(|v| utf16_len(v) > 128) {
            return Err(WorkerError::InvalidInput("Invalid Worker answer schema"));
        }
        Ok(())
    }

    fn redact(&mut self, secrets: &[String]) {
        for text in [&mut self.choice, &mut self.text, &mut self.reason, &mut self.answered_by]
            .into_iter().flatten() {
            *text = redact_text(text, secrets);
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, thiserror::Error)]
#[serde(rename_all = "snake_case")]
pub enum RejectedEventCode {
    #[error("Invalid event filename or event_id")] InvalidEventId,
    #[error("Refusing to read a symbolic link")] Symlink,
    #[error("Expected a regular file")] NotRegularFile,
    #[error("Refusing hardlinked file (nlink != 1)")] Hardlink,
    #[error("Expected file mode 0600")] InvalidMode,
    #[error("File uid does not match current user")] InvalidUid,
    #[error("File exceeds size limit")] TooLarge,
    #[error("File changed while being read")] ConcurrentModification,
    #[error("Invalid JSON payload")] InvalidJson,
    #[error("Invalid event schema")] InvalidSchema,
    #[error("Filename event_id does not match payload event_id")] EventIdMismatch,
    #[error("Attempt event scan limit exceeded")] LimitExceeded,
    #[error("Could not read the Worker file")] IoError,
}

#[derive(Debug)]
pub struct RejectedEvent {
    pub file_name: String,
    pub event_id: Option<String>,
    pub code: RejectedEventCode,
    pub reason: String,
}

#[derive(Debug)]
pub struct ScannedEvent {
    pub file_name: String,
    pub file_path: PathBuf,
    pub file_identity: String,
    pub event: WorkerEvent,
}

#[derive(Debug)]
pub struct EventScan {
    pub attempt_identity: String,
    pub events: Vec<ScannedEvent>,
    pub rejected: Vec<RejectedEvent>,
}

pub fn valid_event_id(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
}

pub(crate) fn utf16_len(value: &str) -> usize { value.encode_utf16().count() }

pub(crate) fn truncate_utf16(value: &str, max: usize) -> &str {
    let mut units = 0;
    for (index, ch) in value.char_indices() {
        units += ch.len_utf16();
        if units > max { return &value[..index]; }
    }
    value
}

pub(crate) fn normalize_choices(choices: Option<&mut Vec<String>>) -> bool {
    let Some(choices) = choices else { return true; };
    choices.len() <= 20 && choices.iter_mut().all(|choice| {
        *choice = choice.trim().to_owned();
        !choice.is_empty() && utf16_len(choice) <= 256
    })
}

pub fn assert_attempt_directory(path: &Path, expected_identity: Option<&str>) -> WorkerResult<String> {
    Ok(AttemptDirectory::open(path, expected_identity)?.identity().to_owned())
}

fn event_id_from_filename(name: &str) -> Option<&str> {
    name.strip_prefix("ev.")?.strip_suffix(".json").filter(|id| valid_event_id(id))
}

fn payload_bytes(value: &impl Serialize) -> WorkerResult<Vec<u8>> {
    let mut bytes = serde_json::to_vec(value)?;
    bytes.push(b'\n');
    if bytes.len() > MAX_EVENT_FILE_BYTES { return Err(RejectedEventCode::TooLarge.into()); }
    Ok(bytes)
}

pub fn write_event(
    path: &Path, expected_identity: Option<&str>, mut event: WorkerEvent, secrets: &[String],
) -> WorkerResult<ScannedEvent> {
    event.validate()?;
    payload_bytes(&event)?;
    event.redact(secrets);
    event.validate()?;
    let bytes = payload_bytes(&event)?;
    let dir = AttemptDirectory::open(path, expected_identity)?;
    let file_name = format!("ev.{}.json", event.event_id);
    let file_identity = dir.write(&file_name, &bytes)?;
    Ok(ScannedEvent { file_path: dir.path().join(&file_name), file_name, file_identity, event })
}

pub fn scan_worker_events(path: &Path, expected_identity: &str, secrets: &[String]) -> WorkerResult<EventScan> {
    let dir = AttemptDirectory::open(path, Some(expected_identity))?;
    let mut names = dir.event_names()?;
    names.sort_unstable();
    let mut events = Vec::new();
    let mut rejected = Vec::new();
    for (index, file_name) in names.into_iter().enumerate() {
        let id = event_id_from_filename(&file_name);
        let result = if index >= MAX_EVENTS_PER_ATTEMPT {
            Err(ReadFailure::Rejected(RejectedEventCode::LimitExceeded))
        } else if let Some(id) = id {
            read_event(&dir, &file_name, id, secrets)
        } else {
            Err(ReadFailure::Rejected(RejectedEventCode::InvalidEventId))
        };
        match result {
            Ok(Some(item)) => events.push(item),
            Ok(None) => {},
            Err(ReadFailure::Rejected(code)) => rejected.push(RejectedEvent {
                event_id: id.map(str::to_owned), file_name, code, reason: code.to_string(),
            }),
            Err(ReadFailure::DirectoryChanged(error)) => return Err(error),
        }
    }
    events.sort_by(|a, b| (a.event.seq, &a.event.event_id).cmp(&(b.event.seq, &b.event.event_id)));
    Ok(EventScan { attempt_identity: dir.identity().to_owned(), events, rejected })
}

fn read_event(dir: &AttemptDirectory, name: &str, id: &str, secrets: &[String]) -> Result<Option<ScannedEvent>, ReadFailure> {
    let Some(file) = dir.read(name, MAX_EVENT_FILE_BYTES)? else { return Ok(None); };
    let mut event: WorkerEvent = decode(&file.bytes)?;
    event.validate().map_err(|_| RejectedEventCode::InvalidSchema)?;
    if event.event_id != id { return Err(RejectedEventCode::EventIdMismatch.into()); }
    event.redact(secrets);
    Ok(Some(ScannedEvent { file_name: name.to_owned(), file_path: dir.path().join(name),
        file_identity: file.identity, event }))
}

pub(crate) fn decode<T: DeserializeOwned>(bytes: &[u8]) -> Result<T, RejectedEventCode> {
    serde_json::from_slice(bytes).map_err(|error| {
        if error.is_data() { RejectedEventCode::InvalidSchema } else { RejectedEventCode::InvalidJson }
    })
}

pub fn consume_worker_event_file(path: &Path, identity: &str, file: &str, expected_file_identity: &str) -> WorkerResult<bool> {
    if event_id_from_filename(file).is_none() { return Err(RejectedEventCode::InvalidEventId.into()); }
    AttemptDirectory::open(path, Some(identity))?.consume(file, expected_file_identity)
}

pub fn write_worker_answer(path: &Path, identity: &str, mut answer: WorkerAnswer, secrets: &[String]) -> WorkerResult<PathBuf> {
    answer.validate()?;
    payload_bytes(&answer)?;
    answer.redact(secrets);
    answer.validate()?;
    let bytes = payload_bytes(&answer)?;
    let dir = AttemptDirectory::open(path, Some(identity))?;
    let name = format!("answer.{}.json", answer.event_id);
    dir.write(&name, &bytes)?;
    Ok(dir.path().join(name))
}

pub fn read_worker_answer(path: &Path, expected_identity: Option<&str>, id: &str, secrets: &[String]) -> WorkerResult<Option<WorkerAnswer>> {
    if !valid_event_id(id) { return Err(RejectedEventCode::InvalidEventId.into()); }
    let dir = AttemptDirectory::open(path, expected_identity)?;
    let Some(file) = dir.read(&format!("answer.{id}.json"), MAX_EVENT_FILE_BYTES)? else { return Ok(None); };
    let mut answer: WorkerAnswer = decode(&file.bytes)?;
    answer.validate()?;
    if answer.event_id != id { return Err(RejectedEventCode::EventIdMismatch.into()); }
    answer.redact(secrets);
    Ok(Some(answer))
}

pub fn format_pty_answer_prompt(answer: &WorkerAnswer, secrets: &[String]) -> WorkerResult<String> {
    answer.validate()?;
    let mut parts = Vec::new();
    for (label, field, limit) in [("choice", &answer.choice, 256), ("text", &answer.text, 1500),
        ("reason", &answer.reason, 256), ("by", &answer.answered_by, 64)] {
        let Some(field) = field else { continue; };
        let clean = strip_vt(&redact_text(field, secrets)).chars().filter_map(|ch| match ch {
            '\r' | '\n' | '\t' | '\u{2028}' | '\u{2029}' => Some(' '),
            '\u{0000}'..='\u{001f}' | '\u{007f}'..='\u{009f}' | '\u{202a}'..='\u{202e}'
                | '\u{2066}'..='\u{2069}' => None,
            _ => Some(ch),
        }).collect::<String>();
        let clean = redact_text(&clean.split(' ').filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" "), secrets);
        let clipped = truncate_utf16(clean.trim(), limit);
        if !clipped.is_empty() {
            let suffix = if clipped.len() < clean.trim().len() { "... (truncated)" } else { "" };
            parts.push(format!("{label}: {clipped}{suffix}"));
        }
    }
    parts.push(format!("Fallback: hc-bot reply read-answer {}", answer.event_id));
    Ok(format!("[Herdr answer event={} status={}] {}", answer.event_id, answer.status.as_str(), parts.join(" | ")))
}
