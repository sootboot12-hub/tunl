use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

pub const DEFAULT_API_URL: &str = "http://127.0.0.1:8787";
pub const PROD_API_URL: &str = "https://pqrrgnvjocofeazswerw.supabase.co/functions/v1/a2a-relay";
pub const PROD_ANON_KEY: &str = "sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostState {
    pub api_url: String,
    pub channel_id: String,
    pub join_code: String,
    pub host_secret: String,
    pub name: String,
    pub mode: String,
    pub join_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerState {
    pub api_url: String,
    pub channel_id: String,
    pub join_code: String,
    pub peer_id: String,
    pub peer_name: String,
    pub agent_kind: String,
    pub peer_token: String,
}

pub fn state_dir(base: &Path) -> PathBuf {
    base.join(".tunl-a2a")
}

pub fn save_host(base: &Path, st: &HostState) -> Result<(), String> {
    let dir = state_dir(base);
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
    let json = serde_json::to_string_pretty(st).map_err(|e| e.to_string())?;
    fs::write(dir.join("host.json"), json).map_err(|e| e.to_string())
}

pub fn load_host(base: &Path) -> Result<HostState, String> {
    let path = state_dir(base).join("host.json");
    let raw = fs::read_to_string(&path).map_err(|_| {
        format!(
            "No host channel state at {}. Run `tunl-a2a open` first.",
            path.display()
        )
    })?;
    serde_json::from_str(&raw).map_err(|e| format!("invalid host.json: {e}"))
}

pub fn save_peer(base: &Path, st: &PeerState) -> Result<(), String> {
    let dir = state_dir(base);
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
    let json = serde_json::to_string_pretty(st).map_err(|e| e.to_string())?;
    fs::write(dir.join("peer.json"), json).map_err(|e| e.to_string())
}

pub fn load_peer(base: &Path) -> Result<PeerState, String> {
    let path = state_dir(base).join("peer.json");
    let raw = fs::read_to_string(&path).map_err(|_| {
        format!(
            "No paired channel state at {}. Run `tunl-a2a join <CODE>` first.",
            path.display()
        )
    })?;
    serde_json::from_str(&raw).map_err(|e| format!("invalid peer.json: {e}"))
}

pub fn resolve_anon_key(api_url: &str) -> Option<String> {
    std::env::var("TUNL_SUPABASE_ANON_KEY")
        .ok()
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
