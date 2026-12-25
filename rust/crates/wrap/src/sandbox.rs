use std::collections::HashSet;
use std::ffi::CStr;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};

use crate::env::is_valid_path_arg;

pub fn current_uid() -> u32 {
    // SAFETY: getuid has no preconditions and always succeeds.
    unsafe { libc::getuid() }
}

pub fn passwd_homedir() -> Option<String> {
    let uid = current_uid();
    let mut pwd = std::mem::MaybeUninit::<libc::passwd>::uninit();
    let mut buf = vec![0u8; 4096];
    let mut result: *mut libc::passwd = std::ptr::null_mut();
    loop {
        // SAFETY: pwd, buf, and result are valid writable buffers; getpwuid_r writes at most buf.len() bytes.
        let rc = unsafe {
            libc::getpwuid_r(
                uid,
                pwd.as_mut_ptr(),
                buf.as_mut_ptr().cast::<libc::c_char>(),
                buf.len(),
                &mut result,
            )
        };
        if rc == libc::ERANGE && buf.len() < 1024 * 1024 {
            buf.resize(buf.len() * 2, 0);
            continue;
        }
        if rc != 0 || result.is_null() {
            return None;
        }
        // SAFETY: getpwuid_r returned 0 with non-null result pointing to pwd.
        let dir_ptr = unsafe { (*result).pw_dir };
        if dir_ptr.is_null() {
            return None;
        }
        // SAFETY: pw_dir is a NUL-terminated string owned by buf.
        let home = unsafe { CStr::from_ptr(dir_ptr) }.to_str().ok()?.to_string();
        return is_valid_path_arg(&home).then_some(home);
    }
}

pub fn owned_directory(path: &str, private_mode: bool) -> Result<PathBuf, String> {
    if !is_valid_path_arg(path) {
        return Err("Expected an absolute path".to_string());
    }
    let meta = fs::symlink_metadata(path)
        .map_err(|_| "Expected an owned private attempt directory or a real worktree directory".to_string())?;
    let uid = current_uid();
    if !meta.file_type().is_dir()
        || meta.file_type().is_symlink()
        || (private_mode && ((meta.mode() & 0o777) != 0o700 || meta.uid() != uid))
    {
        return Err("Expected an owned private attempt directory or a real worktree directory".to_string());
    }
    let canonical = fs::canonicalize(path)
        .map_err(|_| "Expected an owned private attempt directory or a real worktree directory".to_string())?;
    let canonical_str = canonical
        .to_str()
        .ok_or_else(|| "Expected a valid UTF-8 absolute path".to_string())?;
    if !is_valid_path_arg(canonical_str) {
        return Err("Expected an absolute path".to_string());
    }
    if private_mode {
        let canonical_meta = fs::symlink_metadata(&canonical)
            .map_err(|_| "Expected an owned private attempt directory or a real worktree directory".to_string())?;
        if !canonical_meta.file_type().is_dir()
            || canonical_meta.file_type().is_symlink()
            || (canonical_meta.mode() & 0o777) != 0o700
            || canonical_meta.uid() != uid
        {
            return Err("Expected an owned private attempt directory or a real worktree directory".to_string());
        }
    }
    Ok(canonical)
}

pub fn contains(parent: &Path, child: &Path) -> bool {
    child.starts_with(parent)
}

fn normalize_absolute(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            Component::RootDir => out.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(part) => out.push(part),
        }
    }
    if out.as_os_str().is_empty() {
        PathBuf::from("/")
    } else {
        out
    }
}

fn push_unique_aliases(target: &mut Vec<PathBuf>, seen: &mut HashSet<PathBuf>, path: &Path) {
    let normalized = normalize_absolute(path);
    if seen.insert(normalized.clone()) {
        target.push(normalized.clone());
    }
    if let Ok(real) = fs::canonicalize(&normalized)
        && seen.insert(real.clone())
    {
        target.push(real);
    }
}

fn expand_aliases<'a>(paths: impl IntoIterator<Item = &'a Path>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for path in paths {
        push_unique_aliases(&mut out, &mut seen, path);
    }
    out
}

fn quote_path(path: &Path) -> Result<String, String> {
    let text = path
        .to_str()
        .ok_or_else(|| "Expected a valid UTF-8 absolute path".to_string())?;
    if !is_valid_path_arg(text) {
        return Err("Expected an absolute path".to_string());
    }
    serde_json::to_string(text).map_err(|_| "Failed to encode Seatbelt path".to_string())
}

fn subpath_expr(path: &Path) -> Result<String, String> {
    Ok(format!("(subpath {})", quote_path(path)?))
}

fn literal_expr(path: &Path) -> Result<String, String> {
    Ok(format!("(literal {})", quote_path(path)?))
}

