mod attempt_dir;
pub mod control_plane;
mod delivery;
mod dispatch_record;
pub mod dispatcher;
pub mod guard;
pub mod hc_client;
mod launch;
pub mod protocol;
mod questions;
mod reap;
pub mod reply;
pub mod run_store;
mod run_transitions;
pub mod supervisor;
mod worker_storage;
mod worktree;

pub use control_plane::WorkerControlPlane;
pub use dispatcher::WorkerDispatcher;
pub use dispatch_record::TerminalDispatchStatus;
pub use guard::{TerminalFingerprint, WorkerAgent};
pub use hc_client::{CliHcClient, HcClient, HcError};
pub use run_store::RunStore;
pub use run_transitions::EventOutcome;
pub use supervisor::RunSupervisor;

#[derive(Debug, thiserror::Error)]
pub enum WorkerError {
    #[error(transparent)]
    Core(#[from] herdr_bot_core::CoreError),
    #[error(transparent)]
    Hc(#[from] HcError),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
    #[error(transparent)]
    File(#[from] protocol::RejectedEventCode),
    #[error("{0}")]
    InvalidInput(&'static str),
    #[error("{0}")]
    NotFound(&'static str),
    #[error("{0}")]
    Conflict(&'static str),
    #[error("version_conflict")]
    VersionConflict { status: String, version: u64 },
    #[error("Answer does not match allowed choices or text policy")]
    InvalidAnswer,
    #[error("{0}")]
    Unavailable(&'static str),
}

pub type WorkerResult<T> = Result<T, WorkerError>;

pub(crate) fn valid_id(value: &str) -> bool {
    valid_line(value, 512)
}

pub(crate) fn valid_line(value: &str, max: usize) -> bool {
    !value.is_empty() && protocol::utf16_len(value) <= max
        && !value.bytes().any(|byte| byte < 32 || byte == 127)
}

pub(crate) fn trim_text(value: &str, max: usize) -> WorkerResult<&str> {
    let value = value.trim();
    if value.is_empty() || protocol::utf16_len(value) > max || value.contains('\0') {
        Err(WorkerError::InvalidInput("Invalid text length or content"))
    } else {
        Ok(value)
    }
}

#[cfg(test)]
mod tests;
