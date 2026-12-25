use std::fs;
use std::io::ErrorKind;
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::Duration;

use herdr_bot_core::{CoreConfig, DbHandle, ensure_private_directory, handle_hook_event, load_bot_config};
use tokio::io::AsyncReadExt;
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::watch;

use crate::server::wait_for_stop;

const MAX_FRAME_BYTES: usize = 256 * 1024;
const CONNECTION_TIMEOUT: Duration = Duration::from_secs(1);
const STALE_PROBE_TIMEOUT: Duration = Duration::from_millis(300);

pub(crate) struct HookListenerGuard {
    path: PathBuf,
    dev: u64,
    ino: u64,
    listener: UnixListener,
}

impl HookListenerGuard {
    pub(crate) async fn bind(state_dir: &Path) -> std::io::Result<Self> {
        ensure_private_directory(state_dir)
            .map_err(|e| std::io::Error::new(ErrorKind::PermissionDenied, e.to_string()))?;
        let sock_path = state_dir.join("botd.sock");
        remove_stale_socket(&sock_path).await?;
        let listener = UnixListener::bind(&sock_path)?;
        fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600))?;
        let meta = fs::symlink_metadata(&sock_path)?;
        Ok(Self {
            path: sock_path,
            dev: meta.dev(),
            ino: meta.ino(),
            listener,
        })
    }

    pub(crate) async fn run(
        self,
        db: DbHandle,
        config: CoreConfig,
        mut stopping: watch::Receiver<bool>,
    ) {
        loop {
            tokio::select! {
                biased;
                _ = wait_for_stop(&mut stopping) => break,
                accepted = self.listener.accept() => {
                    let Ok((stream, _)) = accepted else {
                        if *stopping.borrow() {
                            break;
                        }
                        continue;
                    };
                    let db = db.clone();
                    let config = config.clone();
                    tokio::spawn(async move {
                        handle_connection(stream, db, config).await;
                    });
                }
            }
        }
    }
}

impl Drop for HookListenerGuard {
    fn drop(&mut self) {
        if let Ok(meta) = fs::symlink_metadata(&self.path)
            && meta.dev() == self.dev
            && meta.ino() == self.ino
        {
            let _ = fs::remove_file(&self.path);
        }
    }
}

async fn remove_stale_socket(path: &Path) -> std::io::Result<()> {
    let existing = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    if !existing.file_type().is_socket() {
        return Err(std::io::Error::new(
            ErrorKind::InvalidInput,
            format!("Expected a Unix socket at {}", path.display()),
        ));
    }
    let stale = match tokio::time::timeout(STALE_PROBE_TIMEOUT, UnixStream::connect(path)).await {
        Ok(Ok(_stream)) => false,
        Ok(Err(err)) => err.kind() == ErrorKind::ConnectionRefused,
        Err(_) => false,
    };
    if !stale {
        return Err(std::io::Error::new(
            ErrorKind::AddrInUse,
            format!("Hook endpoint is already listening: {}", path.display()),
        ));
    }
    let current = fs::symlink_metadata(path)?;
    if !current.file_type().is_socket()
        || current.dev() != existing.dev()
        || current.ino() != existing.ino()
    {
        return Err(std::io::Error::new(
            ErrorKind::AlreadyExists,
            "Hook endpoint changed while starting",
        ));
    }
    fs::remove_file(path)
}

async fn handle_connection(mut stream: UnixStream, db: DbHandle, config: CoreConfig) {
    let frame = tokio::time::timeout(CONNECTION_TIMEOUT, read_frame(&mut stream)).await;
    drop(stream);
    let Ok(Some(line)) = frame else {
        return;
    };
    let _ = tokio::task::spawn_blocking(move || {
        let Ok(bot_cfg) = load_bot_config(&config.config_dir, &config.state_dir, "main") else {
            return;
        };
        if let Err(err) = handle_hook_event(&db, &bot_cfg, &line) {
            eprintln!("[herdr-bot] hook event error: {err}");
        }
    })
    .await;
}

async fn read_frame(stream: &mut UnixStream) -> Option<String> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        if buf.len() + n > MAX_FRAME_BYTES {
            return None;
        }
        if let Some(nl) = chunk[..n].iter().position(|&b| b == b'\n') {
            buf.extend_from_slice(&chunk[..nl]);
            return String::from_utf8(buf).ok();
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}