fn join_exprs(
    paths: &[PathBuf],
    fmt: fn(&Path) -> Result<String, String>,
) -> Result<String, String> {
    let mut exprs = Vec::with_capacity(paths.len());
    for path in paths {
        exprs.push(fmt(path)?);
    }
    Ok(exprs.join(" "))
}

pub fn discover_binary_literals(current_exe: &Path, argv0: Option<&str>) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    let mut seen = HashSet::new();

    push_unique_aliases(&mut candidates, &mut seen, current_exe);
    if let Some(dir) = current_exe.parent() {
        let sibling = dir.join("hc-bot");
        if fs::symlink_metadata(&sibling).is_ok() {
            push_unique_aliases(&mut candidates, &mut seen, &sibling);
        }
    }
    if let Some(invoked) = argv0
        && is_valid_path_arg(invoked)
    {
        let invoked_path = Path::new(invoked);
        push_unique_aliases(&mut candidates, &mut seen, invoked_path);
        if let Some(dir) = invoked_path.parent() {
            let sibling = dir.join("hc-bot");
            if fs::symlink_metadata(&sibling).is_ok() {
                push_unique_aliases(&mut candidates, &mut seen, &sibling);
            }
        }
    }

    candidates
}

pub fn seatbelt_profile(
    worktree: &Path,
    attempt_dir: &Path,
    git_dir: Option<&Path>,
    env: &[(String, String)],
    binary_literals: &[PathBuf],
) -> Result<String, String> {
    let mut home_sources = Vec::new();
    if let Some(pw_home) = passwd_homedir() {
        home_sources.push(PathBuf::from(pw_home));
    }
    if let Some((_, env_home)) = env.iter().find(|(k, _)| k == "HOME")
        && is_valid_path_arg(env_home)
    {
        home_sources.push(PathBuf::from(env_home));
    }
    let homes = expand_aliases(home_sources.iter().map(PathBuf::as_path));

    let mut read_root_sources = vec![
        PathBuf::from("/Users"),
        PathBuf::from("/Volumes"),
        PathBuf::from("/private/tmp"),
        PathBuf::from("/private/var/folders"),
    ];
    for home in &homes {
        if home != Path::new("/") {
            let root = home
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(home);
            read_root_sources.push(root.to_path_buf());
        }
    }
    let read_roots = expand_aliases(read_root_sources.iter().map(PathBuf::as_path));

    let mut private_sources = Vec::new();
    for home in &homes {
        for rel in [
            ".ssh",
            ".aws",
            ".gnupg",
            "Library/Keychains",
            ".local/state/herdr-core",
        ] {
            private_sources.push(home.join(rel));
        }
    }
    private_sources.push(PathBuf::from("/Library/Keychains"));
    let private_paths = expand_aliases(private_sources.iter().map(PathBuf::as_path));

    let mut host_socket_sources = Vec::new();
    for key in ["HC_SOCKET", "HC_TERMINAL_SOCKET"] {
        if let Some((_, value)) = env.iter().find(|(k, _)| k == key)
            && is_valid_path_arg(value)
        {
            host_socket_sources.push(PathBuf::from(value));
        }
    }
    let host_sockets = expand_aliases(host_socket_sources.iter().map(PathBuf::as_path));

    let mut readable_dir_sources = vec![worktree, attempt_dir];
    if let Some(dir) = git_dir {
        readable_dir_sources.push(dir);
    }
    let readable_dirs = expand_aliases(readable_dir_sources);

    let mut readable_items = Vec::new();
    readable_items.push(join_exprs(&readable_dirs, subpath_expr)?);
    if !binary_literals.is_empty() {
        let deduped = expand_aliases(binary_literals.iter().map(PathBuf::as_path));
        readable_items.push(join_exprs(&deduped, literal_expr)?);
    }

    let attempt_parent = attempt_dir
        .parent()
        .ok_or_else(|| "Attempt directory must have a parent directory".to_string())?;

    let mut lines = vec![
        "(version 1)".to_string(),
        "(allow default)".to_string(),
        format!("(deny file-read-data {})", join_exprs(&read_roots, subpath_expr)?),
        format!(
            "(allow file-read-metadata {})",
            join_exprs(&read_roots, subpath_expr)?
        ),
        format!(
            "(allow file-read* file-read-data {})",
            readable_items.join(" ")
        ),
        "(deny file-write*)".to_string(),
        format!(
            "(allow file-write* {} {} (literal \"/dev/null\") (literal \"/dev/tty\") (regex #\"^/dev/ttys[0-9]+$\"))",
            subpath_expr(worktree)?,
            subpath_expr(attempt_dir)?,
        ),
        format!(
            "(deny file-read* file-read-data {})",
            join_exprs(&private_paths, subpath_expr)?
        ),
        format!(
            "(deny file-read* file-read-data (require-all {} (require-not {})))",
            subpath_expr(attempt_parent)?,
            subpath_expr(attempt_dir)?,
        ),
    ];

    if !host_sockets.is_empty() {
        lines.push(format!(
            "(deny file-read* file-read-data {})",
            join_exprs(&host_sockets, literal_expr)?
        ));
    }

    lines.extend([
        "(deny network* (remote unix-socket))".to_string(),
        "(deny network* (local unix-socket))".to_string(),
        "(deny network-outbound (remote ip \"localhost:*\"))".to_string(),
        "(deny mach-lookup (global-name \"com.apple.securityd\") (global-name \"com.apple.SecurityServer\") (global-name \"com.apple.secd\"))".to_string(),
        "(deny process-info* (require-not (require-any (target self) (target children))))".to_string(),
        "(deny signal (require-not (require-any (target self) (target children))))".to_string(),
    ]);

    Ok(lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::{PermissionsExt, symlink};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    fn temp_root(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("hc-bot-wrap-test-{label}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::canonicalize(dir).unwrap()
    }

    #[test]
    fn validates_private_attempt_directory_and_rejects_symlinks_and_loose_mode() {
        let root = temp_root("dir");
        let private = root.join("att");
        fs::create_dir(&private).unwrap();
        fs::set_permissions(&private, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(owned_directory(private.to_str().unwrap(), true).unwrap(), private);

        let loose = root.join("loose");
        fs::create_dir(&loose).unwrap();
        fs::set_permissions(&loose, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(owned_directory(loose.to_str().unwrap(), true).is_err());

        let link = root.join("link");
        symlink(&private, &link).unwrap();
        assert!(owned_directory(link.to_str().unwrap(), true).is_err());
        assert!(owned_directory(link.to_str().unwrap(), false).is_err());

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn checks_overlap_with_contains() {
        assert!(contains(Path::new("/a/b"), Path::new("/a/b")));
        assert!(contains(Path::new("/a/b"), Path::new("/a/b/c")));
        assert!(!contains(Path::new("/a/b"), Path::new("/a/bc")));
    }

    #[test]
    fn seatbelt_profile_allows_binaries_without_bun_or_ts_paths() {
        let root = temp_root("sb");
        let worktree = root.join("worktree");
        let attempts = root.join("attempts");
        let attempt_dir = attempts.join("att1");
        let git_dir = root.join("repo.git");
        let bin_dir = root.join("bin");
        let wrap_bin = bin_dir.join("hc-bot-wrap");
        let cli_bin = bin_dir.join("hc-bot");

        fs::create_dir_all(&worktree).unwrap();
        fs::create_dir_all(&attempt_dir).unwrap();
        fs::set_permissions(&attempt_dir, fs::Permissions::from_mode(0o700)).unwrap();
        fs::create_dir_all(&git_dir).unwrap();
        fs::create_dir_all(&bin_dir).unwrap();
        fs::write(&wrap_bin, b"wrap").unwrap();
        fs::write(&cli_bin, b"cli").unwrap();

        let literals = discover_binary_literals(&wrap_bin, None);
        let env = vec![
            ("HOME".to_string(), "/Users/tester".to_string()),
            ("HC_SOCKET".to_string(), "/tmp/host-hc.sock".to_string()),
        ];
        let profile =
            seatbelt_profile(&worktree, &attempt_dir, Some(&git_dir), &env, &literals).unwrap();

        assert!(profile.contains(&format!("(literal {})", serde_json::to_string(wrap_bin.to_str().unwrap()).unwrap())));
        assert!(profile.contains(&format!("(literal {})", serde_json::to_string(cli_bin.to_str().unwrap()).unwrap())));
        assert!(profile.contains(&format!("(subpath {})", serde_json::to_string(worktree.to_str().unwrap()).unwrap())));
        assert!(profile.contains(&format!("(subpath {})", serde_json::to_string(attempt_dir.to_str().unwrap()).unwrap())));
        assert!(profile.contains(&format!("(subpath {})", serde_json::to_string(git_dir.to_str().unwrap()).unwrap())));
        assert!(profile.contains("(deny file-read* file-read-data (literal \"/tmp/host-hc.sock\"))"));
        assert!(profile.contains("(deny network* (remote unix-socket))"));
        assert!(profile.contains("(deny network* (local unix-socket))"));
        assert!(profile.contains("(deny network-outbound (remote ip \"localhost:*\"))"));
        assert!(profile.contains("(deny mach-lookup"));
        assert!(profile.contains("(deny process-info*"));
        assert!(profile.contains("(deny signal"));
        assert!(!profile.contains("node_modules"));
        assert!(!profile.contains("tsconfig.json"));
        assert!(!profile.contains("package.json"));
        assert!(!profile.contains("/bun"));
        assert!(!profile.contains("hc-bot-wrap.ts"));

        fs::remove_dir_all(&root).unwrap();
    }
}
