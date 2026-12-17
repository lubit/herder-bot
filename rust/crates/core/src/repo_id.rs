use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};

use icu_normalizer::ComposingNormalizer;

use crate::config::{BotConfig, BotDescriptor};
use crate::redact::sha256_hex;
use crate::{CoreError, CoreResult};

pub fn nfkc_normalize(text: &str) -> String {
    ComposingNormalizer::new_nfkc().normalize(text).into_owned()
}

pub fn is_canonical_repo_id(value: &str) -> bool {
    value.len() == 16
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn scope_label(scope: Option<&str>) -> Option<&str> {
    let s = scope.map(str::trim).filter(|s| !s.is_empty())?;
    if Path::new(s).is_absolute() || is_canonical_repo_id(s) {
        None
    } else {
        Some(s)
    }
}

pub fn repository_slug(path: &Path) -> String {
    let base = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    let normalized = nfkc_normalize(base);
    let mut out = String::with_capacity(normalized.len());
    let mut prev_dash = false;
    for ch in normalized.chars() {
        if ch.is_alphanumeric() || matches!(ch, '_' | '.' | '-') {
            out.push(ch);
            prev_dash = false;
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_start_matches('.');
    trimmed.chars().take(128).collect()
}

fn clean_remote_path(value: &str) -> String {
    let trimmed = value.trim_matches('/');
    if let Some(tail_start) = trimmed.len().checked_sub(4)
        && trimmed.is_char_boundary(tail_start)
        && trimmed[tail_start..].eq_ignore_ascii_case(".git")
    {
        trimmed[..tail_start].to_string()
    } else {
        trimmed.to_string()
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn resolve_lexical(base: &Path, target: &Path) -> PathBuf {
    let combined = if target.is_absolute() {
        target.to_path_buf()
    } else {
        base.join(target)
    };
    let mut stack: Vec<std::ffi::OsString> = Vec::new();
    let mut has_root = false;
    for comp in combined.components() {
        match comp {
            Component::RootDir => {
                has_root = true;
                stack.clear();
            }
            Component::CurDir => {}
            Component::ParentDir => {
                stack.pop();
            }
            Component::Normal(part) => stack.push(part.to_os_string()),
            Component::Prefix(prefix) => stack.push(prefix.as_os_str().to_os_string()),
        }
    }
    let mut out = PathBuf::new();
    if has_root {
        out.push("/");
    }
    for part in stack {
        out.push(part);
    }
    out
}

fn has_scheme_prefix(remote: &str) -> bool {
    let Some(idx) = remote.find("://") else {
        return false;
    };
    let scheme = &remote[..idx];
    let mut chars = scheme.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphabetic()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
}

fn parse_scp_remote(remote: &str) -> Option<(&str, &str)> {
    // Matches ^(?:[^@/:]+@)?(\[[^\]]+\]|[^/:]+):(.+)$
    let after_user = if let Some((user, rest)) = remote.split_once('@') {
        if !user.is_empty() && !user.contains('/') && !user.contains(':') && !user.contains('@') {
            rest
        } else {
            remote
        }
    } else {
        remote
    };
    if let Some(rest) = after_user.strip_prefix('[') {
        let close = rest.find(']')?;
        let host = &after_user[..close + 2];
        let after_bracket = &rest[close + 1..];
        let path = after_bracket.strip_prefix(':')?;
        if path.is_empty() {
            return None;
        }
        return Some((host, path));
    }
    let (host, path) = after_user.split_once(':')?;
    if host.is_empty() || path.is_empty() || host.contains('/') {
        return None;
    }
    Some((host, path))
}

/// Normalizes a git remote URL identically to TS `normalizeRemote()` in `src/core/repo-id.ts`
/// using WHATWG `url::Url` (IDNA punycode hostnames, default/leading-zero ports, dot-segment
/// normalization, and WHATWG path percent-encoding).
pub fn normalize_remote(remote: &str, root: &Path) -> String {
    if has_scheme_prefix(remote)
        && let Ok(parsed) = url::Url::parse(remote)
    {
        if parsed.scheme() == "file" {
            let decoded = percent_decode(parsed.path());
            let resolved = resolve_lexical(Path::new("/"), Path::new(&decoded));
            return format!("local:{}", clean_remote_path(&resolved.to_string_lossy()));
        }
        let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
        let port = parsed
            .port()
            .filter(|&p| !(parsed.scheme() == "ssh" && p == 22));
        let path_clean = clean_remote_path(parsed.path());
        return match port {
            Some(p) => format!("{host}:{p}/{path_clean}"),
            None => format!("{host}/{path_clean}"),
        };
    }

    if let Some((host, path)) = parse_scp_remote(remote) {
        return format!("{}/{}", host.to_lowercase(), clean_remote_path(path));
    }

    let resolved = resolve_lexical(root, Path::new(remote));
    format!("local:{}", clean_remote_path(&resolved.to_string_lossy()))
}

fn git_query(dir: &Path, args: &[&str]) -> CoreResult<Option<String>> {
    let mut cmd = Command::new("git");
    cmd.arg("--no-optional-locks")
        .arg("-C")
        .arg(dir)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env_clear();
    for (k, v) in std::env::vars_os() {
        if let Some(ks) = k.to_str()
            && ks.starts_with("GIT_")
        {
            continue;
        }
        cmd.env(k, v);
    }

    let output = cmd
        .output()
        .map_err(|e| CoreError::Internal(format!("git invocation failed: {e}")))?;
    match output.status.code() {
        Some(0) => {
            let trimmed = String::from_utf8_lossy(&output.stdout).trim().to_string();
            Ok((!trimmed.is_empty()).then_some(trimmed))
        }
        Some(1) | Some(128) => Ok(None),
        other => Err(CoreError::Internal(format!(
            "git exited unexpectedly with status {other:?}"
        ))),
    }
}

/// Computes the 16-char canonical repository ID identically to TS `canonicalRepoId()`
/// in `src/core/repo-id.ts`.
pub fn canonical_repo_id(repo_path: &Path) -> CoreResult<String> {
    let raw = repo_path.to_string_lossy();
    if raw.trim().is_empty() || raw.contains('\0') {
        return Err(CoreError::InvalidInput(
            "Invalid repository path".to_string(),
        ));
    }
    let directory = fs::canonicalize(repo_path).map_err(|e| {
        CoreError::InvalidInput(format!(
            "Cannot canonicalize repository path {}: {e}",
            repo_path.display()
        ))
    })?;
    let meta = fs::metadata(&directory).map_err(|e| {
        CoreError::InvalidInput(format!(
            "Cannot stat repository path {}: {e}",
            directory.display()
        ))
    })?;
    if !meta.is_dir() {
        return Err(CoreError::InvalidInput(
            "Repository path must be a directory".to_string(),
        ));
    }

    let root = git_query(&directory, &["rev-parse", "--show-toplevel"])?
        .map(PathBuf::from)
        .unwrap_or_else(|| directory.clone());
    let remote_name = git_query(&root, &["remote"])?.and_then(|raw_remotes| {
        let mut names: Vec<&str> = raw_remotes
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        names.sort_unstable();
        names.first().map(|s| (*s).to_string())
    });
    let remote = match git_query(&root, &["config", "--get", "remote.origin.url"])? {
        Some(url) => Some(url),
        None => match remote_name.as_deref() {
            Some(name) => git_query(&root, &["config", "--get", &format!("remote.{name}.url")])?,
            None => None,
        },
    };
    let root_real = fs::canonicalize(&root).unwrap_or(root);
    let seed = match remote {
        Some(url) => format!("remote:{}", normalize_remote(&url, &root_real)),
        None => format!("path:{}", root_real.to_string_lossy()),
    };
    Ok(sha256_hex(seed.as_bytes())[..16].to_string())
}

pub fn try_canonical_repo_id(path: &Path) -> Option<String> {
    let raw = path.to_string_lossy();
    if raw.trim().is_empty() || raw.contains('\0') {
        return None;
    }
    match fs::canonicalize(path) {
        Ok(dir) => match fs::metadata(&dir) {
            Ok(meta) if meta.is_dir() => canonical_repo_id(&dir).ok(),
            _ => None,
        },
        Err(err)
            if matches!(
                err.kind(),
                io::ErrorKind::NotFound
                    | io::ErrorKind::PermissionDenied
                    | io::ErrorKind::NotADirectory
            ) =>
        {
            None
        }
        Err(_) => None,
    }
}

#[derive(Debug, Clone)]
pub struct RepositoryDirectory {
    pub repo_id: String,
    #[allow(dead_code)]
    pub path: PathBuf,
    pub slug: String,
}

#[derive(Debug, Clone)]
pub struct RepositoryScope {
    /// `None` means unrestricted (only valid for `main` without `allowed_repos`).
    /// `Some(vec)` restricts repository access strictly to these canonical IDs.
    pub ids: Option<Vec<String>>,
    repositories: Vec<RepositoryDirectory>,
}

impl RepositoryScope {
    pub fn new(
        allowed_paths: Option<&[PathBuf]>,
        known_paths: &[(PathBuf, Option<String>)],
    ) -> Self {
        let load = |path: &Path, slug: Option<&str>| -> Option<RepositoryDirectory> {
            let repo_id = try_canonical_repo_id(path)?;
            let resolved_slug = slug
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| repository_slug(path));
            Some(RepositoryDirectory {
                repo_id,
                path: path.to_path_buf(),
                slug: resolved_slug,
            })
        };

        let mut repositories = Vec::new();
        let ids = allowed_paths.map(|paths| {
            let mut seen = HashSet::new();
            let mut out = Vec::new();
            for p in paths {
                if let Some(entry) = load(p, None) {
                    if seen.insert(entry.repo_id.clone()) {
                        out.push(entry.repo_id.clone());
                    }
                    repositories.push(entry);
                }
            }
            out.sort();
            out
        });

        for (p, slug) in known_paths {
            if let Some(entry) = load(p, slug.as_deref()) {
                repositories.push(entry);
            }
        }

        Self { ids, repositories }
    }

    /// Mirrors TS `repositoryScopeForBot()` in `src/memory/context.ts`.
    pub fn for_bot(bot_cfg: &BotConfig, desc: &BotDescriptor, cwd: &Path) -> Self {
        let allowed_slice: Option<&[PathBuf]> = match desc.allowed_repos.as_deref() {
            Some(paths) => Some(paths),
            None if bot_cfg.bot_id == "main" => None,
            None => Some(&[]),
        };
        let mut known: Vec<(PathBuf, Option<String>)> = Vec::new();
        for (slug, space) in &bot_cfg.bot.spaces {
            if space.memory == "on"
                && let Some(ref space_cwd) = space.cwd
                && !space_cwd.trim().is_empty()
            {
                let p = PathBuf::from(space_cwd);
                known.push((p.clone(), space.repo.clone().or_else(|| Some(slug.clone()))));
                known.push((p, Some(slug.clone())));
            }
        }
        known.push((bot_cfg.home.clone(), None));
        known.push((cwd.to_path_buf(), None));
        Self::new(allowed_slice, &known)
    }

    pub fn permits(&self, repo_id: &str) -> bool {
        match &self.ids {
            None => true,
            Some(allowed) => allowed.iter().any(|id| id == repo_id),
        }
    }

    pub fn resolve(&self, hint: Option<&str>) -> Option<String> {
        let raw = hint.map(str::trim).filter(|s| !s.is_empty())?;
        let p = Path::new(raw);
        if p.is_absolute() {
            if !p.is_dir() {
                return None;
            }
            let candidate = try_canonical_repo_id(p)?;
            return self.permits(&candidate).then_some(candidate);
        }
        if is_canonical_repo_id(raw) {
            return self.permits(raw).then(|| raw.to_string());
        }
        let mut matches: Vec<&str> = Vec::new();
        for entry in &self.repositories {
            if entry.slug == raw
                && self.permits(&entry.repo_id)
                && !matches.contains(&entry.repo_id.as_str())
            {
                matches.push(&entry.repo_id);
            }
        }
        if matches.len() == 1 {
            Some(matches[0].to_string())
        } else {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn normalize_remote_matches_ts_canonical_rules() {
        let root = Path::new("/tmp/repo");
        assert_eq!(
            normalize_remote("https://GitHub.COM/Org/Repo.git/", root),
            "github.com/Org/Repo"
        );
        assert_eq!(
            normalize_remote("ssh://git@GitHub.com:22/Org/Repo.git", root),
            "github.com/Org/Repo"
        );
        assert_eq!(
            normalize_remote("git@GITHUB.COM:Org/Repo.git", root),
            "github.com/Org/Repo"
        );
        assert_eq!(
            normalize_remote("ssh://git@example.com:2222/team/app.git", root),
            "example.com:2222/team/app"
        );
        assert_eq!(
            normalize_remote("file:///Users/dev/my%20repo.git", root),
            "local:Users/dev/my repo"
        );
        assert_eq!(
            normalize_remote("../sibling/app.git", Path::new("/Users/dev/work")),
            "local:Users/dev/sibling/app"
        );
    }

    #[test]
    fn normalize_remote_unicode_matches_ts_hashes_and_never_panics() {
        let root = Path::new("/workspace");
        // Exact ground-truth vectors computed by TS `src/core/repo-id.ts` (`new URL()` + SHA-256).
        let cases = [
            (
                "https://GitHub.com/org/中文仓库.git",
                "github.com/org/%E4%B8%AD%E6%96%87%E4%BB%93%E5%BA%93",
                "178020692db9440a",
            ),
            (
                "https://GitHub.com/org/中文",
                "github.com/org/%E4%B8%AD%E6%96%87",
                "f593a93a5654e5c0",
            ),
            (
                "https://GitHub.com/org/%E4%B8%AD%E6%96%87.git",
                "github.com/org/%E4%B8%AD%E6%96%87",
                "f593a93a5654e5c0",
            ),
            (
                "https://GitHub.com/org/my repo/测试.GIT",
                "github.com/org/my%20repo/%E6%B5%8B%E8%AF%95",
                "c1842f8dc8dfa989",
            ),
            (
                "ssh://git@GitHub.com:22/org/中文.git",
                "github.com/org/%E4%B8%AD%E6%96%87",
                "f593a93a5654e5c0",
            ),
            (
                "ssh://git@GitHub.com:2222/org/中文",
                "github.com:2222/org/%E4%B8%AD%E6%96%87",
                "ceffafc59e4f0980",
            ),
            (
                "git@GitHub.com:org/中文.git",
                "github.com/org/中文",
                "d21c53e3afea0570",
            ),
            // Short non-.git UTF-8 path (6 bytes, len-4 = 2 is mid-character) must NEVER panic.
            ("git@GitHub.com:中文", "github.com/中文", "182c53cfb62e07ee"),
            (
                "file:///tmp/中文目录/中文.git",
                "local:tmp/中文目录/中文",
                "cebb8f8dc520efa1",
            ),
            (
                "file:///tmp/中文目录/中文",
                "local:tmp/中文目录/中文",
                "cebb8f8dc520efa1",
            ),
            (
                "https://example.com/a/b/../中文.git",
                "example.com/a/%E4%B8%AD%E6%96%87",
                "cab872fdae8f861c",
            ),
            (
                "https://example.com/org/%2f%e4%b8%ad.git",
                "example.com/org/%2f%e4%b8%ad",
                "ac3924d12318b04f",
            ),
            // WHATWG IDNA punycode host normalization (matches JS `new URL()`).
            (
                "https://bücher.example/team/app.git",
                "xn--bcher-kva.example/team/app",
                "d5f3eb2d3f5fc82e",
            ),
            // Leading-zero default port stripping (`:00443` -> default https port 443 stripped).
            (
                "https://host:00443/team/app.git",
                "host/team/app",
                &sha256_hex(b"remote:host/team/app")[..16],
            ),
            (
                "ssh://git@GitHub.com:00022/org/中文.git",
                "github.com/org/%E4%B8%AD%E6%96%87",
                "f593a93a5654e5c0",
            ),
        ];

        for (remote, expected_norm, expected_id) in cases {
            let norm = normalize_remote(remote, root);
            assert_eq!(norm, expected_norm, "normalized mismatch for {remote}");
            let hash = &sha256_hex(format!("remote:{norm}").as_bytes())[..16];
            assert_eq!(hash, expected_id, "canonical hash mismatch for {remote}");
        }

        // Also test clean_remote_path directly on 1..=3 char UTF-8 strings (3..9 bytes) without .git.
        assert_eq!(clean_remote_path("中"), "中");
        assert_eq!(clean_remote_path("中文"), "中文");
        assert_eq!(clean_remote_path("a中文"), "a中文");
        assert_eq!(clean_remote_path("中文.GIT"), "中文");

        // SCP Unicode hostnames use Unicode case folding (matching JS String.prototype.toLowerCase).
        let scp_upper = normalize_remote("git@BÜCHER.example:team/app.git", root);
        let scp_lower = normalize_remote("git@bücher.example:team/app.git", root);
        assert_eq!(scp_upper, "bücher.example/team/app");
        assert_eq!(scp_upper, scp_lower);
    }

    #[test]
    fn canonical_repo_id_distinguishes_same_basename_paths_and_merges_equivalent_remotes() {
        let root = std::env::temp_dir().join(format!("herdr-repoid-{}", Uuid::new_v4()));
        let dir_a = root.join("team-a/app");
        let dir_b = root.join("team-b/app");
        fs::create_dir_all(&dir_a).unwrap();
        fs::create_dir_all(&dir_b).unwrap();

        // Plain directories (no git) with identical basename "app" produce distinct canonical IDs.
        let id_a = canonical_repo_id(&dir_a).unwrap();
        let id_b = canonical_repo_id(&dir_b).unwrap();
        assert!(is_canonical_repo_id(&id_a));
        assert!(is_canonical_repo_id(&id_b));
        assert_ne!(id_a, id_b);

        // RepositoryScope with only dir_a permitted resolves "app" -> id_a and rejects dir_b.
        let scope_a = RepositoryScope::new(Some(std::slice::from_ref(&dir_a)), &[]);
        assert_eq!(scope_a.resolve(Some("app")).as_deref(), Some(id_a.as_str()));
        assert_eq!(scope_a.resolve(Some(&dir_b.to_string_lossy())), None);
        assert!(!scope_a.permits(&id_b));

        // RepositoryScope permitting BOTH dir_a and dir_b refuses ambiguous basename "app".
        let scope_both = RepositoryScope::new(Some(&[dir_a.clone(), dir_b.clone()]), &[]);
        assert_eq!(scope_both.resolve(Some("app")), None);
        assert_eq!(
            scope_both.resolve(Some(&dir_a.to_string_lossy())).as_deref(),
            Some(id_a.as_str())
        );

        // Git repos with equivalent SSH vs HTTPS origin URLs compute the exact same canonical ID.
        for (dir, url) in [
            (&dir_a, "ssh://git@GitHub.com:22/Acme/App.git"),
            (&dir_b, "https://github.com/Acme/App"),
        ] {
            let st = Command::new("git")
                .args(["init", "-q"])
                .current_dir(dir)
                .status()
                .unwrap();
            assert!(st.success());
            let st2 = Command::new("git")
                .args(["remote", "add", "origin", url])
                .current_dir(dir)
                .status()
                .unwrap();
            assert!(st2.success());
        }
        assert_eq!(
            canonical_repo_id(&dir_a).unwrap(),
            canonical_repo_id(&dir_b).unwrap()
        );

        let _ = fs::remove_dir_all(&root);
    }
}
