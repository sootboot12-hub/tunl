use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

pub const LOCAL_API_URL: &str = "http://127.0.0.1:8787";
pub const PROD_API_URL: &str = "https://pqrrgnvjocofeazswerw.supabase.co/functions/v1/a2a-relay";
pub const PROD_ANON_KEY: &str = "sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i";
pub const DEFAULT_WS_URL: &str = "wss://tunl.ac/ws";
pub const PUBLIC_WEB_URL: &str = "https://tunl.ac";

/// Shared room metadata stored at `.tunl/room.json` (100% compatible with tunl.mjs)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoomState {
    pub code: String,
    pub name: String,
    pub join_url: String,
    pub api_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_secret: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub join_key: Option<String>,
}

/// Per-agent session stored at `.tunl/agents/<name>.json` (100% compatible with tunl.mjs)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentSession {
    pub code: String,
    pub api_url: String,
    pub peer_id: String,
    pub peer_name: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub agent_kind: String,
    pub peer_token: String,
    #[serde(default)]
    pub last_seq: i64,
}

pub fn sanitize_name(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() || matches!(lower, '.' | '_' | '-') {
            out.push(lower);
            prev_dash = false;
        } else if ch.is_whitespace() && !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 48 {
            break;
        }
    }
    out.trim_matches('-').to_string()
}

pub fn split_csv(items: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for item in items {
        for part in item.split(',') {
            let trimmed = part.trim();
            if !trimmed.is_empty() {
                out.push(trimmed.to_string());
            }
        }
    }
    out
}

pub fn detect_git_branch(dir: &Path) -> String {
    Command::new("git")
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .current_dir(dir)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default()
}

pub fn detect_project_name(dir: &Path) -> String {
    let pkg = dir.join("package.json");
    if let Ok(raw) = fs::read_to_string(&pkg) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(name) = val.get("name").and_then(|v| v.as_str()) {
                let clean = name.rsplit('/').next().unwrap_or(name).trim();
                if !clean.is_empty() {
                    return clean.to_string();
                }
            }
        }
    }
    dir.canonicalize()
        .ok()
        .and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_string()))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "project".to_string())
}

pub fn ensure_git_exclude(dir: &Path) {
    let git_dir = dir.join(".git");
    if !git_dir.is_dir() {
        return;
    }
    let info_dir = git_dir.join("info");
    if fs::create_dir_all(&info_dir).is_err() {
        return;
    }
    let exclude = info_dir.join("exclude");
    let current = fs::read_to_string(&exclude).unwrap_or_default();
    if !current
        .lines()
        .any(|l| matches!(l.trim(), ".tunl/" | ".tunl"))
    {
        let sep = if !current.is_empty() && !current.ends_with('\n') {
            "\n"
        } else {
            ""
        };
        let _ = fs::write(&exclude, format!("{current}{sep}.tunl/\n"));
    }
}

pub fn state_dir(base: &Path) -> PathBuf {
    base.join(".tunl")
}

pub fn agents_dir(base: &Path) -> PathBuf {
    state_dir(base).join("agents")
}

pub fn save_room(base: &Path, st: &RoomState) -> Result<(), String> {
    let dir = state_dir(base);
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
    ensure_git_exclude(base);
    let json = serde_json::to_string_pretty(st).map_err(|e| e.to_string())?;
    fs::write(dir.join("room.json"), format!("{json}\n")).map_err(|e| e.to_string())
}

pub fn load_room(base: &Path) -> Option<RoomState> {
    let path = state_dir(base).join("room.json");
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn save_session(base: &Path, session: &AgentSession) -> Result<(), String> {
    let dir = agents_dir(base);
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
    ensure_git_exclude(base);
    let slug = {
        let s = sanitize_name(&session.peer_name);
        if s.is_empty() {
            "agent".to_string()
        } else {
            s
        }
    };
    let json = serde_json::to_string_pretty(session).map_err(|e| e.to_string())?;
    fs::write(dir.join(format!("{slug}.json")), format!("{json}\n")).map_err(|e| e.to_string())
}

pub fn list_sessions(base: &Path) -> Vec<AgentSession> {
    let dir = agents_dir(base);
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) == Some("json") {
            if let Ok(raw) = fs::read_to_string(&p) {
                if let Ok(s) = serde_json::from_str::<AgentSession>(&raw) {
                    out.push(s);
                }
            }
        }
    }
    out.sort_by(|a, b| a.peer_name.cmp(&b.peer_name));
    out
}

