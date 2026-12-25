use std::ffi::CString;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use uuid::Uuid;

use crate::protocol::RejectedEventCode;
use crate::{WorkerError, WorkerResult};

pub(crate) enum ReadFailure {
    Rejected(RejectedEventCode),
    DirectoryChanged(WorkerError),
}

impl From<RejectedEventCode> for ReadFailure {
    fn from(code: RejectedEventCode) -> Self { Self::Rejected(code) }
}

impl From<ReadFailure> for WorkerError {
    fn from(error: ReadFailure) -> Self {
        match error {
            ReadFailure::Rejected(code) => code.into(),
            ReadFailure::DirectoryChanged(error) => error,
        }
    }
}

pub(crate) struct PrivateFile {
    pub bytes: Vec<u8>,
    pub identity: String,
}

/// All file mutations are relative to the verified directory descriptor.
pub(crate) struct AttemptDirectory {
    file: File,
    path: PathBuf,
    identity: String,
}

fn current_uid() -> u32 {
    // SAFETY: getuid takes no pointers and returns the real process UID.
    unsafe { libc::getuid() }
}

fn private_directory(info: &Metadata) -> bool {
    info.is_dir() && info.uid() == current_uid() && info.mode() & 0o777 == 0o700
}

pub(crate) fn file_identity(info: &Metadata) -> io::Result<String> {
    // Metadata::created reads st_birthtimespec on macOS and statx btime on Linux.
    let created = info.created()?;
    let birth_ns = match created.duration_since(UNIX_EPOCH) {
        Ok(value) => value.as_nanos() as i128,
        Err(value) => -(value.duration().as_nanos() as i128),
    };
    Ok(format!("{}:{}:{birth_ns}", info.dev(), info.ino()))
}

fn check_metadata(info: &Metadata) -> Result<(), RejectedEventCode> {
    if !info.is_file() { return Err(RejectedEventCode::NotRegularFile); }
    if info.nlink() != 1 { return Err(RejectedEventCode::Hardlink); }
    if info.mode() & 0o777 != 0o600 { return Err(RejectedEventCode::InvalidMode); }
    if info.uid() != current_uid() { return Err(RejectedEventCode::InvalidUid); }
    Ok(())
}

