use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

pub const MASK: &str = "[REDACTED]";

pub fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex_encode(&hasher.finalize())
}

/// Computes SHA-256 over UTF-16LE bytes, matching Node/Bun `createHash("sha256").update(s, "utf16le")`.
pub fn sha256_utf16le_hex(text: &str) -> String {
    let mut hasher = Sha256::new();
    for unit in text.encode_utf16() {
        hasher.update(unit.to_le_bytes());
    }
    hex_encode(&hasher.finalize())
}

pub fn strip_vt(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b {
            i += 1;
            if i >= bytes.len() {
                break;
            }
            match bytes[i] {
                b'[' => {
                    i += 1;
                    while i < bytes.len() && !(0x40..=0x7e).contains(&bytes[i]) {
                        i += 1;
                    }
                    if i < bytes.len() {
                        i += 1;
                    }
                }
                b']' => {
                    i += 1;
                    while i < bytes.len() {
                        if bytes[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                }
                b'P' | b'X' | b'^' | b'_' => {
                    i += 1;
                    while i < bytes.len() {
                        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                }
                _ => {
                    if let Some(ch) = input[i..].chars().next() {
                        i += ch.len_utf8();
                    } else {
                        break;
                    }
                }
            }
            continue;
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

pub fn redact_text(text: &str, secrets: &[String]) -> String {
    if text.is_empty() {
        return String::new();
    }
    let step1 = mask_private_keys(text);
    let step2 = mask_url_credentials(&step1);
    let step3 = mask_authorizations(&step2);
    let explicit = mask_assignments(&step3);

    let mut literals: Vec<&str> = secrets
        .iter()
        .map(String::as_str)
        .filter(|s| !s.is_empty())
        .collect();
    literals.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    literals.dedup();

    // Preserve URLs (credentials already masked above) while masking tokens in non-URL spans.
    let mut out = String::with_capacity(explicit.len());
    let mut pos = 0;
    while pos < explicit.len() {
        if let Some((u_start, u_end)) = find_next_url(&explicit, pos) {
            out.push_str(&mask_tokens(&explicit[pos..u_start], &literals));
            out.push_str(&explicit[u_start..u_end]);
            pos = u_end;
        } else {
            out.push_str(&mask_tokens(&explicit[pos..], &literals));
            break;
        }
    }
    out
}

pub fn redact_json(value: &Value, secrets: &[String]) -> Value {
    match value {
        Value::String(s) => Value::String(redact_text(s, secrets)),
        Value::Array(items) => Value::Array(items.iter().map(|v| redact_json(v, secrets)).collect()),
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                let clean_key = redact_text(k, secrets);
                let is_secret = is_secret_field_name(k) || k.eq_ignore_ascii_case("authorization");
                let clean_val = if is_secret && !matches!(v, Value::Null) && v.as_str() != Some("")
                {
                    Value::String(MASK.to_string())
                } else {
                    redact_json(v, secrets)
                };
                out.insert(clean_key, clean_val);
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

pub fn extract_proxy_secrets(proxy_url: &str) -> Vec<String> {
    let Some(scheme_pos) = proxy_url.find("://") else {
        return Vec::new();
    };
    let rest = &proxy_url[scheme_pos + 3..];
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let Some(at_pos) = authority.rfind('@') else {
        return Vec::new();
    };
    let userinfo = &authority[..at_pos];
    let (raw_user, raw_pass) = match userinfo.split_once(':') {
        Some((u, p)) => (u, p),
        None => (userinfo, ""),
    };
    if raw_user.is_empty() && raw_pass.is_empty() {
        return Vec::new();
    }
    let user = percent_decode(raw_user);
    let pass = percent_decode(raw_pass);
    let raw_creds = format!("{raw_user}:{raw_pass}");
    let creds = format!("{user}:{pass}");

    let candidates = [
        raw_user.to_string(),
        user,
        raw_pass.to_string(),
        pass,
        raw_creds.clone(),
        creds.clone(),
        base64_encode(raw_creds.as_bytes()),
        base64_encode(creds.as_bytes()),
    ];
    let mut out = Vec::new();
    for item in candidates {
        if !item.is_empty() && !out.contains(&item) {
            out.push(item);
        }
    }
    out
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((h << 4) | l);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((triple >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(triple & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn is_secret_field_name(raw: &str) -> bool {
    let trimmed = raw
        .trim_matches(|c| c == '"' || c == '\'')
        .trim_start_matches("--")
        .to_ascii_lowercase();
    if trimmed.is_empty() {
        return false;
    }
    let normalized = trimmed.replace('-', "_");
    let suffixes = [
        "api_key",
        "apikey",
        "aws_secret_access_key",
        "private_key",
        "privatekey",
        "access_token",
        "accesstoken",
        "refresh_token",
        "refreshtoken",
        "session_token",
        "sessiontoken",
        "auth_token",
        "authtoken",
        "bot_token",
        "bottoken",
        "token",
        "client_secret",
        "clientsecret",
        "api_secret",
        "apisecret",
        "secret",
        "password",
        "passwd",
    ];
    for suf in suffixes {
        if normalized == suf {
            return true;
        }
        if let Some(prefix) = normalized.strip_suffix(suf)
            && (prefix.ends_with('_') && prefix.len() > 1)
        {
            return true;
        }
    }
    false
}

fn is_reference_value(unquoted: &str) -> bool {
    if unquoted.is_empty() || unquoted == MASK {
        return true;
    }
    if unquoted.starts_with('$') {
        return unquoted
            .as_bytes()
            .get(1)
            .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'{');
    }
    let lower = unquoted.to_ascii_lowercase();
    for p in [
        "process.env.",
        "process.env[",
        "import.meta.env.",
        "import.meta.env[",
        "env.",
        "env[",
        "os.environ.",
        "os.environ[",
    ] {
        if lower.starts_with(p) {
            return true;
        }
    }
    if find_scheme_prefix(unquoted, 0).is_some() {
        return true;
    }
    if unquoted.starts_with('/')
        || unquoted.starts_with("./")
        || unquoted.starts_with("../")
        || unquoted.starts_with("~/")
        || unquoted.starts_with('\\')
    {
        return true;
    }
    let b = unquoted.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'/' || b[2] == b'\\')
}

fn mask_private_keys(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pos = 0;
    while let Some(rel) = text[pos..].find("-----BEGIN ") {
        let start = pos + rel;
        let after_begin = start + "-----BEGIN ".len();
        let Some(end_hdr_rel) = text[after_begin..].find("-----") else {
            break;
        };
        let label = &text[after_begin..after_begin + end_hdr_rel];
        let valid_label = (label.ends_with("PRIVATE KEY") || label.ends_with("PRIVATE KEY BLOCK"))
            && label
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b' ');
        if !valid_label {
            out.push_str(&text[pos..after_begin]);
            pos = after_begin;
            continue;
        }
        let end_marker = format!("-----END {label}-----");
        let body_start = after_begin + end_hdr_rel + 5;
        if let Some(end_rel) = text[body_start..].find(&end_marker) {
            out.push_str(&text[pos..start]);
            out.push_str(MASK);
            pos = body_start + end_rel + end_marker.len();
        } else {
            out.push_str(&text[pos..body_start]);
            pos = body_start;
        }
    }
    out.push_str(&text[pos..]);
    out
}

fn find_scheme_prefix(text: &str, from: usize) -> Option<(usize, usize)> {
    let bytes = text.as_bytes();
    let mut search = from;
    while let Some(rel) = text[search..].find("://") {
        let sep = search + rel;
        let mut s = sep;
        while s > 0 && is_scheme_char(bytes[s - 1]) {
            s -= 1;
        }
        let scheme = &bytes[s..sep];
        if !scheme.is_empty()
            && scheme.iter().any(|b| b.is_ascii_alphabetic())
            && (s == 0 || !is_scheme_char(bytes[s - 1]))
        {
            return Some((s, sep + 3));
        }
        search = sep + 3;
    }
    None
}

fn is_scheme_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'+' | b'.' | b'-')
}

fn find_next_url(text: &str, from: usize) -> Option<(usize, usize)> {
    let (start, after_scheme) = find_scheme_prefix(text, from)?;
    let bytes = text.as_bytes();
    let mut end = after_scheme;
    while end < bytes.len()
        && !bytes[end].is_ascii_whitespace()
        && !matches!(bytes[end], b'<' | b'>' | b'"' | b'\'' | b'`')
    {
        end += 1;
    }
    if end > after_scheme {
        Some((start, end))
    } else {
        find_next_url(text, after_scheme)
    }
}

fn mask_url_credentials(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pos = 0;
    while let Some((scheme_start, after_scheme)) = find_scheme_prefix(text, pos) {
        let bytes = text.as_bytes();
        let mut i = after_scheme;
        let mut colon_pos: Option<usize> = None;
        let mut at_pos: Option<usize> = None;
        while i < bytes.len() {
            let b = bytes[i];
            if b.is_ascii_whitespace() || matches!(b, b'/' | b'?' | b'#' | b'<' | b'>' | b'"' | b'\'') {
                break;
            }
            if b == b':' && colon_pos.is_none() {
                colon_pos = Some(i);
            } else if b == b'@' {
                at_pos = Some(i);
                break;
            }
            i += 1;
        }
        if let (Some(c), Some(a)) = (colon_pos, at_pos)
            && c > after_scheme
            && a > c
        {
            out.push_str(&text[pos..after_scheme]);
            out.push_str(MASK);
            out.push('@');
            pos = a + 1;
        } else {
            out.push_str(&text[pos..after_scheme.max(scheme_start + 1)]);
            pos = after_scheme.max(scheme_start + 1);
        }
    }
    out.push_str(&text[pos..]);
    out
}

fn mask_authorizations(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        let rest = &text[i..];
        let matched = match_auth_header(text, i);
        if let Some((prefix_end, is_header)) = matched {
            let mut tok_end = prefix_end;
            while tok_end < bytes.len() && is_auth_token_char(bytes[tok_end]) {
                tok_end += 1;
            }
            while tok_end < bytes.len() && bytes[tok_end] == b'=' {
                tok_end += 1;
            }
            let valid_boundary = tok_end > prefix_end
                && (tok_end == bytes.len()
                    || !matches!(
                        bytes[tok_end],
                        b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_' | b':' | b'/' | b'@' | b'-'
                    ));
            if valid_boundary {
                let candidate = &text[prefix_end..tok_end];
                let (token, punct) = if let Some(stripped) = candidate.strip_suffix('.') {
                    (stripped, ".")
                } else {
                    (candidate, "")
                };
                let is_dotted_ident = token.contains('.')
                    && !token.starts_with("eyJ")
                    && token
                        .split('.')
                        .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'));
                let skip = !is_header && (token.len() < 8 || is_reference_value(token) || is_dotted_ident);
                if !skip {
                    out.push_str(&text[i..prefix_end]);
                    out.push_str(MASK);
                    out.push_str(punct);
                    i = tok_end;
                    continue;
                }
            }
        }
        let ch = rest.chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn match_auth_header(text: &str, i: usize) -> Option<(usize, bool)> {
    let bytes = text.as_bytes();
    let prev = if i > 0 { Some(bytes[i - 1]) } else { None };
    let rest = &bytes[i..];

    // `Authorization: Bearer|Basic <spaces>`
    if prev.is_none_or(|b| !b.is_ascii_alphanumeric() && b != b'_')
        && rest.len() >= 13
        && rest[..13].eq_ignore_ascii_case(b"authorization")
    {
        let mut p = i + 13;
        while p < bytes.len() && matches!(bytes[p], b' ' | b'\t') {
            p += 1;
        }
        if bytes.get(p) == Some(&b':') {
            p += 1;
            while p < bytes.len() && matches!(bytes[p], b' ' | b'\t') {
                p += 1;
            }
            let after_colon = &bytes[p..];
            let scheme_len =
                if after_colon.len() >= 6 && after_colon[..6].eq_ignore_ascii_case(b"bearer") {
                    Some(6)
                } else if after_colon.len() >= 5 && after_colon[..5].eq_ignore_ascii_case(b"basic") {
                    Some(5)
                } else {
                    None
                };
            if let Some(sl) = scheme_len {
                let mut q = p + sl;
                let ws_start = q;
                while q < bytes.len() && matches!(bytes[q], b' ' | b'\t') {
                    q += 1;
                }
                if q > ws_start {
                    return Some((q, true));
                }
            }
        }
    }

    // Standalone `Bearer <spaces>`
    if prev.is_none_or(|b| {
        !b.is_ascii_alphanumeric() && !matches!(b, b'_' | b'.' | b'/' | b'@' | b'-')
    }) && rest.len() >= 7
        && rest[..6].eq_ignore_ascii_case(b"bearer")
    {
        let mut q = i + 6;
        let ws_start = q;
        while q < bytes.len() && matches!(bytes[q], b' ' | b'\t') {
            q += 1;
        }
        if q > ws_start {
            return Some((q, false));
        }
    }

    None
}

fn is_auth_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'~' | b'+' | b'.' | b'/' | b'-')
}

fn mask_assignments(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        let prev_ok = i == 0
            || !matches!(
                bytes[i - 1],
                b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_' | b'.' | b'$' | b'/' | b'\\' | b'-'
            );
        if prev_ok && let Some((key_str, val_start)) = parse_assignment_key(text, i)
            && is_secret_field_name(key_str)
            && let Some((val_end, quoted)) = parse_assignment_value(text, val_start)
        {
            let raw_val = &text[val_start..val_end];
            let unquoted = if quoted && raw_val.len() >= 2 {
                &raw_val[1..raw_val.len() - 1]
            } else {
                raw_val
            };
            out.push_str(&text[i..val_start]);
            if is_reference_value(unquoted) {
                out.push_str(raw_val);
            } else if quoted {
                let q = raw_val.as_bytes()[0] as char;
                out.push(q);
                out.push_str(MASK);
                out.push(q);
            } else {
                out.push_str(MASK);
            }
            i = val_end;
            continue;
        }
        let ch = text[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn parse_assignment_key(text: &str, start: usize) -> Option<(&str, usize)> {
    let bytes = text.as_bytes();
    let first = *bytes.get(start)?;
    let (key_end, key_slice) = if first == b'"' || first == b'\'' {
        let mut p = start + 1;
        while p < bytes.len() && (bytes[p].is_ascii_alphanumeric() || matches!(bytes[p], b'_' | b'-')) {
            p += 1;
        }
        if p == start + 1 || bytes.get(p) != Some(&first) {
            return None;
        }
        (p + 1, &text[start..p + 1])
    } else if first.is_ascii_alphanumeric() || matches!(first, b'_' | b'-') {
        let mut p = start;
        while p < bytes.len() && (bytes[p].is_ascii_alphanumeric() || matches!(bytes[p], b'_' | b'-')) {
            p += 1;
        }
        (p, &text[start..p])
    } else {
        return None;
    };

    let mut p = key_end;
    while p < bytes.len() && matches!(bytes[p], b' ' | b'\t') {
        p += 1;
    }
    if !matches!(bytes.get(p), Some(b'=' | b':')) {
        return None;
    }
    p += 1;
    while p < bytes.len() && matches!(bytes[p], b' ' | b'\t') {
        p += 1;
    }
    Some((key_slice, p))
}

fn parse_assignment_value(text: &str, start: usize) -> Option<(usize, bool)> {
    let bytes = text.as_bytes();
    let first = *bytes.get(start)?;
    if first == b'"' || first == b'\'' {
        let mut p = start + 1;
        while p < bytes.len() {
            if bytes[p] == b'\\' {
                p += 1;
                if p < bytes.len() {
                    p += text[p..].chars().next().map_or(1, char::len_utf8);
                }
                continue;
            }
            if bytes[p] == b'\r' || bytes[p] == b'\n' {
                return None;
            }
            if bytes[p] == first {
                return Some((p + 1, true));
            }
            p += text[p..].chars().next().map_or(1, char::len_utf8);
        }
        return None;
    }
    if text[start..].starts_with(MASK) {
        return Some((start + MASK.len(), false));
    }
    let mut p = start;
    while p < bytes.len()
        && !bytes[p].is_ascii_whitespace()
        && !matches!(
            bytes[p],
            b'"' | b'\'' | b'`' | b',' | b';' | b'&' | b'<' | b'>' | b']' | b'}' | b')'
        )
    {
        p += 1;
    }
    (p > start).then_some((p, false))
}

fn is_left_boundary(bytes: &[u8], i: usize) -> bool {
    i == 0
        || !matches!(
            bytes[i - 1],
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_' | b'.' | b'$' | b'@' | b'%' | b'/' | b'\\' | b'+' | b'-'
        )
}

fn is_right_boundary(bytes: &[u8], end: usize) -> bool {
    if end >= bytes.len() {
        return true;
    }
    let b = bytes[end];
    if matches!(
        b,
        b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_' | b'$' | b'@' | b'%' | b'/' | b'\\' | b'+' | b'-'
    ) {
        return false;
    }
    if b == b'.'
        && let Some(&next) = bytes.get(end + 1)
        && (next.is_ascii_alphanumeric() || next == b'_' || next == b'-')
    {
        return false;
    }
    true
}

fn match_known_token(bytes: &[u8], start: usize) -> Option<usize> {
    if !is_left_boundary(bytes, start) {
        return None;
    }
    let s = &bytes[start..];

    let take_tok = |offset: usize, min_len: usize, allow_dash: bool| -> Option<usize> {
        let mut p = offset;
        while p < s.len()
            && (s[p].is_ascii_alphanumeric() || s[p] == b'_' || (allow_dash && s[p] == b'-'))
        {
            p += 1;
        }
        if p - offset >= min_len && is_right_boundary(bytes, start + p) {
            Some(start + p)
        } else {
            None
        }
    };

    if s.starts_with(b"sk-ant-") {
        return take_tok(7, 20, true);
    }
    if s.starts_with(b"sk-") {
        return take_tok(3, 20, true);
    }
    if s.starts_with(b"github_pat_") {
        return take_tok(11, 30, false);
    }
    if s.len() >= 4
        && s[0] == b'g'
        && s[1] == b'h'
        && matches!(s[2], b'o' | b'p' | b'u' | b's' | b'r')
        && s[3] == b'_'
    {
        let mut p = 4;
        while p < s.len() && s[p].is_ascii_alphanumeric() {
            p += 1;
        }
        if p - 4 >= 30 && is_right_boundary(bytes, start + p) {
            return Some(start + p);
        }
    }
    if (s.starts_with(b"AKIA") || s.starts_with(b"ASIA")) && s.len() >= 20 {
        let ok = s[4..20]
            .iter()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit());
        if ok && is_right_boundary(bytes, start + 20) {
            return Some(start + 20);
        }
    }
    if (s.len() >= 5 && s[0..3] == *b"xox" && matches!(s[3], b'b' | b'p' | b'e') && s[4] == b'-')
        || s.starts_with(b"xapp-")
    {
        return take_tok(5, 12, true);
    }
    if s.starts_with(b"eyJ") {
        let mut p = 3;
        while p < s.len() && (s[p].is_ascii_alphanumeric() || matches!(s[p], b'_' | b'-')) {
            p += 1;
        }
        if p - 3 >= 5 && s.get(p) == Some(&b'.') {
            let p2_start = p + 1;
            let mut p2 = p2_start;
            while p2 < s.len() && (s[p2].is_ascii_alphanumeric() || matches!(s[p2], b'_' | b'-')) {
                p2 += 1;
            }
            if p2 > p2_start && s.get(p2) == Some(&b'.') {
                let p3_start = p2 + 1;
                let mut p3 = p3_start;
                while p3 < s.len() && (s[p3].is_ascii_alphanumeric() || matches!(s[p3], b'_' | b'-')) {
                    p3 += 1;
                }
                if p3 > p3_start && is_right_boundary(bytes, start + p3) {
                    return Some(start + p3);
                }
            }
        }
    }
    if s.starts_with(b"AIza") && s.len() >= 39 {
        let ok = s[4..39]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'));
        if ok && is_right_boundary(bytes, start + 39) {
            return Some(start + 39);
        }
    }
    if s.starts_with(b"sk_live_") || s.starts_with(b"rk_live_") {
        let mut p = 8;
        while p < s.len() && s[p].is_ascii_alphanumeric() {
            p += 1;
        }
        if p - 8 >= 16 && is_right_boundary(bytes, start + p) {
            return Some(start + p);
        }
    }
    if s.starts_with(b"npm_") {
        let mut p = 4;
        while p < s.len() && s[p].is_ascii_alphanumeric() {
            p += 1;
        }
        if p - 4 >= 20 && is_right_boundary(bytes, start + p) {
            return Some(start + p);
        }
    }
    if s.starts_with(b"glpat-") {
        return take_tok(6, 20, true);
    }
    if s.starts_with(b"hf_") {
        let mut p = 3;
        while p < s.len() && s[p].is_ascii_alphanumeric() {
            p += 1;
        }
        if p - 3 >= 24 && is_right_boundary(bytes, start + p) {
            return Some(start + p);
        }
    }
    // Telegram bot token `[0-9]{6,12}:[a-zA-Z0-9_-]{35}`
    if s.first().is_some_and(u8::is_ascii_digit) {
        let mut d = 0;
        while d < s.len() && d < 13 && s[d].is_ascii_digit() {
            d += 1;
        }
        if (6..=12).contains(&d) && s.get(d) == Some(&b':') && s.len() >= d + 1 + 35 {
            let mut p = d + 1;
            while p < s.len() && (s[p].is_ascii_alphanumeric() || matches!(s[p], b'_' | b'-')) {
                p += 1;
            }
            if p - (d + 1) == 35 && is_right_boundary(bytes, start + p) {
                return Some(start + p);
            }
        }
    }

    None
}

fn mask_tokens(part: &str, literals: &[&str]) -> String {
    let bytes = part.as_bytes();
    let mut out = String::with_capacity(part.len());
    let mut i = 0;
    while i < bytes.len() {
        if let Some(end) = match_known_token(bytes, i) {
            out.push_str(MASK);
            i = end;
            continue;
        }
        if is_left_boundary(bytes, i) {
            let mut matched_lit: Option<usize> = None;
            for &lit in literals {
                if part[i..].starts_with(lit) && is_right_boundary(bytes, i + lit.len()) {
                    matched_lit = Some(i + lit.len());
                    break;
                }
            }
            if let Some(end) = matched_lit {
                out.push_str(MASK);
                i = end;
                continue;
            }
        }
        let ch = part[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn redacts_tokens_assignments_urls_pem_and_json_fields() {
        let input = "Authorization: Bearer supersecret123456\n\
                     api_key=\"my-real-secret\" env_ref=$OPENAI_API_KEY\n\
                     https://alice:topsecret@proxy.example.com:8080/path\n\
                     token sk-ant-1234567890abcdefghij12345 and my-custom-secret!";
        let redacted = redact_text(input, &["my-custom-secret".to_string()]);
        assert!(redacted.contains("Authorization: Bearer [REDACTED]"));
        assert!(redacted.contains("api_key=\"[REDACTED]\""));
        assert!(redacted.contains("env_ref=$OPENAI_API_KEY"));
        assert!(redacted.contains("https://[REDACTED]@proxy.example.com:8080/path"));
        assert!(!redacted.contains("sk-ant-123456"));
        assert!(!redacted.contains("my-custom-secret"));

        let pem = "prefix -----BEGIN RSA PRIVATE KEY-----\nABCDEF\n-----END RSA PRIVATE KEY----- suffix";
        assert_eq!(redact_text(pem, &[]), "prefix [REDACTED] suffix");

        let obj = json!({"api_key": "raw-val", "nested": {"msg": "Bearer secretToken9999"}});
        let safe = redact_json(&obj, &[]);
        assert_eq!(safe["api_key"], "[REDACTED]");
        assert_eq!(safe["nested"]["msg"], "Bearer [REDACTED]");

        // CJK UTF-8 boundary safety check.
        assert_eq!(
            redact_text("已切换引擎为 codex · gpt-5.4 · high 始终保留 last_seq 游标", &[]),
            "已切换引擎为 codex · gpt-5.4 · high 始终保留 last_seq 游标"
        );
    }

    #[test]
    fn utf16le_fingerprint_matches_node_sha256() {
        // Verified against `node -e 'console.log(require("crypto").createHash("sha256").update("hello 你好", "utf16le").digest("hex"))'`
        let fp = sha256_utf16le_hex("hello");
        // "hello" in UTF-16LE is 68 00 65 00 6c 00 6c 00 6f 00
        let expected = sha256_hex(&[b'h', 0, b'e', 0, b'l', 0, b'l', 0, b'o', 0]);
        assert_eq!(fp, expected);
        assert_ne!(fp, sha256_hex(b"hello"));
    }
}