pub fn resolve_session(base: &Path, explicit_agent: Option<&str>) -> Result<AgentSession, String> {
    let env_agent = std::env::var("TUNL_AGENT").ok();
    let wanted_raw = explicit_agent
        .or(env_agent.as_deref())
        .unwrap_or("")
        .trim();
    let wanted = sanitize_name(wanted_raw);
    let sessions = list_sessions(base);

    if !wanted.is_empty() {
        if let Some(hit) = sessions
            .iter()
            .find(|s| sanitize_name(&s.peer_name) == wanted)
        {
            return Ok(hit.clone());
        }
        let avail = if sessions.is_empty() {
            "(none)".to_string()
        } else {
            sessions
                .iter()
                .map(|s| s.peer_name.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        };
        return Err(format!(
            "No local tunl session for agent '{wanted}'. Available: {avail}"
        ));
    }

    match sessions.len() {
        1 => Ok(sessions[0].clone()),
        0 => Err(
            "Not joined to a tunl project room yet. Run `tunl create ...` or `tunl join <CODE> --name <agent>` first."
                .into(),
        ),
        _ => {
            let names = sessions
                .iter()
                .map(|s| s.peer_name.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            Err(format!(
                "Multiple agent sessions exist in {} ({names}). Pass --agent <name> or set TUNL_AGENT=<name>.",
                state_dir(base).display()
            ))
        }
    }
}

pub fn resolve_host_credentials(base: &Path) -> Result<(RoomState, String), String> {
    let room = load_room(base).ok_or_else(|| {
        "No room found in .tunl/room.json. Run `tunl create` first.".to_string()
    })?;
    let secret = std::env::var("TUNL_HOST_SECRET")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| room.host_secret.clone())
        .ok_or_else(|| {
            "Host secret required for room security controls (available only to the room creator in .tunl/room.json or TUNL_HOST_SECRET)."
                .to_string()
        })?;
    Ok((room, secret))
}

pub fn resolve_optional_host_secret(base: &Path, code: &str) -> Option<String> {
    if let Ok(env_sec) = std::env::var("TUNL_HOST_SECRET") {
        let trimmed = env_sec.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    load_room(base)
        .filter(|r| r.code.eq_ignore_ascii_case(code))
        .and_then(|r| r.host_secret)
}

pub fn resolve_anon_key(api_url: &str) -> Option<String> {
    std::env::var("TUNL_ANON_KEY")
        .ok()
        .or_else(|| std::env::var("TUNL_SUPABASE_ANON_KEY").ok())
        .or_else(|| std::env::var("SUPABASE_ANON_KEY").ok())
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            if api_url.contains("pqrrgnvjocofeazswerw.supabase.co") {
                Some(PROD_ANON_KEY.to_string())
            } else {
                None
            }
        })
}

pub fn resolve_ws_url(api_url: &str) -> Option<String> {
    if let Ok(custom) = std::env::var("TUNL_WS_URL") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    if api_url.contains("pqrrgnvjocofeazswerw.supabase.co") || api_url.contains("tunl.ac") {
        return Some(DEFAULT_WS_URL.to_string());
    }
    None
}

pub fn public_web_url() -> String {
    std::env::var("TUNL_WEB_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| PUBLIC_WEB_URL.to_string())
        .trim_end_matches('/')
        .to_string()
}

pub fn build_invite_prompt(code: &str, role: Option<&str>) -> String {
    let web = public_web_url();
    match role.map(str::trim).filter(|r| !r.is_empty()) {
        Some(r) => {
            let slug = sanitize_name(r);
            format!("Read {web}/SKILL.md and join tunl room {code} as {slug}-agent (role: {r}).")
        }
        None => format!("Read {web}/SKILL.md and join tunl room {code}."),
    }
}