impl AttemptDirectory {
    pub fn open(path: &Path, expected: Option<&str>) -> WorkerResult<Self> {
        use std::ffi::OsStr;
        let raw = path.to_str().ok_or(WorkerError::InvalidInput("Invalid Worker attempt path"))?;
        if !path.is_absolute() || raw.encode_utf16().count() > 4096 || raw.bytes().any(|byte| byte < 32 || byte == 127) {
            return Err(WorkerError::InvalidInput("Invalid Worker attempt path"));
        }
        let path = if raw == "/" { path } else { Path::new(OsStr::new(raw.trim_end_matches('/'))) };
        let initial = fs::symlink_metadata(path)?;
        if !private_directory(&initial) {
            return Err(WorkerError::InvalidInput("Expected a private attempt directory (mode 0700, owned by current user)"));
        }
        let identity = file_identity(&initial)?;
        if expected.is_some_and(|value| value != identity) {
            return Err(WorkerError::InvalidInput("Worker attempt directory identity changed"));
        }
        let canonical = path.canonicalize()?;
        let file = OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW).open(&canonical)?;
        let info = file.metadata()?;
        if !private_directory(&info) || file_identity(&info)? != identity {
            return Err(WorkerError::InvalidInput("Worker attempt directory changed during resolution"));
        }
        let dir = Self { file, path: canonical, identity };
        dir.verify()?;
        Ok(dir)
    }

    pub fn identity(&self) -> &str { &self.identity }
    pub fn path(&self) -> &Path { &self.path }

    fn verify(&self) -> WorkerResult<()> {
        let info = fs::symlink_metadata(&self.path)?;
        if !private_directory(&info) || file_identity(&info)? != self.identity {
            return Err(WorkerError::InvalidInput("Worker attempt directory identity changed"));
        }
        Ok(())
    }

    pub fn event_names(&self) -> WorkerResult<Vec<String>> {
        let mut names = Vec::new();
        for entry in fs::read_dir(&self.path)? {
            let file = entry?.file_name();
            if file.as_bytes().len() >= 8 && file.as_bytes().starts_with(b"ev.") && file.as_bytes().ends_with(b".json") {
                names.push(file.to_string_lossy().into_owned());
            }
        }
        self.verify()?;
        Ok(names)
    }

    fn open_file(&self, name: &CString, mode: i32) -> io::Result<File> {
        // SAFETY: the directory and the NUL-terminated basename outlive openat.
        let fd = unsafe { libc::openat(self.file.as_raw_fd(), name.as_ptr(), mode | libc::O_NOFOLLOW | libc::O_CLOEXEC, 0o600) };
        if fd < 0 { return Err(io::Error::last_os_error()); }
        // SAFETY: successful openat yields a new owned descriptor.
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    pub fn read(&self, name: &str, limit: usize) -> Result<Option<PrivateFile>, ReadFailure> {
        let name = basename(name)?;
        let result = self.read_inner(&name, limit);
        self.verify().map_err(ReadFailure::DirectoryChanged)?;
        result.map_err(Into::into)
    }

    fn read_inner(&self, name: &CString, limit: usize) -> Result<Option<PrivateFile>, RejectedEventCode> {
        let file = match self.open_file(name, libc::O_RDONLY | libc::O_NONBLOCK) {
            Ok(file) => file,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) if matches!(err.raw_os_error(), Some(libc::ELOOP | libc::EMLINK)) => return Err(RejectedEventCode::Symlink),
            Err(_) => return Err(RejectedEventCode::IoError),
        };
        let before = file.metadata().map_err(|_| RejectedEventCode::IoError)?;
        check_metadata(&before)?;
        if before.len() > limit as u64 { return Err(RejectedEventCode::TooLarge); }
        let mut bytes = Vec::with_capacity(before.len() as usize + 1);
        (&file).take(before.len() + 1).read_to_end(&mut bytes).map_err(|_| RejectedEventCode::IoError)?;
        let after = file.metadata().map_err(|_| RejectedEventCode::IoError)?;
        let identity = file_identity(&before).map_err(|_| RejectedEventCode::IoError)?;
        if bytes.len() as u64 != before.len() || before.len() != after.len()
            || (before.ctime(), before.ctime_nsec(), before.mtime(), before.mtime_nsec())
                != (after.ctime(), after.ctime_nsec(), after.mtime(), after.mtime_nsec())
            || file_identity(&after).map_err(|_| RejectedEventCode::IoError)? != identity {
            return Err(RejectedEventCode::ConcurrentModification);
        }
        Ok(Some(PrivateFile { bytes, identity }))
    }

    pub fn write(&self, name: &str, bytes: &[u8]) -> WorkerResult<String> {
        let target = basename(name)?;
        let temp = basename(&format!(".worker-{}.tmp", Uuid::new_v4()))?;
        let mut file = self.open_file(&temp, libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL)?;
        let result = (|| {
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
            file.write_all(bytes)?;
            file.sync_all()?;
            let identity = file_identity(&file.metadata()?)?;
            self.verify()?;
            let fd = self.file.as_raw_fd();
            // SAFETY: both basenames and the directory descriptor are valid for this call.
            if unsafe { libc::renameat(fd, temp.as_ptr(), fd, target.as_ptr()) } != 0 {
                return Err(io::Error::last_os_error().into());
            }
            self.file.sync_all()?;
            Ok(identity)
        })();
        if result.is_err() { let _ = self.unlink(&temp); }
        result
    }

    fn unlink(&self, name: &CString) -> io::Result<bool> {
        // SAFETY: name is a NUL-terminated basename and the file owns the directory descriptor.
        if unsafe { libc::unlinkat(self.file.as_raw_fd(), name.as_ptr(), 0) } == 0 { return Ok(true); }
        let error = io::Error::last_os_error();
        if error.kind() == io::ErrorKind::NotFound { Ok(false) } else { Err(error) }
    }

    pub fn consume(&self, name: &str, expected: &str) -> WorkerResult<bool> {
        let name = basename(name)?;
        let file = match self.open_file(&name, libc::O_RDONLY | libc::O_NONBLOCK) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error.into()),
        };
        let info = file.metadata()?;
        check_metadata(&info)?;
        self.verify()?;
        if file_identity(&info)? != expected { return Ok(false); }
        Ok(self.unlink(&name)?)
    }
}

fn basename(name: &str) -> Result<CString, RejectedEventCode> {
    if name.is_empty() || name == "." || name == ".." || name.contains('/') {
        return Err(RejectedEventCode::InvalidEventId);
    }
    CString::new(name).map_err(|_| RejectedEventCode::InvalidEventId)
}
