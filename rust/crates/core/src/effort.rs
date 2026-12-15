use herdr_bot_protocol::EffectiveEffort;

pub const ALL_PROVIDERS: &[&str] = &[
    "auto",
    "gateway",
    "claude",
    "claude-carbon",
    "codex",
    "agy",
    "gemini",
    "deterministic",
];

pub const ALL_EFFORT_LEVELS: &[&str] = &["low", "medium", "high", "xhigh", "max"];
const CLAUDE_EFFORT_LEVELS: &[&str] = &["low", "medium", "high", "max"];
const CODEX_EFFORT_LEVELS: &[&str] = &["low", "medium", "high", "xhigh"];
const GATEWAY_EFFORT_LEVELS: &[&str] = &["low", "medium", "high"];

pub fn is_valid_provider(provider: &str) -> bool {
    ALL_PROVIDERS.contains(&provider)
}

pub fn normalize_provider_id(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed == "antigravity" {
        "agy".to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn is_valid_effort(effort: &str) -> bool {
    effort.is_empty() || ALL_EFFORT_LEVELS.contains(&effort)
}

pub fn normalize_effort_input(raw: &str) -> Option<String> {
    let input = raw.trim().to_ascii_lowercase();
    if matches!(input.as_str(), "" | "default" | "auto" | "none" | "-") {
        return Some(String::new());
    }
    if ALL_EFFORT_LEVELS.contains(&input.as_str()) {
        Some(input)
    } else {
        None
    }
}

pub fn supported_efforts_for_provider(provider: &str) -> Vec<String> {
    let levels: &[&str] = match provider {
        "auto" | "agy" => ALL_EFFORT_LEVELS,
        "gateway" => GATEWAY_EFFORT_LEVELS,
        "claude" | "claude-carbon" => CLAUDE_EFFORT_LEVELS,
        "codex" => CODEX_EFFORT_LEVELS,
        _ => &[],
    };
    levels.iter().map(|s| (*s).to_string()).collect()
}

pub fn resolve_effective_effort(provider: &str, requested: &str) -> EffectiveEffort {
    match provider {
        "gemini" => EffectiveEffort {
            requested: requested.to_string(),
            applied: String::new(),
            supported: false,
            note: Some("Gemini CLI 不支持设置推理强度，使用引擎默认值".to_string()),
        },
        "deterministic" => EffectiveEffort {
            requested: requested.to_string(),
            applied: String::new(),
            supported: false,
            note: Some("Deterministic 引擎不支持设置推理强度，使用引擎默认值".to_string()),
        },
        "claude" | "claude-carbon" => {
            let applied = if requested == "xhigh" {
                "high"
            } else {
                requested
            };
            let note = (applied != requested)
                .then(|| format!("{provider} 的推理强度由 {requested} 降为 {applied}"));
            EffectiveEffort {
                requested: requested.to_string(),
                applied: applied.to_string(),
                supported: true,
                note,
            }
        }
        "codex" => {
            let applied = if requested == "max" {
                "xhigh"
            } else {
                requested
            };
            let note = (applied != requested)
                .then(|| format!("codex 的推理强度由 {requested} 降为 {applied}"));
            EffectiveEffort {
                requested: requested.to_string(),
                applied: applied.to_string(),
                supported: true,
                note,
            }
        }
        "gateway" => {
            let applied = if matches!(requested, "xhigh" | "max") {
                "high"
            } else {
                requested
            };
            let note = (applied != requested)
                .then(|| format!("gateway 的推理强度由 {requested} 降为 {applied}"));
            EffectiveEffort {
                requested: requested.to_string(),
                applied: applied.to_string(),
                supported: true,
                note,
            }
        }
        "auto" | "agy" => EffectiveEffort {
            requested: requested.to_string(),
            applied: requested.to_string(),
            supported: true,
            note: None,
        },
        _ => EffectiveEffort {
            requested: requested.to_string(),
            applied: String::new(),
            supported: false,
            note: None,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_effort_downgrades_and_unsupported_engines() {
        let codex_max = resolve_effective_effort("codex", "max");
        assert_eq!(codex_max.applied, "xhigh");
        assert!(codex_max.supported);
        assert!(codex_max.note.as_deref().unwrap().contains("降为 xhigh"));

        let claude_xh = resolve_effective_effort("claude", "xhigh");
        assert_eq!(claude_xh.applied, "high");
        assert!(claude_xh.note.is_some());

        let gemini = resolve_effective_effort("gemini", "high");
        assert!(!gemini.supported);
        assert_eq!(gemini.applied, "");
        assert!(gemini.note.is_some());

        assert_eq!(normalize_effort_input("default").as_deref(), Some(""));
        assert_eq!(normalize_effort_input("HIGH").as_deref(), Some("high"));
        assert_eq!(normalize_effort_input("bogus"), None);
    }
}
