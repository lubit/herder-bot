use std::collections::{BTreeMap, HashSet, VecDeque};
use std::env;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};

use uuid::Uuid;

const MAX_ENTRIES: usize = 8_000;
const MAX_DEPTH: usize = 16;
const IGNORE_BATCH_SIZE: usize = 512;
const EDITOR_ENV_VARS: &[&str] = &["HERDR_BOT_EDITOR", "VISUAL", "EDITOR"];
const PATH_EDITORS: &[&str] = &["hx", "nvim", "micro", "vim", "vi", "nano"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileEntry {
    pub path: String,
    pub is_dir: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FileIndex {
    pub entries: Vec<FileEntry>,
    pub truncated: bool,
}

impl FileIndex {
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn matches(&self, raw_query: &str, limit: usize) -> Vec<&FileEntry> {
        if limit == 0 {
            return Vec::new();
        }
        let relative_query = raw_query.trim_start_matches("./");
        let query = relative_query.to_lowercase();
        let directory = raw_query.ends_with('/').then_some(relative_query);
        let typed_parent = relative_query.rsplit_once('/').map(|(parent, _)| parent);
        let show_hidden = relative_query
            .rsplit('/')
            .next()
            .unwrap_or_default()
            .starts_with('.');
        let mut ranked: Vec<_> = self
            .entries
            .iter()
            .filter_map(|entry| {
                let path = entry.path.trim_end_matches('/');
                let remaining = if let Some(directory) = directory {
                    // Use the actual directory spelling so case-sensitive workspaces stay scoped.
                    path.strip_prefix(directory)?
                } else {
                    typed_parent
                        .and_then(|parent| path.strip_prefix(parent)?.strip_prefix('/'))
                        .unwrap_or(path)
                };
                if !show_hidden && remaining.split('/').any(|part| part.starts_with('.')) {
                    return None;
                }

                let rank = if directory.is_some() {
                    0
                } else {
                    let lower = path.to_lowercase();
                    if lower == query {
                        0
                    } else if lower.starts_with(&query) {
                        1
                    } else if lower.split('/').any(|part| part.starts_with(&query)) {
                        2
                    } else if lower.contains(&query) {
                        3
                    } else {
                        let mut chars = lower.chars();
                        if !query.chars().all(|wanted| chars.any(|ch| ch == wanted)) {
                            return None;
                        }
                        4
                    }
                };
                let depth = path.bytes().filter(|&ch| ch == b'/').count();
                Some((
                    (rank, depth, entry.path.chars().count(), entry.path.as_str()),
                    entry,
                ))
            })
            .collect();
        ranked.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        ranked
            .into_iter()
            .take(limit)
            .map(|(_, entry)| entry)
            .collect()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FilePickerRequest {
    pub start_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileChooserResult {
    pub selected: Vec<PathBuf>,
    pub last_cwd: Option<PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileChooserError {
    NotInstalled {
        bin: String,
    },
    InvalidStartPath {
        path: PathBuf,
        reason: String,
    },
    SpawnFailed {
        bin: String,
        reason: String,
    },
    NonZeroExit {
        bin: String,
        code: Option<i32>,
        signal: Option<i32>,
    },
    Io(String),
}

impl FileChooserError {
    pub fn user_message(&self) -> String {
        match self {
            Self::NotInstalled { bin } => {
                format!(
                    "{bin} was not found. Install yazi or use @file: to complete workspace paths."
                )
            }
            Self::InvalidStartPath { path, reason } => {
                format!("Cannot open {}: {reason}", path.display())
            }
            Self::SpawnFailed { bin, reason } => format!("Could not start {bin}: {reason}"),
            Self::NonZeroExit {
                bin,
                code: Some(code),
                ..
            } => {
                format!("{bin} exited with status {code}.")
            }
            Self::NonZeroExit {
                bin,
                signal: Some(signal),
                ..
            } => {
                format!("{bin} was terminated by signal {signal}.")
            }
            Self::NonZeroExit { bin, .. } => format!("{bin} exited unsuccessfully."),
            Self::Io(message) => message.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EditTarget {
    Draft,
    File(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExternalEditorError {
    NotFound {
        source: String,
        program: String,
    },
    InvalidCommand {
        source: String,
        reason: String,
    },
    InvalidTarget {
        path: PathBuf,
        reason: String,
    },
    SpawnFailed {
        program: String,
        reason: String,
    },
    NonZeroExit {
        program: String,
        code: Option<i32>,
        signal: Option<i32>,
    },
    Io(String),
}

impl ExternalEditorError {
    pub fn user_message(&self) -> String {
        match self {
            Self::NotFound { source, program } if source == "PATH" => format!(
                "No terminal editor found on PATH (tried {program}). Set HERDR_BOT_EDITOR or install one with brew install micro or brew install helix."
            ),
            Self::NotFound { source, program } => format!(
                "Editor {program} from {source} was not found. Check {source} or set it to the editor's full path."
            ),
            Self::InvalidCommand { source, reason } => {
                format!("Invalid editor command in {source}: {reason}")
            }
            Self::InvalidTarget { path, reason } => {
                format!("Cannot edit {}: {reason}", path.display())
            }
            Self::SpawnFailed { program, reason } => format!("Could not start {program}: {reason}"),
            Self::NonZeroExit {
                program,
                code: Some(code),
                ..
            } => format!("{program} exited with status {code}."),
            Self::NonZeroExit {
                program,
                signal: Some(signal),
                ..
            } => format!("{program} was terminated by signal {signal}."),
            Self::NonZeroExit { program, .. } => format!("{program} exited unsuccessfully."),
            Self::Io(message) => message.clone(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum EntryKind {
    File,
    Directory,
    LinkedDirectory,
}

impl EntryKind {
    fn from_file_type(file_type: fs::FileType, path: &Path) -> Self {
        if file_type.is_dir() {
            Self::Directory
        } else if file_type.is_symlink() && path.is_dir() {
            Self::LinkedDirectory
        } else {
            Self::File
        }
    }
}

#[derive(Default)]
struct IndexBuilder {
    entries: BTreeMap<String, EntryKind>,
    truncated: bool,
}

impl IndexBuilder {
    fn insert(&mut self, path: &str, kind: EntryKind) -> bool {
        if self.entries.len() == MAX_ENTRIES && !self.entries.contains_key(path) {
            self.truncated = true;
            return false;
        }
        self.entries.insert(path.to_owned(), kind);
        true
    }

    fn finish(self) -> FileIndex {
        FileIndex {
            entries: self
                .entries
                .into_iter()
                .map(|(mut path, kind)| {
                    let is_dir = kind != EntryKind::File;
                    if is_dir {
                        path.push('/');
                    }
                    FileEntry { path, is_dir }
                })
                .collect(),
            truncated: self.truncated,
        }
    }
}

fn indexable_name(name: &str) -> bool {
    !name.chars().any(char::is_control)
        && !matches!(
            name,
            ".git"
                | "node_modules"
                | "target"
                | "dist"
                | ".next"
                | ".turbo"
                | ".venv"
                | "__pycache__"
                | ".DS_Store"
        )
}

fn relative_child(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_owned()
    } else {
        format!("{parent}/{name}")
    }
}

pub fn scan_workspace(root: &Path) -> io::Result<FileIndex> {
    if let Ok(mut index) = scan_git_workspace(root) {
        if index.entries.len() < MAX_ENTRIES || !index.truncated {
            // Keep the files Git reported if ignore lookup for supplemental directories fails.
            let _ = supplement_git_directories(root, &mut index);
        }
        return Ok(index.finish());
    }
    let mut index = IndexBuilder::default();
    scan_directory(root, "", 1, &mut index)?;
    Ok(index.finish())
}

fn scan_git_workspace(root: &Path) -> io::Result<IndexBuilder> {
    let mut child = git_command(root)
        .args([
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
            "--",
            ".",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let stdout = child.stdout.take().expect("git stdout is piped");
    let mut index = IndexBuilder::default();
    let complete = read_git_paths(root, BufReader::new(stdout), &mut index);
    if !matches!(complete, Ok(true)) {
        // Reap Git after reaching the index cap or encountering a pipe error.
        let _ = child.kill();
    }
    let status = child.wait()?;
    if complete? && !status.success() {
        return Err(io::Error::other("git ls-files failed"));
    }
    Ok(index)
}

fn read_git_paths(
    root: &Path,
    mut paths: impl BufRead,
    index: &mut IndexBuilder,
) -> io::Result<bool> {
    let mut record = Vec::new();
    loop {
        record.clear();
        if paths.read_until(0, &mut record)? == 0 {
            return Ok(true);
        }
        let bytes = record.strip_suffix(b"\0").unwrap_or(&record);
        let Ok(path) = std::str::from_utf8(bytes) else {
            continue;
        };
        let mut path = path.trim_end_matches('/');
        if path.is_empty() || !path.split('/').all(indexable_name) {
            continue;
        }
        if let Some((end, _)) = path.match_indices('/').nth(MAX_DEPTH - 1) {
            index.truncated = true;
            path = &path[..end];
        }
        if !add_git_path(root, path, index) {
            return Ok(false);
        }
    }
}

fn git_command(root: &Path) -> Command {
    let mut command = Command::new("git");
    command.arg("-C").arg(root);
    command
}

fn add_git_path(root: &Path, path: &str, index: &mut IndexBuilder) -> bool {
    for (end, _) in path.match_indices('/') {
        let parent = &path[..end];
        match index.entries.get(parent) {
            Some(EntryKind::Directory) => continue,
            Some(_) => return true,
            None => {}
        }
        let full_path = root.join(parent);
        let Ok(metadata) = full_path.symlink_metadata() else {
            return true;
        };
        let kind = EntryKind::from_file_type(metadata.file_type(), &full_path);
        if kind == EntryKind::File {
            return true;
        }
        if !index.insert(parent, kind) {
            return false;
        }
        if kind == EntryKind::LinkedDirectory {
            return true;
        }
    }
    let full_path = root.join(path);
    match full_path.symlink_metadata() {
        Ok(metadata) => index.insert(
            path,
            EntryKind::from_file_type(metadata.file_type(), &full_path),
        ),
        Err(_) => true,
    }
}

fn scan_directory(
    root: &Path,
    relative: &str,
    depth: usize,
    index: &mut IndexBuilder,
) -> io::Result<bool> {
    let entries = match fs::read_dir(root.join(relative)) {
        Ok(entries) => entries,
        Err(error) if relative.is_empty() => return Err(error),
        Err(_) => return Ok(true),
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str().filter(|name| indexable_name(name)) else {
            continue;
        };
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if depth > MAX_DEPTH {
            index.truncated = true;
            break;
        }
        let path = relative_child(relative, name);
        let kind = EntryKind::from_file_type(file_type, &entry.path());
        if !index.insert(&path, kind) {
            return Ok(false);
        }
        if kind == EntryKind::Directory && !scan_directory(root, &path, depth + 1, index)? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn supplement_git_directories(root: &Path, index: &mut IndexBuilder) -> io::Result<()> {
    let mut directories = VecDeque::from([String::new()]);
    directories.extend(
        index
            .entries
            .iter()
            .filter_map(|(path, kind)| (*kind == EntryKind::Directory).then_some(path.clone())),
    );
    let mut candidates = Vec::with_capacity(IGNORE_BATCH_SIZE);
    while let Some(parent) = directories.pop_front() {
        let full_parent = root.join(&parent);
        // Nested repositories and submodules are separate Git workspaces.
        if (parent.is_empty() || full_parent.join(".git").symlink_metadata().is_err())
            && let Ok(children) = fs::read_dir(full_parent)
        {
            for child in children.flatten() {
                if !child.file_type().is_ok_and(|kind| kind.is_dir()) {
                    continue;
                }
                let name = child.file_name();
                let Some(name) = name.to_str().filter(|name| indexable_name(name)) else {
                    continue;
                };
                let path = relative_child(&parent, name);
                if index.entries.contains_key(&path) {
                    continue;
                }
                candidates.push(path);
                if candidates.len() == IGNORE_BATCH_SIZE
                    && !add_directory_batch(root, &mut candidates, &mut directories, index)?
                {
                    return Ok(());
                }
            }
        }
        if directories.is_empty()
            && !add_directory_batch(root, &mut candidates, &mut directories, index)?
        {
            break;
        }
    }
    Ok(())
}

fn add_directory_batch(
    root: &Path,
    candidates: &mut Vec<String>,
    directories: &mut VecDeque<String>,
    index: &mut IndexBuilder,
) -> io::Result<bool> {
    if candidates.is_empty() {
        return Ok(true);
    }
    let ignored = git_ignored_directories(root, candidates)?;
    for path in candidates.drain(..) {
        if ignored.contains(&path) {
            continue;
        }
        if path.split('/').count() > MAX_DEPTH {
            index.truncated = true;
            continue;
        }
        if !index.insert(&path, EntryKind::Directory) {
            return Ok(false);
        }
        directories.push_back(path);
    }
    Ok(true)
}

fn git_ignored_directories(root: &Path, candidates: &[String]) -> io::Result<HashSet<String>> {
    let mut input = Vec::new();
    for path in candidates {
        // Prefix with ./ so a name beginning with ':' cannot become pathspec magic.
        input.extend_from_slice(b"./");
        input.extend_from_slice(path.as_bytes());
        input.extend_from_slice(b"/\0");
    }
    let mut child = git_command(root)
        .args(["check-ignore", "-z", "--stdin"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut stdin = child.stdin.take().expect("git stdin is piped");
    let output = std::thread::scope(|scope| {
        // Drain the output while writing input so neither pipe can block the other.
        let writer = scope.spawn(move || stdin.write_all(&input));
        let output = child.wait_with_output();
        writer.join().expect("git ignore writer did not panic")?;
        output
    })?;
    if !matches!(output.status.code(), Some(0 | 1)) {
        return Err(io::Error::other("git check-ignore failed"));
    }
    Ok(output
        .stdout
        .split(|&ch| ch == 0)
        .filter_map(|record| {
            let record = std::str::from_utf8(record).ok()?;
            Some(record.strip_prefix("./")?.strip_suffix('/')?.to_owned())
        })
        .collect())
}

pub fn escape_file_ref_path(path: &str) -> String {
    let mut escaped = String::with_capacity(path.len());
    for ch in path.chars() {
        if matches!(ch, '\\' | ' ') {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    escaped
}

pub fn unescape_file_ref_path(escaped: &str) -> String {
    let mut path = String::with_capacity(escaped.len());
    let mut chars = escaped.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\\'
            && let Some(next @ ('\\' | ' ')) = chars.peek().copied()
        {
            chars.next();
            path.push(next);
        } else {
            path.push(ch);
        }
    }
    path
}

fn usable_path(path: &Path) -> Option<&str> {
    path.to_str()
        .filter(|value| !value.chars().any(char::is_control))
}

pub fn format_selected_paths(root: &Path, selected: &[PathBuf]) -> (Vec<String>, usize) {
    let root = std::path::absolute(root).unwrap_or_else(|_| root.to_path_buf());
    let canonical_root = root.canonicalize().ok();
    let paths: Vec<_> = selected
        .iter()
        .filter_map(|selected| {
            usable_path(selected)?;
            let path = root.join(selected);
            if !path.is_absolute() {
                return None;
            }
            let relative = path
                .strip_prefix(&root)
                .ok()
                .filter(|suffix| !suffix.components().any(|part| part == Component::ParentDir))
                .map(Path::to_path_buf)
                .or_else(|| {
                    let canonical = path.canonicalize().ok()?;
                    Some(
                        canonical
                            .strip_prefix(canonical_root.as_ref()?)
                            .ok()?
                            .to_path_buf(),
                    )
                });
            let display = usable_path(relative.as_deref().unwrap_or(&path))?;
            let mut display = if display.is_empty() {
                ".".to_owned()
            } else {
                display.replace(std::path::MAIN_SEPARATOR, "/")
            };
            if path.is_dir() && !display.ends_with('/') {
                display.push('/');
            }
            Some(display)
        })
        .collect();
    let skipped = selected.len() - paths.len();
    (paths, skipped)
}

fn expand_workspace_path(root: &Path, raw: &str) -> io::Result<PathBuf> {
    let home_relative = raw
        .strip_prefix("~/")
        .or_else(|| (raw == "~").then_some(""));
    if let Some(relative) = home_relative {
        let home = env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
            .filter(|home| !home.is_empty())
            .ok_or_else(|| {
                io::Error::new(io::ErrorKind::NotFound, "home directory is unavailable")
            })?;
        let home = std::path::absolute(home)?;
        let relative = relative.trim_start_matches('/');
        return if relative.is_empty() {
            Ok(home)
        } else {
            Ok(home.join(relative))
        };
    }
    let path = Path::new(raw);
    if path.is_absolute() {
        Ok(path.to_path_buf())
    } else {
        Ok(std::path::absolute(root)?.join(path))
    }
}

pub fn resolve_start_dir(
    root: &Path,
    last_cwd: Option<&Path>,
    requested: Option<&str>,
) -> Result<PathBuf, FileChooserError> {
    let root = std::path::absolute(root).map_err(|error| FileChooserError::InvalidStartPath {
        path: root.to_path_buf(),
        reason: error.to_string(),
    })?;
    let path = match requested {
        Some(requested) => expand_workspace_path(&root, requested).map_err(|error| {
            FileChooserError::InvalidStartPath {
                path: PathBuf::from(requested),
                reason: error.to_string(),
            }
        })?,
        None => last_cwd
            .map(|path| root.join(path))
            .filter(|path| path.is_dir())
            .unwrap_or(root),
    };
    let metadata = path
        .metadata()
        .map_err(|error| FileChooserError::InvalidStartPath {
            path: path.clone(),
            reason: error.to_string(),
        })?;
    if metadata.is_dir() || metadata.is_file() {
        Ok(path)
    } else {
        Err(FileChooserError::InvalidStartPath {
            path,
            reason: "expected a directory or file".to_owned(),
        })
    }
}

pub fn resolve_edit_target(root: &Path, raw: &str) -> Result<PathBuf, ExternalEditorError> {
    let decoded = raw.strip_prefix("@file:").map(unescape_file_ref_path);
    let raw = decoded.as_deref().unwrap_or(raw);
    if raw.is_empty() {
        return Err(ExternalEditorError::InvalidTarget {
            path: PathBuf::new(),
            reason: "expected a file path".to_owned(),
        });
    }
    let path =
        expand_workspace_path(root, raw).map_err(|error| ExternalEditorError::InvalidTarget {
            path: PathBuf::from(raw),
            reason: error.to_string(),
        })?;
    let invalid = |reason| ExternalEditorError::InvalidTarget {
        path: path.clone(),
        reason,
    };
    match path.metadata() {
        Ok(metadata) if metadata.is_dir() => {
            return Err(invalid(
                "path is a directory. Use /files to browse it.".to_owned(),
            ));
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            if !path.parent().is_some_and(Path::is_dir) {
                return Err(invalid(
                    "parent directory does not exist or is inaccessible".to_owned(),
                ));
            }
        }
        Err(error) => return Err(invalid(error.to_string())),
    }
    Ok(path)
}

#[derive(Debug, PartialEq, Eq)]
struct EditorCommand {
    source: &'static str,
    program: OsString,
    args: Vec<String>,
}

fn split_editor_command(command: &str) -> Result<Vec<String>, &'static str> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut in_word = false;
    let mut quote = None;
    let mut chars = command.chars();
    while let Some(ch) = chars.next() {
        match (quote, ch) {
            (Some(open), close) if open == close => quote = None,
            (_, '\\') if quote != Some('\'') => {
                let escaped = chars.next().ok_or("trailing backslash")?;
                if quote == Some('"') && !matches!(escaped, '\\' | '"' | '$' | '\u{60}') {
                    word.push('\\');
                }
                word.push(escaped);
            }
            (None, '\'' | '"') => quote = Some(ch),
            (None, ch) if ch.is_whitespace() => {
                if in_word {
                    words.push(std::mem::take(&mut word));
                    in_word = false;
                }
                continue;
            }
            _ => word.push(ch),
        }
        in_word = true;
    }
    if quote.is_some() {
        return Err("unclosed quote");
    }
    if in_word {
        words.push(word);
    }
    Ok(words)
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(metadata) = path.metadata() else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    metadata.is_file()
}

fn resolve_editor_command(
    read_env: impl Fn(&'static str) -> Option<OsString>,
) -> Result<EditorCommand, ExternalEditorError> {
    for &source in EDITOR_ENV_VARS {
        let Some(raw) = read_env(source) else {
            continue;
        };
        let invalid = |reason: &str| ExternalEditorError::InvalidCommand {
            source: source.to_owned(),
            reason: reason.to_owned(),
        };
        let raw = raw.to_str().ok_or_else(|| invalid("expected UTF-8"))?;
        if raw.trim().is_empty() {
            continue;
        }
        let mut words = split_editor_command(raw).map_err(invalid)?.into_iter();
        let program = words
            .next()
            .filter(|word| !word.is_empty())
            .ok_or_else(|| invalid("missing editor executable"))?;
        return Ok(EditorCommand {
            source,
            program: program.into(),
            args: words.collect(),
        });
    }

    if let Some(path) = read_env("PATH") {
        for &name in PATH_EDITORS {
            let program = env::split_paths(&path)
                .filter_map(|directory| std::path::absolute(directory.join(name)).ok())
                .find(|candidate| is_executable_file(candidate));
            if let Some(program) = program {
                return Ok(EditorCommand {
                    source: "PATH",
                    program: program.into_os_string(),
                    args: Vec::new(),
                });
            }
        }
    }
    Err(ExternalEditorError::NotFound {
        source: "PATH".to_owned(),
        program: PATH_EDITORS.join(", "),
    })
}

struct PrivateTempDir(PathBuf);

impl PrivateTempDir {
    fn create(prefix: &str) -> io::Result<Self> {
        let path =
            std::path::absolute(env::temp_dir())?.join(format!("{prefix}-{}", Uuid::new_v4()));
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&path)?;
        Ok(Self(path))
    }
}

impl Drop for PrivateTempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub async fn run_external_file_editor(
    root: &Path,
    target: &Path,
) -> Result<(), ExternalEditorError> {
    let editor = resolve_editor_command(env::var_os)?;
    run_editor(root, target, &editor).await
}

async fn run_editor(
    root: &Path,
    target: &Path,
    editor: &EditorCommand,
) -> Result<(), ExternalEditorError> {
    let root = std::path::absolute(root).map_err(|error| {
        ExternalEditorError::Io(format!(
            "Could not resolve editor working directory: {error}"
        ))
    })?;
    let program = Path::new(&editor.program);
    let executable = if program
        .parent()
        .is_some_and(|parent| !parent.as_os_str().is_empty())
    {
        // Resolve explicit relative executables against the child's working directory.
        root.join(program)
    } else {
        program.to_path_buf()
    };
    let mut child = tokio::process::Command::new(&executable)
        .args(&editor.args)
        .arg(root.join(target))
        .current_dir(&root)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| {
            let program = editor.program.to_string_lossy().into_owned();
            if error.kind() == io::ErrorKind::NotFound {
                ExternalEditorError::NotFound {
                    source: editor.source.to_owned(),
                    program,
                }
            } else {
                ExternalEditorError::SpawnFailed {
                    program,
                    reason: error.to_string(),
                }
            }
        })?;
    let status = child.wait().await.map_err(|error| {
        ExternalEditorError::Io(format!("Could not wait for the editor: {error}"))
    })?;
    if status.success() {
        return Ok(());
    }
    #[cfg(unix)]
    let signal = std::os::unix::process::ExitStatusExt::signal(&status);
    #[cfg(not(unix))]
    let signal = None;
    Err(ExternalEditorError::NonZeroExit {
        program: editor.program.to_string_lossy().into_owned(),
        code: status.code(),
        signal,
    })
}

pub async fn run_draft_editor(
    root: &Path,
    original_draft: &str,
) -> Result<String, ExternalEditorError> {
    let editor = resolve_editor_command(env::var_os)?;
    run_draft_editor_with(root, original_draft, &editor).await
}

async fn run_draft_editor_with(
    root: &Path,
    original_draft: &str,
    editor: &EditorCommand,
) -> Result<String, ExternalEditorError> {
    let temp = PrivateTempDir::create("herdr-edit").map_err(|error| {
        ExternalEditorError::Io(format!(
            "Could not create a temporary draft directory: {error}"
        ))
    })?;
    let path = temp.0.join("draft.md");
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(&path)
        .and_then(|mut file| file.write_all(original_draft.as_bytes()))
        .map_err(|error| ExternalEditorError::Io(format!("Could not write the draft: {error}")))?;

    run_editor(root, &path, editor).await?;
    // The editor may have replaced the file during save. Read the current path.
    let mut draft = fs::read_to_string(&path)
        .map_err(|error| ExternalEditorError::Io(format!("Could not read the draft: {error}")))?;
    if !original_draft.ends_with('\n')
        && let Some(stripped) = draft
            .strip_suffix("\r\n")
            .or_else(|| draft.strip_suffix('\n'))
    {
        draft.truncate(stripped.len());
    }
    Ok(draft)
}

pub async fn run_yazi_chooser(
    root: &Path,
    start_path: &Path,
) -> Result<FileChooserResult, FileChooserError> {
    let bin = env::var_os("HERDR_BOT_YAZI_BIN")
        .filter(|bin| !bin.is_empty())
        .unwrap_or_else(|| "yazi".into());
    run_chooser(root, start_path, &bin).await
}

async fn run_chooser(
    root: &Path,
    start_path: &Path,
    bin: &OsStr,
) -> Result<FileChooserResult, FileChooserError> {
    let root =
        std::path::absolute(root).map_err(|error| FileChooserError::Io(error.to_string()))?;
    let temp = PrivateTempDir::create("herdr-yazi").map_err(|error| {
        FileChooserError::Io(format!(
            "Could not create file picker output directory: {error}"
        ))
    })?;
    let chooser_path = temp.0.join("chooser");
    let cwd_path = temp.0.join("cwd");
    let mut child = tokio::process::Command::new(bin)
        .arg(start_path)
        .arg("--chooser-file")
        .arg(&chooser_path)
        .arg("--cwd-file")
        .arg(&cwd_path)
        .current_dir(&root)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| {
            let bin = bin.to_string_lossy().into_owned();
            if error.kind() == io::ErrorKind::NotFound {
                FileChooserError::NotInstalled { bin }
            } else {
                FileChooserError::SpawnFailed {
                    bin,
                    reason: error.to_string(),
                }
            }
        })?;
    let status = child.wait().await.map_err(|error| {
        FileChooserError::Io(format!("Could not wait for file picker: {error}"))
    })?;
    if !status.success() {
        #[cfg(unix)]
        let signal = std::os::unix::process::ExitStatusExt::signal(&status);
        #[cfg(not(unix))]
        let signal = None;
        return Err(FileChooserError::NonZeroExit {
            bin: bin.to_string_lossy().into_owned(),
            code: status.code(),
            signal,
        });
    }

    let chooser = read_chooser_output(&chooser_path)?;
    let selected = chooser
        .split(|&ch| ch == b'\n')
        .map(|line| line.strip_suffix(b"\r").unwrap_or(line))
        .filter(|line| !line.is_empty())
        .map(path_from_bytes)
        .collect::<Result<Vec<_>, _>>()?;
    let cwd = read_chooser_output(&cwd_path)?;
    let cwd = cwd.strip_suffix(b"\n").unwrap_or(&cwd);
    let cwd = cwd.strip_suffix(b"\r").unwrap_or(cwd);
    let last_cwd = if cwd.is_empty() {
        None
    } else {
        let cwd = root.join(path_from_bytes(cwd)?);
        cwd.is_dir().then_some(cwd)
    };
    Ok(FileChooserResult { selected, last_cwd })
}

fn read_chooser_output(path: &Path) -> Result<Vec<u8>, FileChooserError> {
    match fs::read(path) {
        Ok(bytes) => Ok(bytes),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(FileChooserError::Io(format!(
            "Could not read file picker output: {error}"
        ))),
    }
}

fn path_from_bytes(bytes: &[u8]) -> Result<PathBuf, FileChooserError> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        Ok(PathBuf::from(OsStr::from_bytes(bytes)))
    }
    #[cfg(not(unix))]
    {
        std::str::from_utf8(bytes)
            .map(PathBuf::from)
            .map_err(|error| FileChooserError::Io(format!("Invalid file picker path: {error}")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir() -> PrivateTempDir {
        PrivateTempDir::create("herdr-tui-test").unwrap()
    }

    fn paths(index: &FileIndex, query: &str, limit: usize) -> Vec<String> {
        index
            .matches(query, limit)
            .into_iter()
            .map(|entry| entry.path.clone())
            .collect()
    }

    fn test_index(entries: &[&str]) -> FileIndex {
        FileIndex {
            entries: entries
                .iter()
                .map(|&path| FileEntry {
                    path: path.to_owned(),
                    is_dir: path.ends_with('/'),
                })
                .collect(),
            truncated: false,
        }
    }

    #[test]
    fn ranks_exact_prefix_segment_substring_and_subsequence_matches() {
        let index = test_index(&[
            "s_r_c",
            "xsrc",
            "pkg/src/",
            "src/z",
            "src/b",
            "src",
            "src/a",
            "src.rs",
            "src/a/deep",
            "unused",
        ]);
        assert_eq!(
            paths(&index, "SRC", 20),
            [
                "src",
                "src.rs",
                "src/a",
                "src/b",
                "src/z",
                "src/a/deep",
                "pkg/src/",
                "xsrc",
                "s_r_c",
            ]
        );
        assert_eq!(paths(&index, "src", 2), ["src", "src.rs"]);
        assert!(index.matches("src", 0).is_empty());
        assert!(index.matches("c_r", 12).is_empty());
    }

    #[test]
    fn scopes_directory_matches_and_hides_unrequested_dot_segments() {
        let index = test_index(&[
            "docs/子 目录/",
            "docs/子 目录/a/",
            "docs/子 目录/a/deep.md",
            "docs/子 目录/任 务说明.md",
            "docs/子 目录/.local",
            "docs/子 目录/.private/hidden.md",
            "docs/子 目录相似/other.md",
            ".config/",
            ".config/readme.md",
            "docs/readme.md",
        ]);
        assert_eq!(
            paths(&index, "docs/子 目录/", 20),
            [
                "docs/子 目录/a/",
                "docs/子 目录/任 务说明.md",
                "docs/子 目录/a/deep.md",
            ]
        );
        assert_eq!(
            paths(&index, "docs/子 目录/任说", 12),
            ["docs/子 目录/任 务说明.md"]
        );
        assert_eq!(
            paths(&index, "docs/子 目录/.lo", 12),
            ["docs/子 目录/.local"]
        );
        assert_eq!(paths(&index, "readme", 12), ["docs/readme.md"]);
        assert_eq!(paths(&index, ".config/", 12), [".config/readme.md"]);
        assert_eq!(
            paths(&index, "./docs/子 目录/a/", 12),
            ["docs/子 目录/a/deep.md"]
        );
        assert!(index.matches("missing/", 12).is_empty());
    }

    fn git(root: &Path, args: &[&str]) {
        let output = git_command(root).args(args).output().unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn indexes_git_paths_and_unignored_empty_directories_with_nested_gitignore() {
        let temp = test_dir();
        let root = &temp.0;
        git(root, &["init", "-q"]);
        for dir in [
            "top-empty",
            "only-empty/child",
            "ignored-empty",
            "src/empty",
            "src/ignored-local",
            "src/target",
        ] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        fs::write(root.join(".gitignore"), "ignored-empty/\n").unwrap();
        fs::write(
            root.join("src/.gitignore"),
            "ignored-local/\n*.tmp\n!kept.tmp\n",
        )
        .unwrap();
        for file in [
            "src/tracked.rs",
            "src/新 文件.md",
            "src/excluded.tmp",
            "src/kept.tmp",
            "src/ignored-local/code.rs",
            "src/target/tracked.rs",
        ] {
            fs::write(root.join(file), "").unwrap();
        }
        git(
            root,
            &["add", "-f", "src/tracked.rs", "src/target/tracked.rs"],
        );

        let index = scan_workspace(root).unwrap();
        assert!(!index.truncated);
        for path in [
            "top-empty/",
            "only-empty/child/",
            "src/empty/",
            "src/tracked.rs",
            "src/新 文件.md",
            "src/kept.tmp",
        ] {
            assert!(
                index.entries.iter().any(|entry| entry.path == path),
                "missing {path}: {index:?}"
            );
        }
        for part in [
            ".git",
            "ignored-empty",
            "ignored-local",
            "excluded.tmp",
            "target",
        ] {
            assert!(
                !index
                    .entries
                    .iter()
                    .any(|entry| entry.path.split('/').any(|component| component == part))
            );
        }
        let subdir = scan_workspace(&root.join("src")).unwrap();
        assert_eq!(paths(&subdir, "tracked", 12), ["tracked.rs"]);
        assert_eq!(paths(&subdir, "empty/", 12), Vec::<String>::new());
        assert!(
            subdir
                .entries
                .iter()
                .any(|entry| entry.path == "empty/" && entry.is_dir)
        );
    }

    #[test]
    fn falls_back_to_the_filesystem_and_skips_generated_paths() {
        let temp = test_dir();
        let root = &temp.0;
        fs::write(root.join(".git"), "gitdir: missing\n").unwrap();
        fs::write(root.join(".DS_Store"), "").unwrap();
        for name in [
            "node_modules",
            "target",
            "dist",
            ".next",
            ".turbo",
            ".venv",
            "__pycache__",
        ] {
            let generated = root.join("src").join(name);
            fs::create_dir_all(&generated).unwrap();
            fs::write(generated.join("ignored"), "").unwrap();
        }
        fs::write(root.join("src/main.rs"), "").unwrap();
        fs::write(root.join("bad\tpath"), "").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root, root.join("src/link")).unwrap();

        let index = scan_workspace(root).unwrap();
        let expected = if cfg!(unix) {
            vec!["src/", "src/link/", "src/main.rs"]
        } else {
            vec!["src/", "src/main.rs"]
        };
        assert_eq!(
            index
                .entries
                .iter()
                .map(|entry| entry.path.as_str())
                .collect::<Vec<_>>(),
            expected
        );
        assert!(!index.truncated);
        assert_eq!(
            scan_workspace(&root.join("missing")).unwrap_err().kind(),
            io::ErrorKind::NotFound
        );
    }

    #[test]
    fn reports_depth_and_entry_limits_for_both_scan_modes() {
        let temp = test_dir();
        let root = &temp.0;
        let deepest = (0..MAX_DEPTH).fold(root.clone(), |path, _| path.join("level"));
        fs::create_dir_all(&deepest).unwrap();
        fs::write(deepest.join("too-deep"), "").unwrap();
        let fallback = scan_workspace(root).unwrap();
        assert_eq!(fallback.len(), MAX_DEPTH);
        assert!(fallback.truncated);

        git(root, &["init", "-q"]);
        let git_depth = scan_workspace(root).unwrap();
        assert_eq!(git_depth, fallback);

        let many = test_dir();
        for number in 0..MAX_ENTRIES {
            fs::write(many.0.join(format!("entry-{number:04}")), "").unwrap();
        }
        let at_limit = scan_workspace(&many.0).unwrap();
        assert_eq!(at_limit.len(), MAX_ENTRIES);
        assert!(!at_limit.truncated);
        fs::write(many.0.join("overflow"), "").unwrap();
        for init_git in [false, true] {
            if init_git {
                git(&many.0, &["init", "-q"]);
            }
            let bounded = scan_workspace(&many.0).unwrap();
            assert_eq!(bounded.len(), MAX_ENTRIES);
            assert!(bounded.truncated);
        }
    }

    #[test]
    fn escapes_both_spaces_and_backslashes_and_preserves_other_characters() {
        let original = r"docs/子 目录/a\ name.txt\";
        let escaped = r"docs/子\ 目录/a\\\ name.txt\\";
        assert_eq!(escape_file_ref_path(original), escaped);
        assert_eq!(unescape_file_ref_path(escaped), original);
        assert_eq!(unescape_file_ref_path(r"docs/\q"), r"docs/\q");
        assert_eq!(unescape_file_ref_path("\\"), "\\");
    }

    #[test]
    fn formats_relative_absolute_and_directory_paths_and_counts_skips() {
        let temp = test_dir();
        let root = temp.0.join("workspace");
        let folder = root.join("子 目录");
        fs::create_dir_all(&folder).unwrap();
        let inside = folder.join("doc.md");
        let outside = temp.0.join("external.md");
        fs::write(&inside, "").unwrap();
        fs::write(&outside, "").unwrap();
        let mut selected = vec![
            inside,
            folder,
            root.clone(),
            PathBuf::from("relative.txt"),
            outside.clone(),
            root.join("bad\npath"),
            root.join("bad\u{1b}path"),
        ];
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            selected.push(root.join(OsStr::from_bytes(b"bad-\xff")));
        }
        let (formatted, skipped) = format_selected_paths(&root, &selected);
        assert_eq!(
            formatted,
            [
                "子 目录/doc.md",
                "子 目录/",
                "./",
                "relative.txt",
                &outside
                    .to_str()
                    .unwrap()
                    .replace(std::path::MAIN_SEPARATOR, "/")
            ]
        );
        assert_eq!(skipped, if cfg!(unix) { 3 } else { 2 });
    }

    #[cfg(unix)]
    #[test]
    fn recognizes_canonical_workspace_aliases_without_losing_lexical_paths() {
        let temp = test_dir();
        let real = temp.0.join("real");
        let alias = temp.0.join("alias");
        fs::create_dir(&real).unwrap();
        fs::write(real.join("doc.md"), "").unwrap();
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        assert_eq!(
            format_selected_paths(&alias, &[real.join("doc.md"), alias.join("missing.md")]),
            (vec!["doc.md".into(), "missing.md".into()], 0)
        );
        assert_eq!(
            format_selected_paths(&real, &[alias.join("doc.md")]),
            (vec!["doc.md".into()], 0)
        );
    }

    #[test]
    fn resolves_requested_paths_and_falls_back_from_stale_browse_history() {
        let temp = test_dir();
        let root = &temp.0;
        let directory = root.join("my dir");
        let file = directory.join("file.md");
        let stale = root.join("removed");
        fs::create_dir(&directory).unwrap();
        fs::write(&file, "").unwrap();

        assert_eq!(resolve_start_dir(root, None, None).unwrap(), *root);
        assert_eq!(
            resolve_start_dir(root, Some(&directory), None).unwrap(),
            directory
        );
        assert_eq!(resolve_start_dir(root, Some(&stale), None).unwrap(), *root);
        assert_eq!(resolve_start_dir(root, Some(&file), None).unwrap(), *root);
        assert_eq!(
            resolve_start_dir(root, Some(&stale), Some("my dir")).unwrap(),
            directory
        );
        assert_eq!(
            resolve_start_dir(root, Some(&directory), Some(file.to_str().unwrap())).unwrap(),
            file
        );
        let invalid = resolve_start_dir(root, Some(&directory), Some("removed")).unwrap_err();
        assert!(
            matches!(&invalid, FileChooserError::InvalidStartPath { path, .. } if *path == stale)
        );
        assert!(invalid.user_message().contains("removed"));
    }

    #[test]
    fn expands_bare_home_and_home_relative_paths_for_picker_and_editor() {
        let temp = test_dir();
        let root = &temp.0;
        let home_var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let Some(home) = env::var_os(home_var).filter(|home| !home.is_empty()) else {
            let picker_error = resolve_start_dir(root, None, Some("~")).unwrap_err();
            let editor_error = resolve_edit_target(root, "~/draft.md").unwrap_err();
            assert!(
                picker_error
                    .user_message()
                    .contains("home directory is unavailable")
            );
            assert!(
                editor_error
                    .user_message()
                    .contains("home directory is unavailable")
            );
            return;
        };
        let home = std::path::absolute(home).unwrap();
        let filename = format!("herdr-edit-test-{}.md", Uuid::new_v4());
        let raw = format!("~/{filename}");
        assert_eq!(expand_workspace_path(root, "~").unwrap(), home);
        assert_eq!(expand_workspace_path(root, "~/").unwrap(), home);
        assert_eq!(
            expand_workspace_path(root, &raw).unwrap(),
            home.join(&filename)
        );
        if home.is_dir() {
            assert_eq!(resolve_start_dir(root, None, Some("~")).unwrap(), home);
            let error = resolve_edit_target(root, "~").unwrap_err();
            assert!(
                matches!(&error, ExternalEditorError::InvalidTarget { path, .. } if *path == home)
            );
            assert!(error.user_message().contains("/files"));
            assert_eq!(
                resolve_edit_target(root, &raw).unwrap(),
                home.join(filename)
            );
        }
    }

    #[test]
    fn resolves_existing_and_new_edit_targets_and_rejects_invalid_parents() {
        let temp = test_dir();
        let root = &temp.0;
        let directory = root.join("子 目录");
        fs::create_dir(&directory).unwrap();
        let file = directory.join("a name.md");
        fs::write(&file, "already here").unwrap();
        assert_eq!(
            resolve_edit_target(root, "子 目录/a name.md").unwrap(),
            file
        );
        assert_eq!(
            resolve_edit_target(root, file.to_str().unwrap()).unwrap(),
            file
        );
        assert_eq!(
            resolve_edit_target(root, r"@file:子\ 目录/a\ name.md").unwrap(),
            file
        );
        assert_eq!(
            resolve_edit_target(root, r"@file:子\ 目录/new\ name.md").unwrap(),
            directory.join("new name.md")
        );
        assert_eq!(
            resolve_edit_target(root, "-option.md").unwrap(),
            root.join("-option.md")
        );
        let error = resolve_edit_target(root, "子 目录/").unwrap_err();
        assert!(matches!(error, ExternalEditorError::InvalidTarget { .. }));
        assert!(error.user_message().contains("/files"));
        for raw in ["missing/new.md", "子 目录/a name.md/child", "", "@file:"] {
            assert!(
                matches!(
                    resolve_edit_target(root, raw),
                    Err(ExternalEditorError::InvalidTarget { .. })
                ),
                "{raw:?}"
            );
        }
    }

    #[test]
    fn tokenizes_editor_program_and_arguments_without_shell_expansion() {
        for (command, words) in [
            (" vim -u NONE\t", vec!["vim", "-u", "NONE"]),
            (
                r#""/tools/my editor" --flag 'a b' "c\"d" a\ b"#,
                vec!["/tools/my editor", "--flag", "a b", "c\"d", "a b"],
            ),
            (
                r#"vi '' "" pre"mid dle"post 'a\b' "a\b" a\\b"#,
                vec!["vi", "", "", "premid dlepost", r"a\b", r"a\b", r"a\b"],
            ),
            (
                r#"vi "$HOME" '*.md' '$(printf x)' ;"#,
                vec!["vi", "$HOME", "*.md", "$(printf x)", ";"],
            ),
        ] {
            assert_eq!(split_editor_command(command).unwrap(), words);
        }
        assert_eq!(split_editor_command("vi 'unclosed"), Err("unclosed quote"));
        assert_eq!(split_editor_command("vi \"unclosed"), Err("unclosed quote"));
        assert_eq!(
            split_editor_command("vi trailing\\"),
            Err("trailing backslash")
        );
    }

    #[test]
    fn selects_the_first_nonblank_editor_env_and_reports_invalid_configuration() {
        let resolve = |values: [&str; 3]| {
            resolve_editor_command(|key| {
                EDITOR_ENV_VARS
                    .iter()
                    .zip(values)
                    .find_map(|(&var, value)| (var == key).then(|| OsString::from(value)))
            })
        };
        for (values, source, program, args) in [
            (
                ["vim -u NONE", "micro", "vi"],
                "HERDR_BOT_EDITOR",
                "vim",
                vec!["-u", "NONE"],
            ),
            ([" \t", "micro", "vi"], "VISUAL", "micro", vec![]),
            (["", " \t", "vi"], "EDITOR", "vi", vec![]),
        ] {
            let editor = resolve(values).unwrap();
            assert_eq!(editor.source, source);
            assert_eq!(editor.program, OsStr::new(program));
            assert_eq!(editor.args, args);
        }
        for raw in ["'unclosed", r#""" -u NONE"#] {
            let error = resolve(["", raw, "vi"]).unwrap_err();
            assert!(
                matches!(&error, ExternalEditorError::InvalidCommand { source, .. } if source == "VISUAL")
            );
            assert!(error.user_message().contains("VISUAL"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn probes_path_by_editor_priority_and_skips_directories_and_nonexecutables() {
        use std::os::unix::fs::PermissionsExt;

        let temp = test_dir();
        let first = temp.0.join("first path");
        let second = temp.0.join("second path");
        fs::create_dir_all(first.join("hx")).unwrap();
        fs::create_dir(&second).unwrap();
        fs::write(first.join("nvim"), "").unwrap();
        fs::set_permissions(first.join("nvim"), fs::Permissions::from_mode(0o600)).unwrap();
        let path = env::join_paths([&first, &second]).unwrap();
        let resolve = || resolve_editor_command(|key| (key == "PATH").then(|| path.clone()));
        let error = resolve().unwrap_err();
        assert!(matches!(&error, ExternalEditorError::NotFound { source, .. } if source == "PATH"));
        assert!(error.user_message().contains("HERDR_BOT_EDITOR"));
        assert!(error.user_message().contains("brew install micro"));

        for directory in [&first, &second] {
            shell_program(directory, "micro", ":");
        }
        assert_eq!(
            resolve().unwrap().program,
            first.join("micro").into_os_string()
        );
        let nvim = shell_program(&second, "nvim", ":");
        assert_eq!(resolve().unwrap().program, nvim.into_os_string());
        let hx = shell_program(&second, "hx", ":");
        assert_eq!(resolve().unwrap().program, hx.into_os_string());
    }

    #[cfg(unix)]
    fn fake_yazi(root: &Path, body: &str) -> PathBuf {
        shell_program(root, "fake yazi", body)
    }

    #[cfg(unix)]
    fn shell_program(root: &Path, name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let bin = root.join(name);
        fs::write(&bin, format!("#!/bin/sh\nset -eu\n{body}\n")).unwrap();
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o700)).unwrap();
        bin
    }

    #[cfg(unix)]
    fn last_output_path(root: &Path) -> PathBuf {
        PathBuf::from(fs::read_to_string(root.join("output-path")).unwrap())
    }

    #[cfg(unix)]
    fn fake_editor(root: &Path, body: &str) -> EditorCommand {
        let prelude = r#"
[ "$#" -eq 3 ] && [ "$1" = --flag ] && [ "$2" = 'two words' ] || exit 99
target=$3
"#;
        shell_program(root, "fake editor", &format!("{prelude}\n{body}"));
        resolve_editor_command(|key| {
            (key == "HERDR_BOT_EDITOR")
                .then(|| OsString::from(r#""./fake editor" --flag "two words""#))
        })
        .unwrap()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn external_file_editor_runs_with_workspace_cwd_args_and_reports_spawn_errors() {
        let temp = test_dir();
        let root = &temp.0;
        let target = resolve_edit_target(root, "-new file.md").unwrap();
        let mut editor = fake_editor(
            root,
            r#"
case "$target" in /*) ;; *) exit 98 ;; esac
cat initial > "$target"
"#,
        );
        fs::write(root.join("initial"), "workspace content").unwrap();
        run_editor(root, &target, &editor).await.unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "workspace content");

        editor.program = root.join("missing editor").into_os_string();
        let error = run_editor(root, &target, &editor).await.unwrap_err();
        assert!(
            matches!(&error, ExternalEditorError::NotFound { source, .. } if source == "HERDR_BOT_EDITOR")
        );
        assert!(error.user_message().contains("HERDR_BOT_EDITOR"));
        editor.program = root.join("initial").into_os_string();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(root.join("initial"), fs::Permissions::from_mode(0o600)).unwrap();
        assert!(matches!(
            run_editor(root, &target, &editor).await,
            Err(ExternalEditorError::SpawnFailed { .. })
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn draft_editor_reads_atomic_replacements_and_removes_at_most_one_final_newline() {
        let temp = test_dir();
        let root = &temp.0;
        let editor = fake_editor(
            root,
            r#"
[ "$(basename "$target")" = draft.md ]
cmp -s initial "$target"
printf '%s' "$target" > output-path
cat saved > "$target.new"
mv "$target.new" "$target"
"#,
        );
        for (original, saved, expected) in [
            ("原  稿 \n末行\t", "草稿\n两行  \n", "草稿\n两行  "),
            ("", "new\r\nlines  \r\n\r\n", "new\r\nlines  \r\n"),
            ("old\n", "saved\r\n\n", "saved\r\n\n"),
            ("erase me", "", ""),
            ("keep exactly  ", "keep exactly  ", "keep exactly  "),
        ] {
            fs::write(root.join("initial"), original).unwrap();
            fs::write(root.join("saved"), saved).unwrap();
            assert_eq!(
                run_draft_editor_with(root, original, &editor)
                    .await
                    .unwrap(),
                expected
            );
            assert!(!last_output_path(root).parent().unwrap().exists());
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn draft_editor_reports_nonzero_signal_and_read_failures_and_cleans_up() {
        let temp = test_dir();
        let root = &temp.0;
        let editor_error = |code, signal| ExternalEditorError::NonZeroExit {
            program: "./fake editor".to_owned(),
            code,
            signal,
        };
        for (action, expected) in [
            ("exit 7", Some(editor_error(Some(7), None))),
            (
                "kill -TERM $$",
                Some(editor_error(None, Some(libc::SIGTERM))),
            ),
            (r#"rm "$target""#, None),
            (r#"printf '\377' > "$target""#, None),
        ] {
            let editor = fake_editor(
                root,
                &format!(
                    r#"
printf '%s' "$target" > output-path
printf '%s' 'discarded edit' > "$target"
{action}
"#
                ),
            );
            let error = run_draft_editor_with(root, "original", &editor)
                .await
                .unwrap_err();
            if let Some(expected) = expected {
                assert_eq!(error, expected);
            } else {
                assert!(matches!(error, ExternalEditorError::Io(_)));
                assert!(error.user_message().contains("Could not read the draft"));
            }
            assert!(!last_output_path(root).parent().unwrap().exists());
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn draft_editor_creates_private_files_and_cleans_up_on_cancellation() {
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let temp = test_dir();
        let root = &temp.0;
        let editor = fake_editor(
            root,
            r#"
printf '%s' "$target" > output-path.tmp
mv output-path.tmp output-path
exec sleep 30
"#,
        );
        let mut draft = Box::pin(run_draft_editor_with(root, "private draft", &editor));
        tokio::select! {
            result = &mut draft => panic!("editor exited before cancellation: {result:?}"),
            ready = tokio::time::timeout(Duration::from_secs(5), async {
                while !root.join("output-path").is_file() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }) => ready.expect("editor did not record its draft path"),
        }
        let path = last_output_path(root);
        let directory = path.parent().unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "private draft");
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(directory).unwrap().permissions().mode() & 0o777,
            0o700
        );
        drop(draft);
        assert!(!directory.exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn chooser_reads_spaces_and_crlf_and_cleans_output_after_success() {
        let temp = test_dir();
        let root = &temp.0;
        let folder = root.join("docs/my dir");
        fs::create_dir_all(&folder).unwrap();
        let bin = fake_yazi(
            root,
            r#"
[ "$#" -eq 5 ] && [ "$2" = --chooser-file ] && [ "$4" = --cwd-file ]
[ "$1" -ef 'docs/my dir' ]
[ "$(dirname "$3")" = "$(dirname "$5")" ]
printf '%s' "$3" > output-path
printf '%s\r\n' 'docs/my dir/ leading and trailing ' 'other.md' > "$3"
printf '\377\n' >> "$3"
printf '%s\r\n' 'docs/my dir' > "$5"
"#,
        );
        let result = run_chooser(root, &folder, bin.as_os_str()).await.unwrap();
        assert_eq!(result.last_cwd, Some(folder));
        assert_eq!(result.selected.len(), 3);
        assert_eq!(
            format_selected_paths(root, &result.selected),
            (
                vec![
                    "docs/my dir/ leading and trailing ".into(),
                    "other.md".into()
                ],
                1
            )
        );
        assert!(!last_output_path(root).parent().unwrap().exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn chooser_treats_empty_output_as_cancel_and_validates_last_directory() {
        let temp = test_dir();
        let root = &temp.0;
        for (body, expected_cwd) in [
            (r#": > "$3"; printf '%s\n' . > "$5""#, Some(root.join("."))),
            (r#"printf '%s' 'not-a-directory' > "$5""#, None),
        ] {
            let bin = fake_yazi(root, body);
            let result = run_chooser(root, root, bin.as_os_str()).await.unwrap();
            assert!(result.selected.is_empty());
            assert_eq!(result.last_cwd, expected_cwd);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn chooser_cleans_output_when_its_future_is_dropped() {
        use std::time::Duration;

        let temp = test_dir();
        let root = &temp.0;
        let bin = fake_yazi(
            root,
            r#"
: > "$3"
printf '%s' "$3" > output-path.tmp
mv output-path.tmp output-path
exec sleep 30
"#,
        );
        let mut chooser = Box::pin(run_chooser(root, root, bin.as_os_str()));
        tokio::select! {
            result = &mut chooser => panic!("picker exited before cancellation: {result:?}"),
            ready = tokio::time::timeout(Duration::from_secs(5), async {
                while !root.join("output-path").is_file() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }) => ready.expect("picker did not create its output file"),
        }
        let output = last_output_path(root);
        assert!(output.is_file());
        drop(chooser);
        assert!(!output.parent().unwrap().exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn chooser_reports_spawn_exit_signal_and_read_errors_and_cleans_output() {
        let temp = test_dir();
        let root = &temp.0;
        let missing = root.join("missing yazi");
        let error = run_chooser(root, root, missing.as_os_str())
            .await
            .unwrap_err();
        assert!(matches!(error, FileChooserError::NotInstalled { .. }));
        assert!(error.user_message().contains("Install yazi"));
        assert!(error.user_message().contains("@file:"));

        let not_executable = root.join("not-executable");
        fs::write(&not_executable, "").unwrap();
        let error = run_chooser(root, root, not_executable.as_os_str())
            .await
            .unwrap_err();
        assert!(matches!(error, FileChooserError::SpawnFailed { .. }));

        let record_output = r#"printf '%s' "$3" > output-path"#;
        let bin = fake_yazi(root, &format!("{record_output}\nexit 7"));
        let error = run_chooser(root, root, bin.as_os_str()).await.unwrap_err();
        assert!(matches!(
            error,
            FileChooserError::NonZeroExit {
                code: Some(7),
                signal: None,
                ..
            }
        ));
        assert!(!last_output_path(root).parent().unwrap().exists());

        let bin = fake_yazi(root, &format!("{record_output}\nkill -TERM $$"));
        let error = run_chooser(root, root, bin.as_os_str()).await.unwrap_err();
        assert!(matches!(
            error,
            FileChooserError::NonZeroExit {
                code: None,
                signal: Some(15),
                ..
            }
        ));
        assert!(!last_output_path(root).parent().unwrap().exists());

        let bin = fake_yazi(root, &format!("{record_output}\nmkdir \"$3\""));
        let error = run_chooser(root, root, bin.as_os_str()).await.unwrap_err();
        assert!(matches!(error, FileChooserError::Io(_)));
        assert!(!last_output_path(root).parent().unwrap().exists());
    }
}
