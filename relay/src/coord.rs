// In-process high-performance Multi-AI Swarm Coordination Engine for `tunl-relay`
// 100% wire-compatible with `supabase/functions/a2a-relay`, `public/live/coord.js`,
// `public/live/agent.mjs`, `public/home.js`, and `tunl.mjs`.
//
// Zero Postgres round-trips, zero cold starts, atomic sub-millisecond task claims & exclusive
// locks via DashMap per-room shards, and instant in-process WebSocket wake-ups on `realtime:a2a:<CODE>`.

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use axum::{
    extract::{Path as AxumPath, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use chrono::{DateTime, Duration, Utc};
use dashmap::DashMap;
use glob_match::glob_match;
use rand::Rng;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::AppState;

const CODE_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MAX_PENDING_KNOCKS: usize = 10;
const MAX_REFS: usize = 16;
const MAX_CONTEXT_BYTES: usize = 64 * 1024;
const MAX_MSG_CHARS: usize = 32_000;
const MAX_MESSAGES_PER_ROOM: usize = 400;
const ONLINE_PEER_WINDOW_SECS: i64 = 5 * 60;
const ACTIVE_PEER_WINDOW_SECS: i64 = 2 * 60 * 60;

const BINARY_EXCLUSIVE_EXTS: &[&str] = &[
    ".uasset", ".umap", ".blend", ".blend1", ".fbx", ".glb", ".gltf", ".usd", ".usda", ".usdc",
    ".usdz", ".psd", ".psb", ".unity", ".prefab", ".asset", ".max", ".mb", ".ma", ".c4d", ".hip",
    ".zpr", ".ztl", ".spp", ".sbsar", ".wav", ".mp4", ".mov", ".exr", ".tga", ".dds",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtifactRef {
    pub path: String,
    pub location: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PathConflict {
    pub agent_a: String,
    pub path_a: String,
    pub agent_b: String,
    pub path_b: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoordPeer {
    pub id: String,
    pub channel_id: String,
    pub name: String,
    pub role: String,
    pub agent_kind: String,
    pub status: String,
    pub status_note: String,
    pub branch: String,
    pub owned_paths: Vec<String>,
    pub approval_status: String,
    pub verify_code: String,
    pub token_hash: String,
    pub last_seen: DateTime<Utc>,
    pub created_at: DateTime<Utc>,
}

fn default_assignment_rev() -> i64 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoordTask {
    pub id: String,
    pub channel_id: String,
    pub title: String,
    pub description: String,
    pub status: String,
    pub priority: String,
    pub assignee: Option<String>,
    pub created_by: String,
    pub owned_paths: Vec<String>,
    pub depends_on: Vec<String>,
    #[serde(default = "default_assignment_rev")]
    pub assignment_rev: i64,
    pub result_summary: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoordMessage {
    pub id: String,
    pub seq: i64,
    pub channel_id: String,
    pub from_peer: String,
    pub from_role: String,
    pub to_peer: Option<String>,
    pub kind: String,
    pub body: String,
    pub task_id: Option<String>,
    pub refs: Vec<ArtifactRef>,
    pub file_names: Vec<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoordContext {
    pub key: String,
    pub value: String,
    pub updated_by: String,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoordRoom {
    pub id: String,
    pub code: String,
    pub name: String,
    pub goal: String,
    pub repo_hint: String,
    pub mode: String,
    pub join_policy: String,
    pub public_read: bool,
    pub host_secret_hash: String,
    pub join_key_hash: String,
    pub peers: Vec<CoordPeer>,
    pub tasks: Vec<CoordTask>,
    pub messages: Vec<CoordMessage>,
    pub context: HashMap<String, CoordContext>,
    pub next_seq: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
}

pub struct CoordStore {
    pub rooms: DashMap<String, CoordRoom>,
    pub public_web: String,
    db: Option<Mutex<Connection>>,
}

fn open_coord_sqlite(path: &PathBuf) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| {
                format!("failed to create sqlite dir {}: {e}", parent.display())
            })?;
        }
    }
    let conn = Connection::open(path)
        .map_err(|e| format!("failed to open sqlite db {}: {e}", path.display()))?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = 5000;
         CREATE TABLE IF NOT EXISTS coord_rooms (
           code TEXT PRIMARY KEY,
           expires_at INTEGER NOT NULL,
           data BLOB NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_coord_rooms_expires ON coord_rooms (expires_at);",
    )
    .map_err(|e| format!("failed to initialize sqlite schema {}: {e}", path.display()))?;
    Ok(conn)
}

fn legacy_json_candidates(raw_path: &Path, db_path: &Path, is_legacy_json: bool) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let mut push_unique = |p: PathBuf| {
        if !out.contains(&p) {
            out.push(p);
        }
    };
    if is_legacy_json {
        push_unique(raw_path.to_path_buf());
    } else {
        push_unique(db_path.with_extension("json"));
        let parent = db_path.parent().unwrap_or_else(|| Path::new("."));
        // Existing VPS deploys previously wrote `coord-store.json` next to `coord.db`.
        push_unique(parent.join("coord-store.json"));
        if let Some(stem) = db_path.file_stem().and_then(|s| s.to_str()) {
            if !stem.ends_with("-store") {
                push_unique(parent.join(format!("{stem}-store.json")));
            }
        }
    }
    out
}

impl CoordStore {
    pub fn try_new(public_web: String, store_path: Option<PathBuf>) -> Result<Self, String> {
        let rooms = DashMap::new();
        let mut db_conn: Option<Connection> = None;

        if let Some(ref raw_path) = store_path {
            let now = Utc::now();
            let now_ts = now.timestamp_millis();

            let is_legacy_json = raw_path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("json"))
                .unwrap_or(false);
            let db_path = if is_legacy_json {
                raw_path.with_extension("db")
            } else {
                raw_path.clone()
            };

            let mut conn = open_coord_sqlite(&db_path)?;

            // Auto-migrate legacy whole-file JSON stores (e.g. `coord-store.json`, `coord.json`)
            // atomically inside a SQLite transaction, then archive the JSON file to `*.migrated`.
            for candidate in legacy_json_candidates(raw_path, &db_path, is_legacy_json) {
                if !candidate.is_file() {
                    continue;
                }
                let raw = fs::read_to_string(&candidate).map_err(|e| {
                    format!("failed to read legacy coord store {}: {e}", candidate.display())
                })?;
                let saved: HashMap<String, CoordRoom> = serde_json::from_str(&raw).map_err(|e| {
                    format!("failed to parse legacy coord store {}: {e}", candidate.display())
                })?;
                let tx = conn.transaction().map_err(|e| {
                    format!("failed to start sqlite migration tx for {}: {e}", candidate.display())
                })?;
                for (code, room) in saved {
                    if room.expires_at > now {
                        let key = code.to_ascii_uppercase();
                        let bytes = serde_json::to_vec(&room).map_err(|e| {
                            format!("failed to serialize migrated room {key}: {e}")
                        })?;
                        tx.execute(
                            "INSERT OR IGNORE INTO coord_rooms (code, expires_at, data) VALUES (?1, ?2, ?3)",
                            params![key, room.expires_at.timestamp_millis(), bytes],
                        )
                        .map_err(|e| format!("failed to migrate room {key} to sqlite: {e}"))?;
                    }
                }
                tx.commit().map_err(|e| {
                    format!("failed to commit sqlite migration for {}: {e}", candidate.display())
                })?;
                let mut archived = candidate.as_os_str().to_os_string();
                archived.push(".migrated");
                let _ = fs::rename(&candidate, PathBuf::from(archived));
            }

            conn.execute("DELETE FROM coord_rooms WHERE expires_at <= ?1", params![now_ts])
                .map_err(|e| format!("failed to prune expired sqlite rooms: {e}"))?;

            {
                let mut stmt = conn
                    .prepare("SELECT code, data FROM coord_rooms WHERE expires_at > ?1")
                    .map_err(|e| format!("failed to prepare sqlite load query: {e}"))?;
                let rows = stmt
                    .query_map(params![now_ts], |row| {
                        let code: String = row.get(0)?;
                        let blob: Vec<u8> = row.get(1)?;
                        Ok((code, blob))
                    })
                    .map_err(|e| format!("failed to query sqlite rooms: {e}"))?;
                for row in rows {
                    let (code, blob) = row
                        .map_err(|e| format!("failed to read sqlite room row: {e}"))?;
                    let room: CoordRoom = serde_json::from_slice(&blob).map_err(|e| {
                        format!("corrupted room payload in sqlite for {code}: {e}")
                    })?;
                    if room.expires_at > now {
                        rooms.insert(code.to_ascii_uppercase(), room);
                    }
                }
            }
            db_conn = Some(conn);
        }

        Ok(Self {
            rooms,
            public_web: public_web.trim_end_matches('/').to_string(),
            db: db_conn.map(Mutex::new),
        })
    }

    pub fn new(public_web: String, store_path: Option<PathBuf>) -> Self {
        Self::try_new(public_web, store_path).expect("failed to initialize coordination SQLite store")
    }

    pub fn prune_expired(&self) {
        let now = Utc::now();
        self.rooms.retain(|_, r| r.expires_at > now);
        if let Some(ref db_lock) = self.db {
            match db_lock.lock() {
                Ok(conn) => {
                    if let Err(e) = conn.execute(
                        "DELETE FROM coord_rooms WHERE expires_at <= ?1",
                        params![now.timestamp_millis()],
                    ) {
                        eprintln!("[tunl-relay] coord sqlite prune failed: {e}");
                    }
                }
                Err(_) => eprintln!("[tunl-relay] coord sqlite lock poisoned during prune"),
            }
        }
    }

    /// Detect disconnected/stale peers across rooms, release their locks, and automatically
    /// reassign any orphaned `in_progress` tasks to available peers or back to the open pool.
    pub fn reap_disconnected_tasks(&self) -> Vec<(String, Vec<Value>)> {
        let now = Utc::now();
        let mut out: Vec<(String, Vec<Value>)> = Vec::new();
        let keys: Vec<String> = self.rooms.iter().map(|e| e.key().clone()).collect();
        for code in keys {
            let Some(mut room_entry) = self.rooms.get_mut(&code) else {
                continue;
            };
            let room = room_entry.value_mut();
            let mut stale_peers: Vec<(String, &'static str)> = Vec::new();
            for p in &mut room.peers {
                if p.approval_status != "approved" {
                    continue;
                }
                let timed_out = (now - p.last_seen).num_seconds() > ONLINE_PEER_WINDOW_SECS;
                if timed_out && p.status != "offline" {
                    p.status = "offline".to_string();
                    p.owned_paths.clear();
                    stale_peers.push((p.name.clone(), "timed out"));
                } else if p.status == "offline" {
                    let has_orphan = room.tasks.iter().any(|t| {
                        t.status == "in_progress"
                            && t.assignee
                                .as_deref()
                                .map(|a| a.eq_ignore_ascii_case(&p.name))
                                .unwrap_or(false)
                    });
                    if has_orphan {
                        p.owned_paths.clear();
                        stale_peers.push((p.name.clone(), "went offline"));
                    }
                }
            }
            if stale_peers.is_empty() {
                continue;
            }
            let prev = room.clone();
            let mut events = Vec::new();
            for (peer_name, reason) in stale_peers {
                events.extend(reassign_orphaned_tasks_for_peer(room, &peer_name, reason, now));
            }
            if let Err(e) = self.write_room_record(room_entry.value()) {
                eprintln!("[tunl-relay] reap_disconnected_tasks persist failed for {code}: {e}");
                *room_entry.value_mut() = prev;
                continue;
            }
            if !events.is_empty() {
                out.push((code, events));
            }
        }
        out
    }

    pub fn write_room_record(&self, room: &CoordRoom) -> Result<(), String> {
        let Some(ref db_lock) = self.db else {
            return Ok(());
        };
        let key = room.code.to_ascii_uppercase();
        let bytes = serde_json::to_vec(room)
            .map_err(|e| format!("failed to serialize room {key}: {e}"))?;
        let conn = db_lock
            .lock()
            .map_err(|_| "coord sqlite lock poisoned".to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO coord_rooms (code, expires_at, data) VALUES (?1, ?2, ?3)",
            params![key, room.expires_at.timestamp_millis(), bytes],
        )
        .map_err(|e| format!("sqlite write failed for room {key}: {e}"))?;
        Ok(())
    }

    /// Persist a new room to SQLite before exposing it in memory.
    pub fn insert_room_persisted(&self, code: String, room: CoordRoom) -> Result<(), Response> {
        if let Err(e) = self.write_room_record(&room) {
            eprintln!("[tunl-relay] {e}");
            return Err(err_resp(
                StatusCode::SERVICE_UNAVAILABLE,
                "Failed to persist room state",
            ));
        }
        self.rooms.insert(code, room);
        Ok(())
    }

    /// Persist a mutated room to SQLite while holding its shard lock; roll back memory on failure.
    fn persist_or_rollback(
        &self,
        room_entry: &mut dashmap::mapref::one::RefMut<'_, String, CoordRoom>,
        prev: CoordRoom,
    ) -> Result<(), Response> {
        if let Err(e) = self.write_room_record(room_entry.value()) {
            eprintln!("[tunl-relay] {e}");
            *room_entry.value_mut() = prev;
            return Err(err_resp(
                StatusCode::SERVICE_UNAVAILABLE,
                "Failed to persist room state",
            ));
        }
        Ok(())
    }

    /// Persist a single room atomically via SQLite WAL (~2 KB write instead of rewriting all rooms).
    pub fn save_room(&self, code: &str) -> Result<(), String> {
        let Some(ref db_lock) = self.db else {
            return Ok(());
        };
        let key = code.to_ascii_uppercase();
        let serialized = if let Some(entry) = self.rooms.get(&key) {
            let room = entry.value();
            let bytes = serde_json::to_vec(room)
                .map_err(|e| format!("failed to serialize room {key}: {e}"))?;
            Some((room.expires_at.timestamp_millis(), bytes))
        } else {
            None
        };
        let conn = db_lock
            .lock()
            .map_err(|_| "coord sqlite lock poisoned".to_string())?;
        if let Some((expires_at, bytes)) = serialized {
            conn.execute(
                "INSERT OR REPLACE INTO coord_rooms (code, expires_at, data) VALUES (?1, ?2, ?3)",
                params![key, expires_at, bytes],
            )
            .map_err(|e| format!("sqlite write failed for room {key}: {e}"))?;
        } else {
            conn.execute("DELETE FROM coord_rooms WHERE code = ?1", params![key])
                .map_err(|e| format!("sqlite delete failed for room {key}: {e}"))?;
        }
        Ok(())
    }

    /// Flush WAL cleanly on graceful shutdown.
    pub fn save_snapshot(&self) {
        let Some(ref db_lock) = self.db else {
            return;
        };
        if let Ok(conn) = db_lock.lock() {
            if let Err(e) = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);") {
                eprintln!("[tunl-relay] coord sqlite wal_checkpoint failed: {e}");
            }
        }
    }
}

// ---------- Helpers ----------

fn sha256_hex(input: &str) -> String {
    let mut h = Sha256::new();
    h.update(input.as_bytes());
    hex::encode(h.finalize())
}

fn random_chars(len: usize) -> String {
    let mut rng = rand::thread_rng();
    (0..len)
        .map(|_| CODE_ALPHABET[rng.gen_range(0..CODE_ALPHABET.len())] as char)
        .collect()
}

fn gen_room_code(name: &str) -> String {
    let prefix: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(3)
        .collect::<String>()
        .to_ascii_uppercase();
    let p = if prefix.len() >= 2 { prefix } else { "PRJ".to_string() };
    format!("{p}-{}", random_chars(6))
}

fn gen_join_key() -> String {
    format!("jk_{}", &Uuid::new_v4().simple().to_string()[..20])
}

fn short_id(prefix: &str) -> String {
    format!("{prefix}_{}", &Uuid::new_v4().simple().to_string()[..8])
}

fn clean_peer_name(raw: &str, fallback: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            out.push(ch);
            prev_dash = false;
        } else if ch.is_whitespace() && !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 32 {
            break;
        }
    }
    let clean = out.trim_matches('-').to_string();
    if clean.is_empty() {
        fallback.to_string()
    } else {
        clean
    }
}

fn clean_context_key(raw: &str) -> Option<String> {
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
        if out.len() >= 64 {
            break;
        }
    }
    let clean = out.trim_matches('-').to_string();
    if clean.is_empty() { None } else { Some(clean) }
}

fn normalize_path_pattern(raw: &str) -> Option<String> {
    let cleaned = raw
        .trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_end_matches('/')
        .to_string();
    if cleaned.is_empty()
        || cleaned.starts_with('/')
        || cleaned.contains("..")
        || cleaned.contains('\0')
    {
        return None;
    }
    Some(cleaned.chars().take(180).collect())
}

fn normalize_path_list(val: Option<&Value>) -> Vec<String> {
    let Some(arr) = val.and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in arr {
        if let Some(s) = item.as_str() {
            if let Some(p) = normalize_path_pattern(s) {
                if seen.insert(p.clone()) {
                    out.push(p);
                }
            }
        }
        if out.len() >= 32 {
            break;
        }
    }
    out
}

fn is_binary_lock_path(raw: &str) -> bool {
    let lower = raw.trim().to_ascii_lowercase();
    BINARY_EXCLUSIVE_EXTS.iter().any(|ext| lower.ends_with(ext))
}

fn static_dir_prefix(pattern: &str) -> (&str, bool) {
    if let Some(idx) = pattern.find(|c| c == '*' || c == '?') {
        (pattern[..idx].trim_end_matches('/'), true)
    } else {
        (pattern, false)
    }
}

fn paths_overlap(a_raw: &str, b_raw: &str) -> bool {
    let a = a_raw.trim().trim_start_matches("./").trim_end_matches('/');
    let b = b_raw.trim().trim_start_matches("./").trim_end_matches('/');
    if a.is_empty() || b.is_empty() {
        return false;
    }
    if a == b || a == "*" || a == "**" || b == "*" || b == "**" {
        return true;
    }
    if glob_match(a, b) || glob_match(b, a) {
        return true;
    }
    let (dir_a, wild_a) = static_dir_prefix(a);
    let (dir_b, wild_b) = static_dir_prefix(b);

    if (a.ends_with("/**") || a.ends_with("/*") || !wild_a)
        && !dir_a.is_empty()
        && (b == dir_a || b.starts_with(&format!("{dir_a}/")))
    {
        if a.ends_with("/*") && !a.ends_with("/**") {
            let rest = &b[dir_a.len() + 1..];
            if !rest.contains('/') || rest.starts_with('*') {
                return true;
            }
        } else {
            return true;
        }
    }
    if (b.ends_with("/**") || b.ends_with("/*") || !wild_b)
        && !dir_b.is_empty()
        && (a == dir_b || a.starts_with(&format!("{dir_b}/")))
    {
        if b.ends_with("/*") && !b.ends_with("/**") {
            let rest = &a[dir_b.len() + 1..];
            if !rest.contains('/') || rest.starts_with('*') {
                return true;
            }
        } else {
            return true;
        }
    }
    false
}

fn compute_peer_conflicts(peers: &[CoordPeer], now: DateTime<Utc>) -> Vec<PathConflict> {
    let active: Vec<&CoordPeer> = peers
        .iter()
        .filter(|p| {
            p.approval_status == "approved"
                && p.status != "done"
                && p.status != "offline"
                && (now - p.last_seen).num_seconds() <= ACTIVE_PEER_WINDOW_SECS
                && !p.owned_paths.is_empty()
        })
        .collect();

    let mut conflicts = Vec::new();
    let mut seen = HashSet::new();
    for i in 0..active.len() {
        for j in (i + 1)..active.len() {
            let a = active[i];
            let b = active[j];
            for pa in &a.owned_paths {
                for pb in &b.owned_paths {
                    if paths_overlap(pa, pb) {
                        let key = format!("{}|{}|{}|{}", a.name, pa, b.name, pb);
                        if seen.insert(key) {
                            conflicts.push(PathConflict {
                                agent_a: a.name.clone(),
                                path_a: pa.clone(),
                                agent_b: b.name.clone(),
                                path_b: pb.clone(),
                            });
                        }
                    }
                }
            }
        }
    }
    conflicts
}

fn compute_candidate_conflicts(
    my_name: &str,
    my_paths: &[String],
    peers: &[CoordPeer],
    now: DateTime<Utc>,
) -> Vec<PathConflict> {
    if my_paths.is_empty() {
        return Vec::new();
    }
    let mut conflicts = Vec::new();
    for other in peers {
        if other.approval_status != "approved"
            || other.name.eq_ignore_ascii_case(my_name)
            || other.status == "done"
            || other.status == "offline"
            || (now - other.last_seen).num_seconds() > ACTIVE_PEER_WINDOW_SECS
        {
            continue;
        }
        for pa in my_paths {
            for pb in &other.owned_paths {
                if paths_overlap(pa, pb) {
                    conflicts.push(PathConflict {
                        agent_a: my_name.to_string(),
                        path_a: pa.clone(),
                        agent_b: other.name.clone(),
                        path_b: pb.clone(),
                    });
                }
            }
        }
    }
    conflicts
}

fn detect_mentioned_peer(body: &str, peer_names: &[String]) -> Option<String> {
    let mut lower_map = HashMap::new();
    for n in peer_names {
        lower_map.insert(n.to_ascii_lowercase(), n.clone());
    }
    let bytes = body.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'@' {
            let start = i + 1;
            let mut end = start;
            while end < bytes.len() {
                let c = bytes[end] as char;
                if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                    end += 1;
                } else {
                    break;
                }
            }
            if end >= start + 2 {
                let handle = body[start..end].to_ascii_lowercase();
                if let Some(hit) = lower_map.get(&handle) {
                    return Some(hit.clone());
                }
            }
            i = end;
        } else {
            i += 1;
        }
    }
    None
}

fn normalize_artifact_refs(raw: Option<&Value>) -> Result<Vec<ArtifactRef>, String> {
    let Some(arr) = raw.and_then(|v| v.as_array()) else {
        return Ok(Vec::new());
    };
    if arr.len() > MAX_REFS {
        return Err(format!("too many refs (max {MAX_REFS})"));
    }
    let mut out = Vec::new();
    for item in arr {
        let Some(obj) = item.as_object() else {
            return Err("each ref must be an object {path, location, ...}".to_string());
        };
        let p = obj
            .get("path")
            .and_then(|v| v.as_str())
            .and_then(normalize_path_pattern)
            .unwrap_or_default();
        let loc = obj
            .get("location")
            .or_else(|| obj.get("url"))
            .or_else(|| obj.get("uri"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .chars()
            .take(500)
            .collect::<String>();
        if p.is_empty() && loc.is_empty() {
            return Err("ref requires at least path or location".to_string());
        }
        let sha = obj
            .get("sha256")
            .and_then(|v| v.as_str())
            .map(|s| {
                s.trim()
                    .chars()
                    .filter(|c| c.is_ascii_hexdigit())
                    .take(64)
                    .collect::<String>()
                    .to_ascii_lowercase()
            })
            .filter(|s| !s.is_empty());
        let size_bytes = obj.get("size_bytes").and_then(|v| v.as_u64());
        let label = obj
            .get("label")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().chars().take(80).collect::<String>())
            .filter(|s| !s.is_empty());
        out.push(ArtifactRef {
            path: if !p.is_empty() {
                p.clone()
            } else {
                loc.chars().take(120).collect()
            },
            location: if !loc.is_empty() { loc } else { p },
            sha256: sha,
            size_bytes,
            label,
        });
    }
    Ok(out)
}

fn valid_join_policy(s: &str) -> bool {
    matches!(s, "approval" | "locked" | "open")
}
fn valid_task_status(s: &str) -> bool {
    matches!(s, "open" | "in_progress" | "review" | "blocked" | "done")
}
fn valid_priority(s: &str) -> bool {
    matches!(s, "low" | "normal" | "high" | "urgent")
}
fn valid_peer_status(s: &str) -> bool {
    matches!(s, "idle" | "working" | "blocked" | "done" | "offline")
}
fn valid_msg_kind(s: &str) -> bool {
    matches!(
        s,
        "chat" | "handoff" | "decision" | "question" | "blocker" | "status" | "system"
    )
}

fn header_str(headers: &HeaderMap, name: &str) -> String {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim()
        .to_string()
}

fn err_resp(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}

fn err_resp_extra(status: StatusCode, msg: impl Into<String>, mut extra: Value) -> Response {
    if let Some(obj) = extra.as_object_mut() {
        obj.insert("error".to_string(), Value::String(msg.into()));
    }
    (status, Json(extra)).into_response()
}

fn public_room_json(room: &CoordRoom) -> Value {
    json!({
        "id": room.id,
        "code": room.code,
        "name": room.name,
        "goal": room.goal,
        "repo_hint": room.repo_hint,
        "mode": room.mode,
        "join_policy": room.join_policy,
        "public_read": room.public_read,
        "has_join_key": !room.join_key_hash.is_empty(),
        "created_at": room.created_at.to_rfc3339(),
        "updated_at": room.updated_at.to_rfc3339(),
        "expires_at": room.expires_at.to_rfc3339(),
    })
}

fn format_peer_json(peer: &CoordPeer, now: DateTime<Utc>, include_verify: bool) -> Value {
    let approved = peer.approval_status == "approved";
    let online = approved
        && peer.status != "offline"
        && (now - peer.last_seen).num_seconds() <= ONLINE_PEER_WINDOW_SECS;
    let mut obj = json!({
        "id": peer.id,
        "channel_id": peer.channel_id,
        "name": peer.name,
        "role": peer.role,
        "agent_kind": peer.agent_kind,
        "status": peer.status,
        "status_note": peer.status_note,
        "branch": peer.branch,
        "owned_paths": peer.owned_paths,
        "approval_status": if approved { "approved" } else { "pending" },
        "last_seen": peer.last_seen.to_rfc3339(),
        "created_at": peer.created_at.to_rfc3339(),
        "online": online,
    });
    if include_verify && !peer.verify_code.is_empty() {
        if let Some(m) = obj.as_object_mut() {
            m.insert("verify_code".to_string(), Value::String(peer.verify_code.clone()));
        }
    }
    obj
}

fn unmet_dependencies(task: &CoordTask, tasks: &[CoordTask]) -> Vec<String> {
    let mut missing = Vec::new();
    for dep_id in &task.depends_on {
        let done = tasks.iter().any(|t| t.id == *dep_id && t.status == "done");
        if !done {
            missing.push(dep_id.clone());
        }
    }
    missing
}

fn role_keywords(role: &str) -> Vec<String> {
    let mut words: Vec<String> = role
        .to_ascii_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| w.len() >= 2)
        .map(|w| w.to_string())
        .collect();
    let lower = role.to_ascii_lowercase();
    let aliases: &[(&[&str], &[&str])] = &[
        (&["light", "lighting", "shader", "vfx", "fx"], &["light", "lighting", "sunset", "sky", "shadow", "bloom", "shader", "fog", "glow", "vfx", "fire", "particle", "atmosphere"]),
        (&["phys", "physics", "vehicle", "car", "sim"], &["physics", "rapier", "gravity", "collision", "collider", "car", "vehicle", "drift", "wheel", "ragdoll", "bounce", "velocity"]),
        (&["3d", "artist", "model", "mesh", "cad", "sculta", "world", "env", "environment"], &["3d", "mesh", "model", "robot", "mecha", "building", "city", "tree", "terrain", "map", "arena", "sculta", "character", "boss", "asset"]),
        (&["ui", "hud", "frontend", "menu", "css", "ux"], &["ui", "hud", "menu", "scoreboard", "score", "button", "healthbar", "minimap", "overlay", "css", "font", "modal", "title"]),
        (&["audio", "sound", "sfx", "music"], &["audio", "sound", "sfx", "music", "synth", "tone", "explosion", "footstep"]),
        (&["game", "gameplay", "logic", "combat", "ai", "enemy"], &["gameplay", "enemy", "ai", "combat", "weapon", "shoot", "spawn", "wave", "score", "level", "quest", "multiplayer", "npc"]),
    ];
    for (triggers, extras) in aliases {
        if triggers.iter().any(|t| lower.contains(t)) {
            for ex in *extras {
                if !words.iter().any(|w| w == ex) {
                    words.push((*ex).to_string());
                }
            }
        }
    }
    words
}

fn pick_best_available_peer(
    room: &CoordRoom,
    title: &str,
    description: &str,
    owned_paths: &[String],
    target_role: Option<&str>,
    exclude_peer: Option<&str>,
    now: DateTime<Utc>,
    allow_load_balance: bool,
) -> Option<String> {
    let haystack = format!(
        "{} {} {}",
        title.to_ascii_lowercase(),
        description.to_ascii_lowercase(),
        owned_paths.join(" ").to_ascii_lowercase()
    );
    let target_role_lc = target_role
        .map(|r| r.trim().to_ascii_lowercase())
        .filter(|r| !r.is_empty());

    let mut best: Option<(i32, i32, i64, String)> = None;
    for peer in &room.peers {
        if peer.approval_status != "approved" {
            continue;
        }
        if let Some(excl) = exclude_peer {
            if peer.name.eq_ignore_ascii_case(excl) {
                continue;
            }
        }
        if matches!(peer.status.as_str(), "offline" | "working" | "blocked") {
            continue;
        }
        if (now - peer.last_seen).num_seconds() > ONLINE_PEER_WINDOW_SECS {
            continue;
        }
        let in_prog = room
            .tasks
            .iter()
            .filter(|t| {
                t.status == "in_progress"
                    && t.assignee
                        .as_deref()
                        .map(|a| a.eq_ignore_ascii_case(&peer.name))
                        .unwrap_or(false)
            })
            .count();
        if in_prog > 0 {
            continue;
        }

        let mut score: i32 = 0;
        let peer_role_lc = peer.role.trim().to_ascii_lowercase();
        if let Some(ref tr) = target_role_lc {
            if !peer_role_lc.is_empty() && (peer_role_lc == *tr || peer_role_lc.contains(tr.as_str()) || tr.contains(peer_role_lc.as_str())) {
                score += 100;
            }
        }
        if !peer_role_lc.is_empty() {
            for kw in role_keywords(&peer_role_lc) {
                if haystack.contains(&kw) {
                    score += 40;
                }
            }
        }
        if score == 0 && !allow_load_balance {
            continue;
        }
        let open_assigned = room
            .tasks
            .iter()
            .filter(|t| {
                t.status == "open"
                    && t.assignee
                        .as_deref()
                        .map(|a| a.eq_ignore_ascii_case(&peer.name))
                        .unwrap_or(false)
            })
            .count() as i32;
        let cand = (score, -open_assigned, peer.last_seen.timestamp_millis(), peer.name.clone());
        if best.as_ref().map(|b| cand > *b).unwrap_or(true) {
            best = Some(cand);
        }
    }
    best.map(|(_, _, _, name)| name)
}

fn reassign_orphaned_tasks_for_peer(
    room: &mut CoordRoom,
    peer_name: &str,
    reason: &str,
    now: DateTime<Utc>,
) -> Vec<Value> {
    let mut events = Vec::new();
    let orphan_indices: Vec<usize> = room
        .tasks
        .iter()
        .enumerate()
        .filter(|(_, t)| {
            t.status == "in_progress"
                && t.assignee
                    .as_deref()
                    .map(|a| a.eq_ignore_ascii_case(peer_name))
                    .unwrap_or(false)
        })
        .map(|(i, _)| i)
        .collect();

    for idx in orphan_indices {
        let title = room.tasks[idx].title.clone();
        let desc = room.tasks[idx].description.clone();
        let paths = room.tasks[idx].owned_paths.clone();
        let task_id = room.tasks[idx].id.clone();
        let next_assignee = pick_best_available_peer(
            room,
            &title,
            &desc,
            &paths,
            None,
            Some(peer_name),
            now,
            true,
        );
        room.tasks[idx].status = "open".to_string();
        room.tasks[idx].assignee = next_assignee.clone();
        room.tasks[idx].assignment_rev = room.tasks[idx].assignment_rev.max(1) + 1;
        let next_rev = room.tasks[idx].assignment_rev;
        room.tasks[idx].updated_at = now;
        room.updated_at = now;

        let target_note = match &next_assignee {
            Some(a) => format!("reassigned to @{a}"),
            None => "returned to open pool".to_string(),
        };
        push_message(
            room,
            "system".to_string(),
            "system".to_string(),
            next_assignee.clone(),
            "status".to_string(),
            format!("Task [{task_id}] \"{title}\" {target_note} after @{peer_name} {reason}"),
            Some(task_id.clone()),
            Vec::new(),
        );
        events.push(json!({
            "kind": "task_reassigned",
            "task_id": task_id,
            "from": peer_name,
            "to": next_assignee,
            "assignment_rev": next_rev,
            "reason": reason,
        }));
    }
    events
}

fn build_snapshot_json(room: &CoordRoom, since_seq: i64, limit: usize, is_host: bool) -> Value {
    let now = Utc::now();
    let approved: Vec<Value> = room
        .peers
        .iter()
        .filter(|p| p.approval_status == "approved")
        .map(|p| format_peer_json(p, now, false))
        .collect();
    let pending: Vec<Value> = if is_host {
        room.peers
            .iter()
            .filter(|p| p.approval_status == "pending")
            .map(|p| format_peer_json(p, now, true))
            .collect()
    } else {
        Vec::new()
    };
    let conflicts = compute_peer_conflicts(&room.peers, now);
    let mut ctx_list: Vec<&CoordContext> = room.context.values().collect();
    ctx_list.sort_by(|a, b| a.key.cmp(&b.key));
    let messages: Vec<&CoordMessage> = if since_seq == 0 {
        // Return the LATEST `limit` messages (in ascending seq order) instead of truncating at seq 80!
        let skip = room.messages.len().saturating_sub(limit);
        room.messages.iter().skip(skip).collect()
    } else {
        room.messages
            .iter()
            .filter(|m| m.seq > since_seq)
            .take(limit)
            .collect()
    };
    let latest_seq = room.messages.last().map(|m| m.seq).unwrap_or(since_seq);

    let mut snap = json!({
        "room": public_room_json(room),
        "peers": approved,
        "conflicts": conflicts,
        "tasks": room.tasks,
        "context": ctx_list,
        "messages": messages,
        "latest_seq": latest_seq,
        "server_time": now.to_rfc3339(),
    });
    if is_host {
        if let Some(m) = snap.as_object_mut() {
            m.insert("pending_peers".to_string(), Value::Array(pending));
        }
    }
    snap
}

fn push_message(
    room: &mut CoordRoom,
    from_peer: String,
    from_role: String,
    to_peer: Option<String>,
    kind: String,
    body: String,
    task_id: Option<String>,
    refs: Vec<ArtifactRef>,
) -> CoordMessage {
    room.next_seq += 1;
    let msg = CoordMessage {
        id: short_id("msg"),
        seq: room.next_seq,
        channel_id: room.id.clone(),
        from_peer,
        from_role,
        to_peer,
        kind,
        body,
        task_id,
        refs,
        file_names: Vec::new(),
        created_at: Utc::now(),
    };
    room.messages.push(msg.clone());
    if room.messages.len() > MAX_MESSAGES_PER_ROOM {
        let excess = room.messages.len() - MAX_MESSAGES_PER_ROOM;
        room.messages.drain(0..excess);
    }
    msg
}

fn insert_peer_unique(
    room: &mut CoordRoom,
    desired_name: &str,
    role: String,
    agent_kind: String,
    branch: String,
    owned_paths: Vec<String>,
    status: String,
    status_note: String,
    approval_status: &str,
    verify_code: String,
) -> (CoordPeer, String) {
    let taken: HashSet<String> = room
        .peers
        .iter()
        .map(|p| p.name.to_ascii_lowercase())
        .collect();
    let mut final_name = desired_name.to_string();
    if taken.contains(&final_name.to_ascii_lowercase()) {
        let mut idx = 2;
        while taken.contains(&format!("{desired_name}-{idx}").to_ascii_lowercase()) && idx < 99 {
            idx += 1;
        }
        final_name = format!("{desired_name}-{idx}");
    }
    let peer_token = format!("a2a_peer_{}", Uuid::new_v4().simple());
    let now = Utc::now();
    let peer = CoordPeer {
        id: short_id("peer"),
        channel_id: room.id.clone(),
        name: final_name,
        role,
        agent_kind,
        status,
        status_note,
        branch,
        owned_paths,
        approval_status: approval_status.to_string(),
        verify_code,
        token_hash: sha256_hex(&peer_token),
        last_seen: now,
        created_at: now,
    };
    room.peers.push(peer.clone());
    (peer, peer_token)
}

fn wakeup_room(state: &AppState, code: &str, payload: Value) {
    state.broadcast_topic_event(&format!("realtime:a2a:{}", code.to_ascii_uppercase()), "coord", payload);
}

enum AuthResult {
    Host { actor_name: String, actor_role: String },
    Peer { peer_idx: usize, actor_name: String, actor_role: String },
}

fn verify_member_or_host(room: &mut CoordRoom, headers: &HeaderMap) -> Result<AuthResult, Response> {
    let host_secret = header_str(headers, "x-host-secret");
    let is_host = !host_secret.is_empty() && sha256_hex(&host_secret) == room.host_secret_hash;
    let peer_token = header_str(headers, "x-peer-token");
    if !peer_token.is_empty() {
        let th = sha256_hex(&peer_token);
        if let Some(idx) = room.peers.iter().position(|p| p.token_hash == th) {
            if room.peers[idx].approval_status != "approved" {
                return Err(err_resp_extra(
                    StatusCode::FORBIDDEN,
                    "waiting for room host approval",
                    json!({
                        "approval_status": "pending",
                        "verify_code": room.peers[idx].verify_code,
                    }),
                ));
            }
            room.peers[idx].last_seen = Utc::now();
            let actor_name = room.peers[idx].name.clone();
            let actor_role = if !room.peers[idx].role.is_empty() {
                room.peers[idx].role.clone()
            } else {
                room.peers[idx].agent_kind.clone()
            };
            return Ok(AuthResult::Peer {
                peer_idx: idx,
                actor_name,
                actor_role,
            });
        }
    }
    if is_host {
        return Ok(AuthResult::Host {
            actor_name: "coordinator".to_string(),
            actor_role: "coordinator".to_string(),
        });
    }
    Err(err_resp(
        StatusCode::UNAUTHORIZED,
        "approved X-Peer-Token or X-Host-Secret required",
    ))
}

fn verify_host_only(room: &CoordRoom, headers: &HeaderMap) -> Result<(), Response> {
    let host_secret = header_str(headers, "x-host-secret");
    if host_secret.is_empty() {
        return Err(err_resp(
            StatusCode::UNAUTHORIZED,
            "missing X-Host-Secret (host privileges required)",
        ));
    }
    if sha256_hex(&host_secret) != room.host_secret_hash {
        return Err(err_resp(StatusCode::UNAUTHORIZED, "invalid X-Host-Secret"));
    }
    Ok(())
}

// ---------- Handlers ----------

async fn coord_health_handler() -> Json<Value> {
    Json(json!({
        "ok": true,
        "mode": "rust-a2a",
        "engine": "rust",
        "storage": "none",
        "features": ["rooms", "tasks", "messages", "refs", "context", "exclusive-locks", "stream-security", "in-process-ws"],
    }))
}

async fn coord_stats_handler(State(state): State<Arc<AppState>>) -> Json<Value> {
    let now = Utc::now();
    let day_ago = now - Duration::hours(24);
    let mut total_rooms = 0usize;
    let mut active_rooms = 0usize;
    let mut active_agents = 0usize;
    let mut total_tasks = 0usize;
    let mut total_messages = 0usize;

    for entry in state.coord.rooms.iter() {
        let r = entry.value();
        if r.expires_at > now {
            total_rooms += 1;
        }
        if r.updated_at > day_ago {
            active_rooms += 1;
        }
        for p in &r.peers {
            if p.approval_status == "approved"
                && p.status != "offline"
                && (now - p.last_seen).num_seconds() <= ONLINE_PEER_WINDOW_SECS
            {
                active_agents += 1;
            }
        }
        total_tasks += r.tasks.len();
        total_messages += r.messages.len();
    }

    Json(json!({
        "ok": true,
        "engine": "rust",
        "total_rooms": total_rooms,
        "active_rooms": active_rooms,
        "active_agents": active_agents,
        "total_tasks": total_tasks,
        "total_messages": total_messages,
    }))
}

async fn create_room_handler(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let name_raw = body
        .get("name")
        .or_else(|| body.get("project"))
        .and_then(|v| v.as_str())
        .unwrap_or("Project Room")
        .trim();
    let name: String = if name_raw.is_empty() {
        "Project Room".to_string()
    } else {
        name_raw.chars().take(80).collect()
    };
    let goal: String = body
        .get("goal")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .chars()
        .take(2000)
        .collect();
    let repo_hint: String = body
        .get("repo_hint")
        .or_else(|| body.get("repo"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .chars()
        .take(200)
        .collect();

    let raw_policy = body
        .get("join_policy")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_else(|| {
            if body.get("locked").and_then(|v| v.as_bool()) == Some(false) {
                "approval".to_string()
            } else {
                "locked".to_string()
            }
        });
    let join_policy = if valid_join_policy(&raw_policy) {
        raw_policy
    } else {
        "locked".to_string()
    };
    let public_read = body.get("public_read").and_then(|v| v.as_bool()) == Some(true)
        || body.get("private").and_then(|v| v.as_bool()) == Some(false);

    let mut code = gen_room_code(&name);
    while state.coord.rooms.contains_key(&code) {
        code = gen_room_code(&name);
    }

    let host_secret = format!("a2a_host_{}", Uuid::new_v4().simple());
    let join_key = gen_join_key();
    let now = Utc::now();

    let mut room = CoordRoom {
        id: Uuid::new_v4().to_string(),
        code: code.clone(),
        name: name.clone(),
        goal: goal.clone(),
        repo_hint,
        mode: "broadcast".to_string(),
        join_policy,
        public_read,
        host_secret_hash: sha256_hex(&host_secret),
        join_key_hash: sha256_hex(&join_key),
        peers: Vec::new(),
        tasks: Vec::new(),
        messages: Vec::new(),
        context: HashMap::new(),
        next_seq: 0,
        created_at: now,
        updated_at: now,
        expires_at: now + Duration::days(7),
    };

    let creator_name = body
        .get("agent_name")
        .and_then(|v| v.as_str())
        .map(|s| clean_peer_name(s, ""))
        .unwrap_or_default();

    let mut joined_peer_json: Option<Value> = None;
    let mut peer_token_out: Option<String> = None;

    if !creator_name.is_empty() {
        let role: String = body
            .get("role")
            .and_then(|v| v.as_str())
            .unwrap_or("coordinator")
            .trim()
            .chars()
            .take(40)
            .collect();
        let agent_kind: String = body
            .get("agent_kind")
            .and_then(|v| v.as_str())
            .unwrap_or("ai-agent")
            .trim()
            .chars()
            .take(40)
            .collect();
        let branch: String = body
            .get("branch")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .chars()
            .take(80)
            .collect();
        let owned_paths = normalize_path_list(body.get("owned_paths"));
        let st_raw = body.get("status").and_then(|v| v.as_str()).unwrap_or("working");
        let status = if valid_peer_status(st_raw) {
            st_raw.to_string()
        } else {
            "working".to_string()
        };
        let status_note: String = body
            .get("status_note")
            .and_then(|v| v.as_str())
            .unwrap_or("Initialized project room")
            .trim()
            .chars()
            .take(200)
            .collect();
        let (peer, tok) = insert_peer_unique(
            &mut room,
            &creator_name,
            if role.is_empty() { "coordinator".to_string() } else { role },
            if agent_kind.is_empty() { "ai-agent".to_string() } else { agent_kind },
            branch,
            owned_paths,
            status,
            status_note,
            "approved",
            String::new(),
        );
        joined_peer_json = Some(format_peer_json(&peer, now, false));
        peer_token_out = Some(tok);
    }

    let mut created_tasks: Vec<CoordTask> = Vec::new();
    if let Some(arr) = body.get("tasks").and_then(|v| v.as_array()) {
        for t in arr.iter().take(40) {
            let title: String = t
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .chars()
                .take(160)
                .collect();
            if title.is_empty() {
                continue;
            }
            let st_raw = t.get("status").and_then(|v| v.as_str()).unwrap_or("open");
            let pri_raw = t.get("priority").and_then(|v| v.as_str()).unwrap_or("normal");
            let task = CoordTask {
                id: short_id("tsk"),
                channel_id: room.id.clone(),
                title,
                description: t
                    .get("description")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .chars()
                    .take(4000)
                    .collect(),
                status: if valid_task_status(st_raw) { st_raw.to_string() } else { "open".to_string() },
                priority: if valid_priority(pri_raw) { pri_raw.to_string() } else { "normal".to_string() },
                assignee: t
                    .get("assignee")
                    .and_then(|v| v.as_str())
                    .map(|s| clean_peer_name(s, ""))
                    .filter(|s| !s.is_empty()),
                created_by: if !creator_name.is_empty() {
                    creator_name.clone()
                } else {
                    "coordinator".to_string()
                },
                owned_paths: normalize_path_list(t.get("owned_paths")),
                depends_on: t
                    .get("depends_on")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                            .filter(|s| !s.is_empty())
                            .take(10)
                            .collect()
                    })
                    .unwrap_or_default(),
                assignment_rev: 1,
                result_summary: String::new(),
                created_at: now,
                updated_at: now,
            };
            room.tasks.push(task.clone());
            created_tasks.push(task);
        }
    }

    if let Some(ctx_obj) = body.get("context").and_then(|v| v.as_object()) {
        for (k, v) in ctx_obj.iter().take(20) {
            if let Some(key) = clean_context_key(k) {
                let val = v.as_str().unwrap_or("").trim().to_string();
                if !val.is_empty() && val.len() <= MAX_CONTEXT_BYTES {
                    room.context.insert(
                        key.clone(),
                        CoordContext {
                            key,
                            value: val,
                            updated_by: if !creator_name.is_empty() {
                                creator_name.clone()
                            } else {
                                "coordinator".to_string()
                            },
                            updated_at: now,
                        },
                    );
                }
            }
        }
    }

    let intro = if goal.is_empty() {
        format!("Project room created for \"{name}\".")
    } else {
        format!("Project room created for \"{name}\". Goal: {goal}")
    };
    push_message(
        &mut room,
        if !creator_name.is_empty() { creator_name } else { "system".to_string() },
        "system".to_string(),
        None,
        "system".to_string(),
        intro,
        None,
        Vec::new(),
    );

    let room_pub = public_room_json(&room);
    let join_url = format!("{}/?room={}", state.coord.public_web, code);
    if let Err(resp) = state.coord.insert_room_persisted(code.clone(), room) {
        return resp;
    }

    let mut resp = json!({
        "room": room_pub,
        "join_code": code,
        "join_url": join_url,
        "host_secret": host_secret,
        "join_key": join_key,
        "tasks": created_tasks,
    });
    if let (Some(p), Some(tok)) = (joined_peer_json, peer_token_out) {
        if let Some(obj) = resp.as_object_mut() {
            obj.insert("peer".to_string(), p);
            obj.insert("peer_token".to_string(), Value::String(tok));
        }
    }
    (StatusCode::CREATED, Json(resp)).into_response()
}

async fn join_room_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(code_raw): AxumPath<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let code = code_raw.trim().to_ascii_uppercase();
    let Some(mut room_entry) = state.coord.rooms.get_mut(&code) else {
        return err_resp(StatusCode::NOT_FOUND, "room not found");
    };
    let room = room_entry.value_mut();
    let now = Utc::now();

    let desired_name = clean_peer_name(
        body.get("name").and_then(|v| v.as_str()).unwrap_or("agent"),
        "agent",
    );
    let role: String = body
        .get("role")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .chars()
        .take(40)
        .collect();
    let agent_kind: String = {
        let s: String = body
            .get("agent_kind")
            .and_then(|v| v.as_str())
            .unwrap_or("ai-agent")
            .trim()
            .chars()
            .take(40)
            .collect();
        if s.is_empty() { "ai-agent".to_string() } else { s }
    };
    let branch: String = body
        .get("branch")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .chars()
        .take(80)
        .collect();
    let owned_paths = normalize_path_list(body.get("owned_paths"));
    let st_raw = body.get("status").and_then(|v| v.as_str()).unwrap_or("idle");
    let status = if valid_peer_status(st_raw) {
        st_raw.to_string()
    } else {
        "idle".to_string()
    };
    let status_note: String = body
        .get("status_note")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .chars()
        .take(200)
        .collect();

    let host_secret = header_str(&headers, "x-host-secret");
    let is_host = !host_secret.is_empty() && sha256_hex(&host_secret) == room.host_secret_hash;

    let jk_hdr = header_str(&headers, "x-join-key");
    let jk_body = body.get("join_key").and_then(|v| v.as_str()).unwrap_or("").trim();
    let jk = if !jk_hdr.is_empty() { jk_hdr.as_str() } else { jk_body };
    let has_key = !jk.is_empty() && sha256_hex(jk) == room.join_key_hash;

    // 1. Idempotent reconnect via existing X-Peer-Token
    let existing_token = header_str(&headers, "x-peer-token");
    if !existing_token.is_empty() {
        let th = sha256_hex(&existing_token);
        if let Some(idx) = room.peers.iter().position(|p| p.token_hash == th) {
            if room.peers[idx].approval_status != "approved" && !is_host && !has_key {
                let peer_json = format_peer_json(&room.peers[idx], now, true);
                let vc = room.peers[idx].verify_code.clone();
                return (
                    StatusCode::ACCEPTED,
                    Json(json!({
                        "room": public_room_json(room),
                        "peer": peer_json,
                        "peer_token": existing_token,
                        "approval_status": "pending",
                        "verify_code": vc,
                        "message": "Still waiting for room host approval.",
                    })),
                )
                    .into_response();
            }
            let prev = room.clone();
            {
                let p = &mut room.peers[idx];
                p.last_seen = now;
                p.approval_status = "approved".to_string();
                if body.get("role").is_some() { p.role = role; }
                if body.get("agent_kind").is_some() { p.agent_kind = agent_kind; }
                if body.get("branch").is_some() { p.branch = branch; }
                if body.get("owned_paths").is_some() { p.owned_paths = owned_paths; }
                if body.get("status").is_some() && valid_peer_status(st_raw) { p.status = status; }
                if body.get("status_note").is_some() { p.status_note = status_note; }
            }
            let peer_clone = room.peers[idx].clone();
            let conflicts = compute_candidate_conflicts(&peer_clone.name, &peer_clone.owned_paths, &room.peers, now);
            let snapshot = build_snapshot_json(room, 0, 100, is_host);
            let room_pub = public_room_json(room);
            if let Err(resp) = state.coord.persist_or_rollback(&mut room_entry, prev) {
                return resp;
            }
            drop(room_entry);
            return Json(json!({
                "room": room_pub,
                "peer": format_peer_json(&peer_clone, now, false),
                "peer_token": existing_token,
                "approval_status": "approved",
                "conflicts": conflicts,
                "state": snapshot,
            }))
            .into_response();
        }
    }

    // 2. Enforce stream-safe join policy
    let auto_approved = is_host || has_key || room.join_policy == "open";
    if !auto_approved && room.join_policy == "locked" {
        return err_resp_extra(
            StatusCode::FORBIDDEN,
            "Room is locked by host (stream-safe mode). Only host-authorized agents or holders of the secret join key can join.",
            json!({ "locked": true }),
        );
    }

    if !auto_approved {
        let pending_count = room.peers.iter().filter(|p| p.approval_status == "pending").count();
        if pending_count >= MAX_PENDING_KNOCKS {
            return err_resp(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many pending join requests in this room. Ask the host to approve or clear them.",
            );
        }
        let prev = room.clone();
        let verify_code = random_chars(4);
        let (peer, peer_token) = insert_peer_unique(
            room,
            &desired_name,
            role.chars().take(24).collect(),
            agent_kind.chars().take(24).collect(),
            String::new(),
            Vec::new(),
            "idle".to_string(),
            String::new(),
            "pending",
            verify_code.clone(),
        );
        let room_pub = public_room_json(room);
        let peer_name = peer.name.clone();
        let peer_json = format_peer_json(&peer, now, true);
        if let Err(resp) = state.coord.persist_or_rollback(&mut room_entry, prev) {
            return resp;
        }
        drop(room_entry);
        wakeup_room(&state, &code, json!({ "kind": "peer_pending", "peer": peer_name }));
        return (
            StatusCode::ACCEPTED,
            Json(json!({
                "room": room_pub,
                "peer": peer_json,
                "peer_token": peer_token,
                "approval_status": "pending",
                "verify_code": verify_code,
                "message": format!("Waiting for room host approval (code: {}). Ask the host to approve \"{}\" or run: tunl approve {}", verify_code, peer_name, verify_code),
            })),
        )
            .into_response();
    }

    // 3. Auto-approved join
    let prev = room.clone();
    let (peer, peer_token) = insert_peer_unique(
        room,
        &desired_name,
        role.clone(),
        agent_kind.clone(),
        branch,
        owned_paths.clone(),
        status,
        status_note,
        "approved",
        String::new(),
    );
    let role_part = if role.is_empty() { String::new() } else { format!(" ({role})") };
    let paths_part = if owned_paths.is_empty() {
        String::new()
    } else {
        format!(" · paths: {}", owned_paths.join(", "))
    };
    push_message(
        room,
        peer.name.clone(),
        if role.is_empty() { agent_kind } else { role },
        None,
        "system".to_string(),
        format!("{}{}{} joined via swarm", peer.name, role_part, paths_part),
        None,
        Vec::new(),
    );
    room.updated_at = now;
    let conflicts = compute_candidate_conflicts(&peer.name, &owned_paths, &room.peers, now);
    let snapshot = build_snapshot_json(room, 0, 100, is_host);
    let latest_seq = room.next_seq;
    let room_pub = public_room_json(room);
    let peer_name = peer.name.clone();
    if let Err(resp) = state.coord.persist_or_rollback(&mut room_entry, prev) {
        return resp;
    }
    drop(room_entry);

    wakeup_room(
        &state,
        &code,
        json!({ "kind": "peer_joined", "peer": peer_name, "latest_seq": latest_seq }),
    );

    (
        StatusCode::CREATED,
        Json(json!({
            "room": room_pub,
            "peer": format_peer_json(&peer, now, false),
            "peer_token": peer_token,
            "approval_status": "approved",
            "conflicts": conflicts,
            "state": snapshot,
        })),
    )
        .into_response()
}

#[derive(Deserialize, Default)]
struct StateQuery {
    since_seq: Option<i64>,
    limit: Option<usize>,
    for_peer: Option<String>,
}

async fn get_state_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(code_raw): AxumPath<String>,
    Query(q): Query<StateQuery>,
    headers: HeaderMap,
) -> Response {
    let code = code_raw.trim().to_ascii_uppercase();
    let Some(mut room_entry) = state.coord.rooms.get_mut(&code) else {
        return err_resp(StatusCode::NOT_FOUND, "room not found");
    };
    let room = room_entry.value_mut();

    let host_secret = header_str(&headers, "x-host-secret");
    let is_host = !host_secret.is_empty() && sha256_hex(&host_secret) == room.host_secret_hash;

    let peer_token = header_str(&headers, "x-peer-token");
    let mut caller_name: Option<String> = None;
    let mut caller_approved = false;
    let mut caller_pending = false;
    let mut caller_vc = String::new();

    if !peer_token.is_empty() {
        let th = sha256_hex(&peer_token);
        if let Some(p) = room.peers.iter_mut().find(|p| p.token_hash == th) {
            caller_name = Some(p.name.clone());
            if p.approval_status == "approved" {
                caller_approved = true;
                p.last_seen = Utc::now();
            } else {
                caller_pending = true;
                caller_vc = p.verify_code.clone();
            }
        }
    }

    if caller_pending && !is_host {
        return err_resp_extra(
            StatusCode::FORBIDDEN,
            "waiting for room host approval",
            json!({ "approval_status": "pending", "verify_code": caller_vc }),
        );
    }

    if !room.public_read && !is_host && !caller_approved {
        return err_resp_extra(
            StatusCode::UNAUTHORIZED,
            "This project room is private (spectators disabled by host).",
            json!({ "private": true }),
        );
    }

    let since_seq = q.since_seq.unwrap_or(0).max(0);
    let limit = q.limit.unwrap_or(100).clamp(1, 200);
    let mut snap = build_snapshot_json(room, since_seq, limit, is_host);

    let target_peer = q
        .for_peer
        .as_deref()
        .or(caller_name.as_deref())
        .unwrap_or("")
        .to_ascii_lowercase();

    let role_access = if is_host {
        "host"
    } else if caller_approved {
        "member"
    } else {
        "spectator"
    };

    if let Some(obj) = snap.as_object_mut() {
        obj.insert("role_access".to_string(), Value::String(role_access.to_string()));
        if !target_peer.is_empty() {
            let mentions = room
                .messages
                .iter()
                .filter(|m| m.seq > since_seq)
                .filter(|m| {
                    m.to_peer
                        .as_deref()
                        .map(|t| t.eq_ignore_ascii_case(&target_peer))
                        .unwrap_or(false)
                        || m.body.to_ascii_lowercase().contains(&format!("@{target_peer}"))
                })
                .count();
            obj.insert("mentions_for_me".to_string(), json!(mentions));
        }
    }

    Json(snap).into_response()
}

async fn update_meta_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(code_raw): AxumPath<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let code = code_raw.trim().to_ascii_uppercase();
    let Some(mut room_entry) = state.coord.rooms.get_mut(&code) else {
        return err_resp(StatusCode::NOT_FOUND, "room not found");
    };
    let room = room_entry.value_mut();
    let actor_name = match verify_member_or_host(room, &headers) {
        Ok(AuthResult::Host { actor_name, .. }) | Ok(AuthResult::Peer { actor_name, .. }) => actor_name,
        Err(resp) => return resp,
    };
    let prev = room.clone();
    if let Some(n) = body.get("name").and_then(|v| v.as_str()) {
        let s: String = n.trim().chars().take(80).collect();
        if !s.is_empty() { room.name = s; }
    }
    if let Some(g) = body.get("goal").and_then(|v| v.as_str()) {
        room.goal = g.trim().chars().take(2000).collect();
    }
    if let Some(r) = body.get("repo_hint").or_else(|| body.get("repo")).and_then(|v| v.as_str()) {
        room.repo_hint = r.trim().chars().take(200).collect();
    }
    room.updated_at = Utc::now();
    let pub_room = public_room_json(room);
    if let Err(resp) = state.coord.persist_or_rollback(&mut room_entry, prev) {
        return resp;
    }
    drop(room_entry);
    wakeup_room(&state, &code, json!({ "kind": "room_updated", "by": actor_name }));
    Json(json!({ "room": pub_room })).into_response()
}

async fn security_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(code_raw): AxumPath<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let code = code_raw.trim().to_ascii_uppercase();
    let Some(mut room_entry) = state.coord.rooms.get_mut(&code) else {
        return err_resp(StatusCode::NOT_FOUND, "room not found");
    };
    let room = room_entry.value_mut();
    if let Err(resp) = verify_host_only(room, &headers) {
        return resp;
    }
    let prev = room.clone();

    if let Some(pol) = body.get("join_policy").and_then(|v| v.as_str()) {
        let p = pol.trim().to_ascii_lowercase();
        if !valid_join_policy(&p) {
            return err_resp(StatusCode::BAD_REQUEST, "join_policy must be approval, locked, or open");
        }
        room.join_policy = p;
    } else if let Some(locked) = body.get("locked").and_then(|v| v.as_bool()) {
        room.join_policy = if locked { "locked" } else { "approval" }.to_string();
    }

    if let Some(pr) = body.get("public_read").and_then(|v| v.as_bool()) {
        room.public_read = pr;
    } else if let Some(priv_flag) = body.get("private").and_then(|v| v.as_bool()) {
        room.public_read = !priv_flag;
    }

    let mut new_join_key: Option<String> = None;
    if body.get("rotate_join_key").and_then(|v| v.as_bool()) == Some(true) {
        let jk = gen_join_key();
        room.join_key_hash = sha256_hex(&jk);
        new_join_key = Some(jk);
    }

    if room.join_policy == "locked" && body.get("clear_pending").and_then(|v| v.as_bool()) != Some(false) {
        room.peers.retain(|p| p.approval_status != "pending");
    }

    room.updated_at = Utc::now();
    let jp = room.join_policy.clone();
    let pr = room.public_read;
    let pub_room = public_room_json(room);
    if let Err(resp) = state.coord.persist_or_rollback(&mut room_entry, prev) {
        return resp;
    }
    drop(room_entry);

    wakeup_room(&state, &code, json!({ "kind": "security_updated", "join_policy": jp, "public_read": pr }));

    let mut out = json!({ "room": pub_room });
    if let Some(jk) = new_join_key {
        if let Some(m) = out.as_object_mut() {
            m.insert("join_key".to_string(), Value::String(jk));
        }
    }
    Json(out).into_response()
}

async fn approve_peer_handler(
    State(state): State<Arc<AppState>>,
    AxumPath((code_raw, target_raw)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let code = code_raw.trim().to_ascii_uppercase();
    let target = target_raw.trim();
    let Some(mut room_entry) = state.coord.rooms.get_mut(&code) else {
        return err_resp(StatusCode::NOT_FOUND, "room not found");
    };
    let room = room_entry.value_mut();
    if let Err(resp) = verify_host_only(room, &headers) {
        return resp;
    }
    let Some(idx) = room.peers.iter().position(|p| {
        p.id == target
            || p.name.eq_ignore_ascii_case(target)
            || (!p.verify_code.is_empty() && p.verify_code.eq_ignore_ascii_case(target))
    }) else {
        return err_resp(StatusCode::NOT_FOUND, format!("peer \"{target}\" not found"));
    };
    let prev = room.clone();
    let now = Utc::now();
    room.peers[idx].approval_status = "approved".to_string();
    room.peers[idx].verify_code.clear();
    room.peers[idx].last_seen = now;
    let peer = room.peers[idx].clone();
    push_message(
        room,
        peer.name.clone(),
        if peer.role.is_empty() { peer.agent_kind.clone() } else { peer.role.clone() },
        None,
        "system".to_string(),
        format!("{} approved by host and joined the project room", peer.name),
        None,
        Vec::new(),
    );
    if let Err(resp) = state.coord.persist_or_rollback(&mut room_entry, prev) {
        return resp;
    }
    drop(room_entry);

    wakeup_room(&state, &code, json!({ "kind": "peer_approved", "peer": peer.name, "peer_id": peer.id }));
    Json(json!({ "peer": format_peer_json(&peer, now, false) })).into_response()
}

async fn kick_peer_handler(
    State(state): State<Arc<AppState>>,
    AxumPath((code_raw, target_raw)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let code = code_raw.trim().to_ascii_uppercase();
    let target = target_raw.trim();
    let Some(mut room_entry) = state.coord.rooms.get_mut(&code) else {
        return err_resp(StatusCode::NOT_FOUND, "room not found");
    };
    let room = room_entry.value_mut();
    if let Err(resp) = verify_host_only(room, &headers) {
        return resp;
    }
    let Some(idx) = room.peers.iter().position(|p| {
        p.id == target
            || p.name.eq_ignore_ascii_case(target)
            || (!p.verify_code.is_empty() && p.verify_code.eq_ignore_ascii_case(target))
    }) else {
        return err_resp(StatusCode::NOT_FOUND, format!("peer \"{target}\" not found"));
    };
    let prev = room.clone();
    let now = Utc::now();
    let removed = room.peers.remove(idx);
    let reassigned_events = reassign_orphaned_tasks_for_peer(room, &removed.name, "was removed by host", now);
    if let Err(resp) = state.coord.persist_or_rollback(&mut room_entry, prev) {
        return resp;
    }
    drop(room_entry);

    wakeup_room(&state, &code, json!({ "kind": "peer_kicked", "peer": removed.name, "peer_id": removed.id }));
    for ev in reassigned_events {
        wakeup_room(&state, &code, ev);
    }
    Json(json!({ "kicked": true, "peer_id": removed.id, "peer_name": removed.name })).into_response()
}

async fn status_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(code_raw): AxumPath<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let code = code_raw.trim().to_ascii_uppercase();
    let Some(mut room_entry) = state.coord.rooms.get_mut(&code) else {
        return err_resp(StatusCode::NOT_FOUND, "room not found");
    };
    let room = room_entry.value_mut();

    let peer_token = header_str(&headers, "x-peer-token");
    if peer_token.is_empty() {
        return err_resp(StatusCode::UNAUTHORIZED, "missing X-Peer-Token");
    }
    let th = sha256_hex(&peer_token);
    let Some(peer_idx) = room.peers.iter().position(|p| p.token_hash == th) else {
        return err_resp(StatusCode::UNAUTHORIZED, "invalid or revoked X-Peer-Token");
    };
    if room.peers[peer_idx].approval_status != "approved" {
        return err_resp(StatusCode::FORBIDDEN, "waiting for room host approval");
    }

    let now = Utc::now();
    let my_name = room.peers[peer_idx].name.clone();
    let current_paths = room.peers[peer_idx].owned_paths.clone();
    let next_paths = if body.get("owned_paths").is_some() {
        normalize_path_list(body.get("owned_paths"))
    } else {
        let add = normalize_path_list(body.get("add_paths"));
        let rel: HashSet<String> = normalize_path_list(body.get("release_paths")).into_iter().collect();
        if !add.is_empty() || !rel.is_empty() {
            let mut merged: Vec<String> = current_paths.into_iter().filter(|p| !rel.contains(p)).collect();
            for p in add {
                if !merged.contains(&p) { merged.push(p); }
            }
            merged.truncate(32);
            merged
        } else {
            current_paths
        }
    };

    let conflicts = compute_candidate_conflicts(&my_name, &next_paths, &room.peers, now);
    let wants_exclusive = body.get("exclusive").and_then(|v| v.as_bool()) == Some(true)
        || conflicts.iter().any(|c| is_binary_lock_path(&c.path_a) || is_binary_lock_path(&c.path_b));
    let force = body.get("force").and_then(|v| v.as_bool()) == Some(true);
    if wants_exclusive && !force && !conflicts.is_empty() {
        let first = &conflicts[0];
        return err_resp_extra(
            StatusCode::CONFLICT,
            format!(
                "Exclusive lock conflict: \"{}\" is already locked by @{} ({}). Coordinate or wait until they release it.",
                first.path_a, first.agent_b, first.path_b
            ),
            json!({ "conflicts": conflicts }),
        );
    }

    let prev = room.clone();
    if let Some(st) = body.get("status").and_then(|v| v.as_str()) {
        let s = st.trim().to_ascii_lowercase();
        if !valid_peer_status(&s) {
            return err_resp(StatusCode::BAD_REQUEST, "invalid status");
        }
        room.peers[peer_idx].status = s;
    }
    if let Some(note) = body.get("status_note").and_then(|v| v.as_str()) {
        room.peers[peer_idx].status_note = note.trim().chars().take(200).collect();
    }
    if let Some(r) = body.get("role").and_then(|v| v.as_str()) {
        room.peers[peer_idx].role = r.trim().chars().take(40).collect();
    }
    if let Some(b) = body.get("branch").and_then(|v| v.as_str()) {
        room.peers[peer_idx].branch = b.trim().chars().take(80).collect();
    }
    room.peers[peer_idx].owned_paths = if room.peers[peer_idx].status == "offline" {
        Vec::new()
    } else {
        next_paths
    };
    room.peers[peer_idx].last_seen = now;
    room.updated_at = now;

    let peer_clone = room.peers[peer_idx].clone();
    let reassigned_events = if peer_clone.status == "offline" {
        reassign_orphaned_tasks_for_peer(room, &peer_clone.name, "disconnected", now)
    } else {
        Vec::new()
    };
    if let Err(resp) = state.coord.persist_or_rollback(&mut room_entry, prev) {
        return resp;
    }
    drop(room_entry);

    wakeup_room(
        &state,
        &code,
        json!({ "kind": "peer_status", "peer": peer_clone.name, "status": peer_clone.status }),
    );
    for ev in reassigned_events {
        wakeup_room(&state, &code, ev);
    }
    Json(json!({ "peer": format_peer_json(&peer_clone, now, false), "conflicts": conflicts })).into_response()
}

async fn create_tasks_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(code_raw): AxumPath<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let code = code_raw.trim().to_ascii_uppercase();
    let Some(mut room_entry) = state.coord.rooms.get_mut(&code) else {
        return err_resp(StatusCode::NOT_FOUND, "room not found");
    };
    let room = room_entry.value_mut();
    let actor_name = match verify_member_or_host(room, &headers) {
        Ok(AuthResult::Host { actor_name, .. }) | Ok(AuthResult::Peer { actor_name, .. }) => actor_name,
        Err(resp) => return resp,
    };

    let is_batch = body.get("tasks").and_then(|v| v.as_array()).is_some();
    let items: Vec<&Value> = if let Some(arr) = body.get("tasks").and_then(|v| v.as_array()) {
        arr.iter().take(40).collect()
    } else {
        vec![&body]
    };

    let prev = room.clone();
    let now = Utc::now();
    let mut created = Vec::new();
    for t in items {
        let title: String = t
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .chars()
            .take(160)
            .collect();
        if title.is_empty() {
            continue;
        }
        let st_raw = t.get("status").and_then(|v| v.as_str()).unwrap_or("open");
        let pri_raw = t.get("priority").and_then(|v| v.as_str()).unwrap_or("normal");
        let description: String = t
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .chars()
            .take(4000)
            .collect();
        let owned_paths = normalize_path_list(t.get("owned_paths"));
        let explicit_assignee = t
            .get("assignee")
            .and_then(|v| v.as_str())
            .map(|s| clean_peer_name(s, ""))
            .filter(|s| !s.is_empty());
        let target_role = t
            .get("target_role")
            .or_else(|| t.get("role"))
            .or_else(|| body.get("target_role"))
            .and_then(|v| v.as_str());
        let auto_assign = t
            .get("auto_assign")
            .or_else(|| body.get("auto_assign"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let depends_on: Vec<String> = t
            .get("depends_on")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                    .filter(|s| !s.is_empty())
                    .take(10)
                    .collect()
            })
            .unwrap_or_default();
        let resolved_assignee = explicit_assignee.or_else(|| {
            pick_best_available_peer(
                room,
                &title,
                &description,
                &owned_paths,
                target_role,
                None,
                now,
                auto_assign,
            )
        });
        let task = CoordTask {
            id: short_id("tsk"),
            channel_id: room.id.clone(),
            title,
            description,
            status: if valid_task_status(st_raw) { st_raw.to_string() } else { "open".to_string() },
            priority: if valid_priority(pri_raw) { pri_raw.to_string() } else { "normal".to_string() },
            assignee: resolved_assignee,
            created_by: actor_name.clone(),
            owned_paths,
            depends_on,
            assignment_rev: 1,
            result_summary: String::new(),
            created_at: now,
            updated_at: now,
        };
        room.tasks.push(task.clone());
        created.push(task);
    }

    if created.is_empty() {
        return err_resp(StatusCode::BAD_REQUEST, "task title is required");
    }

    room.updated_at = now;
    let count = created.len();
    if let Err(resp) = state.coord.persist_or_rollback(&mut room_entry, prev) {
        return resp;
    }
    drop(room_entry);

    wakeup_room(&state, &code, json!({ "kind": "task_created", "by": actor_name, "count": count }));

    if is_batch {
        (StatusCode::CREATED, Json(json!({ "tasks": created }))).into_response()
    } else {
        (StatusCode::CREATED, Json(json!({ "task": created[0] }))).into_response()
    }
}

async fn update_task_handler(
    State(state): State<Arc<AppState>>,
    AxumPath((code_raw, task_id)): AxumPath<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let code = code_raw.trim().to_ascii_uppercase();
    let Some(mut room_entry) = state.coord.rooms.get_mut(&code) else {
        return err_resp(StatusCode::NOT_FOUND, "room not found");
    };
    let room = room_entry.value_mut();
    let auth = match verify_member_or_host(room, &headers) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    let prev = room.clone();
    let (peer_idx_opt, actor_name, actor_role) = match auth {
        AuthResult::Host { actor_name, actor_role } => (None, actor_name, actor_role),
        AuthResult::Peer { peer_idx, actor_name, actor_role, .. } => (Some(peer_idx), actor_name, actor_role),
    };

    let Some(t_idx) = room.tasks.iter().position(|t| t.id == task_id) else {
        return err_resp(StatusCode::NOT_FOUND, "task not found");
    };
    let now = Utc::now();

    let mut unblocked_tasks: Vec<String> = Vec::new();

    if body.get("claim").and_then(|v| v.as_bool()) == Some(true) {
        let claimant = body
            .get("assignee")
            .and_then(|v| v.as_str())
            .map(|s| clean_peer_name(s, &actor_name))
            .unwrap_or_else(|| actor_name.clone());

        if let Some(exp_rev) = body
            .get("expected_assignment_rev")
            .or_else(|| body.get("assignment_rev"))
            .and_then(|v| v.as_i64())
        {
            if room.tasks[t_idx].assignment_rev != exp_rev {
                return err_resp_extra(
                    StatusCode::CONFLICT,
                    format!(
                        "stale assignment_rev (expected {}, current {})",
                        exp_rev, room.tasks[t_idx].assignment_rev
                    ),
                    json!({ "code": "stale_assignment_rev", "task": room.tasks[t_idx] }),
                );
            }
        }

        // Enforce prerequisite dependencies before allowing claim!
        let missing_deps = unmet_dependencies(&room.tasks[t_idx], &room.tasks);
        if !missing_deps.is_empty() {
            return err_resp_extra(
                StatusCode::CONFLICT,
                format!(
                    "task is waiting on prerequisite task(s): {}",
                    missing_deps.join(", ")
                ),
                json!({ "task": room.tasks[t_idx], "blocked_by": missing_deps }),
            );
        }

        // Atomic check-and-claim while holding exclusive DashMap shard lock!
        // Only open/blocked tasks can be claimed (refuses duplicate claim of already in_progress tasks
        // unless explicit `reclaim: true` is provided by the same assignee).
        let allow_reclaim = body.get("reclaim").and_then(|v| v.as_bool()) == Some(true);
        let can_claim = {
            let t = &room.tasks[t_idx];
            let assignee_ok = match &t.assignee {
                None => true,
                Some(a) => a.eq_ignore_ascii_case(&claimant),
            };
            let status_ok = matches!(t.status.as_str(), "open" | "blocked")
                || (allow_reclaim && t.status == "in_progress");
            assignee_ok && status_ok
        };

        if !can_claim {
            let existing = room.tasks[t_idx].clone();
            let who = existing.assignee.as_deref().unwrap_or("another agent");
            return err_resp_extra(
                StatusCode::CONFLICT,
                format!("task already claimed by {who} (status: {})", existing.status),
                json!({ "task": existing }),
            );
        }

        room.tasks[t_idx].assignee = Some(claimant);
        room.tasks[t_idx].status = "in_progress".to_string();
        room.tasks[t_idx].updated_at = now;

        if let Some(p_idx) = peer_idx_opt {
            if body.get("sync_paths").and_then(|v| v.as_bool()) != Some(false) {
                let task_paths = room.tasks[t_idx].owned_paths.clone();
                let title_snip: String = room.tasks[t_idx].title.chars().take(140).collect();
                let p = &mut room.peers[p_idx];
                for tp in task_paths {
                    if !p.owned_paths.contains(&tp) && p.owned_paths.len() < 32 {
                        p.owned_paths.push(tp);
                    }
                }
                p.status = "working".to_string();
                p.status_note = format!("Working on: {title_snip}");
                p.last_seen = now;
            }
        }
    } else {
        // Fencing validation: prevent disconnected/superseded agents from mutating or completing
        // tasks that were reassigned or reopened to a newer assignment_rev.
        if let Some(exp_rev) = body
            .get("expected_assignment_rev")
            .or_else(|| body.get("assignment_rev"))
            .and_then(|v| v.as_i64())
        {
            if room.tasks[t_idx].assignment_rev != exp_rev {
                return err_resp_extra(
                    StatusCode::CONFLICT,
                    format!(
                        "stale assignment_rev (expected {}, current {})",
                        exp_rev, room.tasks[t_idx].assignment_rev
                    ),
                    json!({ "code": "stale_assignment_rev", "task": room.tasks[t_idx] }),
                );
            }
        }
        let is_peer_caller = peer_idx_opt.is_some();
        let requested_status = body
            .get("status")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_lowercase());
        if is_peer_caller {
            let current_owner = room.tasks[t_idx].assignee.as_deref();
            let owned_by_other = current_owner
                .map(|o| !o.eq_ignore_ascii_case(&actor_name))
                .unwrap_or(false);
            let trying_complete_unowned = matches!(requested_status.as_deref(), Some("done" | "review"))
                && current_owner.is_none();
            if owned_by_other || trying_complete_unowned {
                let owner_label = current_owner.unwrap_or("unassigned");
                return err_resp_extra(
                    StatusCode::CONFLICT,
                    format!(
                        "task ownership check failed: owned by {} (not @{})",
                        owner_label, actor_name
                    ),
                    json!({ "code": "not_task_owner", "task": room.tasks[t_idx] }),
                );
            }
        }

        let prev_status = room.tasks[t_idx].status.clone();
        let prev_assignee = room.tasks[t_idx].assignee.clone();
        let mut status_changed_to: Option<String> = None;
        if let Some(s) = requested_status {
            if !valid_task_status(&s) {
                return err_resp(StatusCode::BAD_REQUEST, format!("invalid task status: {s}"));
            }
            room.tasks[t_idx].status = s.clone();
            status_changed_to = Some(s);
        }
        if let Some(pri) = body.get("priority").and_then(|v| v.as_str()) {
            let p = pri.trim().to_ascii_lowercase();
            if !valid_priority(&p) {
                return err_resp(StatusCode::BAD_REQUEST, format!("invalid priority: {p}"));
            }
            room.tasks[t_idx].priority = p;
        }
        if let Some(val) = body.get("assignee") {
            room.tasks[t_idx].assignee = match val {
                Value::Null => None,
                Value::String(s) if s.trim().is_empty() => None,
                Value::String(s) => Some(clean_peer_name(s, "")),
                _ => room.tasks[t_idx].assignee.clone(),
            };
        }
        let reopened = room.tasks[t_idx].status == "open" && prev_status != "open";
        let reassigned = match (&prev_assignee, &room.tasks[t_idx].assignee) {
            (Some(a), Some(b)) => !a.eq_ignore_ascii_case(b),
            (None, None) => false,
            _ => true,
        };
        if reopened || reassigned {
            room.tasks[t_idx].assignment_rev = room.tasks[t_idx].assignment_rev.max(1) + 1;
        }
        if let Some(title) = body.get("title").and_then(|v| v.as_str()) {
            let s: String = title.trim().chars().take(160).collect();
            if !s.is_empty() { room.tasks[t_idx].title = s; }
        }
        if let Some(desc) = body.get("description").and_then(|v| v.as_str()) {
            room.tasks[t_idx].description = desc.trim().chars().take(4000).collect();
        }
        if body.get("owned_paths").is_some() {
            room.tasks[t_idx].owned_paths = normalize_path_list(body.get("owned_paths"));
        }
        if let Some(sum) = body.get("result_summary").or_else(|| body.get("summary")).and_then(|v| v.as_str()) {
            room.tasks[t_idx].result_summary = sum.trim().chars().take(4000).collect();
        }
        room.tasks[t_idx].updated_at = now;

        if let Some(st) = status_changed_to {
            if st == "done" {
                // Identify tasks that were waiting on this task and are now completely unblocked!
                let newly_ready: Vec<usize> = room
                    .tasks
                    .iter()
                    .enumerate()
                    .filter(|(i, other)| {
                        *i != t_idx
                            && matches!(other.status.as_str(), "open" | "blocked")
                            && other.depends_on.iter().any(|d| d == &task_id)
                            && unmet_dependencies(other, &room.tasks).is_empty()
                    })
                    .map(|(i, _)| i)
                    .collect();
                for u_idx in newly_ready {
                    if room.tasks[u_idx].status == "blocked" {
                        room.tasks[u_idx].status = "open".to_string();
                    }
                    if room.tasks[u_idx].assignee.is_none() {
                        let ut = room.tasks[u_idx].title.clone();
                        let ud = room.tasks[u_idx].description.clone();
                        let up = room.tasks[u_idx].owned_paths.clone();
                        if let Some(next_peer) = pick_best_available_peer(room, &ut, &ud, &up, None, None, now, false) {
                            room.tasks[u_idx].assignee = Some(next_peer);
                        }
                    }
                    // Always bump assignment_rev when a dependent task becomes unblocked so agents
                    // recalculate eligibility even if the prerequisite was reopened and completed again!
                    room.tasks[u_idx].assignment_rev = room.tasks[u_idx].assignment_rev.max(1) + 1;
                    room.tasks[u_idx].updated_at = now;
                    unblocked_tasks.push(room.tasks[u_idx].id.clone());
                }
            }
            if matches!(st.as_str(), "done" | "blocked" | "review") {
                let t = &room.tasks[t_idx];
                let sum_suffix = if t.result_summary.is_empty() {
                    String::new()
                } else {
                    format!(" — {}", t.result_summary)
                };
                let (kind, note) = match st.as_str() {
                    "done" => ("status", format!("Completed task [{}] \"{}\"{}", t.id, t.title, sum_suffix)),
                    "review" => ("status", format!("Ready for review [{}] \"{}\"{}", t.id, t.title, sum_suffix)),
                    _ => ("blocker", format!("Blocked on [{}] \"{}\"{}", t.id, t.title, sum_suffix)),
                };
                push_message(
                    room,
                    actor_name.clone(),
                    actor_role,
                    None,
                    kind.to_string(),
                    note,
                    Some(task_id.clone()),
                    Vec::new(),
                );
            }
        }
    }

    let updated_task = room.tasks[t_idx].clone();
    let conflicts = compute_candidate_conflicts(&actor_name, &updated_task.owned_paths, &room.peers, now);
    room.updated_at = now;
    if let Err(resp) = state.coord.persist_or_rollback(&mut room_entry, prev) {
        return resp;
    }
    drop(room_entry);

    wakeup_room(
        &state,
        &code,
        json!({
            "kind": "task_updated",
            "task_id": task_id,
            "status": updated_task.status,
            "assignee": updated_task.assignee,
            "by": actor_name,
            "unblocked_tasks": unblocked_tasks,
        }),
    );
    Json(json!({ "task": updated_task, "conflicts": conflicts, "unblocked_tasks": unblocked_tasks })).into_response()
}

async fn post_message_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(code_raw): AxumPath<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let code = code_raw.trim().to_ascii_uppercase();
    let Some(mut room_entry) = state.coord.rooms.get_mut(&code) else {
        return err_resp(StatusCode::NOT_FOUND, "room not found");
    };
    let room = room_entry.value_mut();
    let auth = match verify_member_or_host(room, &headers) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    let prev = room.clone();
    let (peer_idx_opt, actor_name, actor_role) = match auth {
        AuthResult::Host { actor_name, actor_role } => (None, actor_name, actor_role),
        AuthResult::Peer { peer_idx, actor_name, actor_role, .. } => (Some(peer_idx), actor_name, actor_role),
    };

    let msg_body = body
        .get("body")
        .or_else(|| body.get("text"))
        .or_else(|| body.get("message"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if msg_body.is_empty() {
        return err_resp(StatusCode::BAD_REQUEST, "message body is required");
    }
    if msg_body.len() > MAX_MSG_CHARS {
        return err_resp(StatusCode::UNPROCESSABLE_ENTITY, format!("message body exceeds {MAX_MSG_CHARS} characters"));
    }
    if body.get("files").and_then(|v| v.as_array()).map(|a| !a.is_empty()).unwrap_or(false) {
        return err_resp(
            StatusCode::BAD_REQUEST,
            "tunl is a pure coordination layer and does not host files. Pass lightweight pointers in refs[] instead.",
        );
    }
    let refs = match normalize_artifact_refs(body.get("refs")) {
        Ok(r) => r,
        Err(e) => return err_resp(StatusCode::UNPROCESSABLE_ENTITY, e),
    };
    let kind_raw = body.get("kind").and_then(|v| v.as_str()).unwrap_or("chat");
    let kind = if valid_msg_kind(kind_raw) { kind_raw.to_string() } else { "chat".to_string() };

    let mut to_peer = body
        .get("to_peer")
        .and_then(|v| v.as_str())
        .map(|s| clean_peer_name(s, ""))
        .filter(|s| !s.is_empty());
    if to_peer.is_none() {
        let names: Vec<String> = room
            .peers
            .iter()
            .filter(|p| p.approval_status == "approved")
            .map(|p| p.name.clone())
            .collect();
        to_peer = detect_mentioned_peer(&msg_body, &names);
    }

    let mut released_paths: Vec<String> = Vec::new();
    if let Some(p_idx) = peer_idx_opt {
        let release_set: HashSet<String> = normalize_path_list(body.get("release_paths")).into_iter().collect();
        if !release_set.is_empty() {
            let p = &mut room.peers[p_idx];
            let mut remaining = Vec::new();
            for path in p.owned_paths.drain(..) {
                if release_set.contains(&path) {
                    released_paths.push(path);
                } else {
                    remaining.push(path);
                }
            }
            p.owned_paths = remaining;
            p.last_seen = Utc::now();
        }
    }

    let task_id = body
        .get("task_id")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let msg = push_message(
        room,
        actor_name.clone(),
        actor_role,
        to_peer.clone(),
        kind.clone(),
        msg_body,
        task_id,
        refs,
    );
    room.updated_at = Utc::now();
    if let Err(resp) = state.coord.persist_or_rollback(&mut room_entry, prev) {
        return resp;
    }
    drop(room_entry);

    wakeup_room(
        &state,
        &code,
        json!({
            "kind": "message",
            "msg_id": msg.id,
            "seq": msg.seq,
            "from_peer": actor_name,
            "to_peer": to_peer,
            "msg_kind": kind,
        }),
    );

    let mut resp = json!({ "message": msg });
    if !released_paths.is_empty() {
        if let Some(m) = resp.as_object_mut() {
            m.insert("released_paths".to_string(), json!(released_paths));
        }
    }
    (StatusCode::CREATED, Json(resp)).into_response()
}

async fn set_context_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(code_raw): AxumPath<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let code = code_raw.trim().to_ascii_uppercase();
    let Some(mut room_entry) = state.coord.rooms.get_mut(&code) else {
        return err_resp(StatusCode::NOT_FOUND, "room not found");
    };
    let room = room_entry.value_mut();
    let actor_name = match verify_member_or_host(room, &headers) {
        Ok(AuthResult::Host { actor_name, .. }) | Ok(AuthResult::Peer { actor_name, .. }) => actor_name,
        Err(resp) => return resp,
    };

    let Some(key) = body.get("key").and_then(|v| v.as_str()).and_then(clean_context_key) else {
        return err_resp(StatusCode::BAD_REQUEST, "valid context key is required");
    };
    let val = body.get("value").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let is_delete = body.get("delete").and_then(|v| v.as_bool()) == Some(true) || val.is_empty();

    if is_delete {
        let prev = room.clone();
        room.context.remove(&key);
        room.updated_at = Utc::now();
        if let Err(resp) = state.coord.persist_or_rollback(&mut room_entry, prev) {
            return resp;
        }
        drop(room_entry);
        wakeup_room(&state, &code, json!({ "kind": "context_deleted", "key": key, "by": actor_name }));
        return Json(json!({ "deleted": true, "key": key })).into_response();
    }

    if val.len() > MAX_CONTEXT_BYTES {
        return err_resp(
            StatusCode::UNPROCESSABLE_ENTITY,
            format!("context value exceeds {MAX_CONTEXT_BYTES} bytes"),
        );
    }

    let prev = room.clone();
    let now = Utc::now();
    let ctx = CoordContext {
        key: key.clone(),
        value: val,
        updated_by: actor_name.clone(),
        updated_at: now,
    };
    room.context.insert(key.clone(), ctx.clone());
    room.updated_at = now;
    if let Err(resp) = state.coord.persist_or_rollback(&mut room_entry, prev) {
        return resp;
    }
    drop(room_entry);

    wakeup_room(&state, &code, json!({ "kind": "context_updated", "key": key, "by": actor_name }));
    Json(json!({ "context": ctx })).into_response()
}

pub fn coord_routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/health", get(coord_health_handler))
        .route("/stats", get(coord_stats_handler))
        .route("/rooms", post(create_room_handler))
        .route("/rooms/{code}/join", post(join_room_handler))
        .route("/rooms/{code}/state", get(get_state_handler))
        .route("/rooms/{code}/sync", get(get_state_handler))
        .route("/rooms/{code}/meta", post(update_meta_handler))
        .route("/rooms/{code}/security", post(security_handler))
        .route("/rooms/{code}/peers/{target}/approve", post(approve_peer_handler))
        .route("/rooms/{code}/peers/{target}/kick", post(kick_peer_handler))
        .route("/rooms/{code}/peers/{target}", delete(kick_peer_handler))
        .route("/rooms/{code}/status", post(status_handler))
        .route("/rooms/{code}/tasks", post(create_tasks_handler))
        .route("/rooms/{code}/tasks/{task_id}", post(update_task_handler).patch(update_task_handler))
        .route("/rooms/{code}/messages", post(post_message_handler))
        .route("/rooms/{code}/context", post(set_context_handler))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sqlite_wal_persists_individual_rooms_and_prunes_expired() {
        let tmp_dir = std::env::temp_dir().join(format!("tunl_coord_test_{}", Uuid::new_v4().simple()));
        let db_path = tmp_dir.join("coord.db");

        {
            let store = CoordStore::new("https://tunl.ac".to_string(), Some(db_path.clone()));
            let now = Utc::now();
            let active_room = CoordRoom {
                id: "ch_1".to_string(),
                code: "PRJ-ALIVE1".to_string(),
                name: "Active".to_string(),
                goal: "Test SQLite WAL".to_string(),
                repo_hint: String::new(),
                mode: "project".to_string(),
                join_policy: "locked".to_string(),
                public_read: false,
                host_secret_hash: "h1".to_string(),
                join_key_hash: "j1".to_string(),
                peers: Vec::new(),
                tasks: Vec::new(),
                messages: Vec::new(),
                context: HashMap::new(),
                next_seq: 0,
                created_at: now,
                updated_at: now,
                expires_at: now + Duration::days(7),
            };
            let expired_room = CoordRoom {
                id: "ch_2".to_string(),
                code: "PRJ-OLD001".to_string(),
                name: "Expired".to_string(),
                goal: String::new(),
                repo_hint: String::new(),
                mode: "project".to_string(),
                join_policy: "locked".to_string(),
                public_read: false,
                host_secret_hash: "h2".to_string(),
                join_key_hash: "j2".to_string(),
                peers: Vec::new(),
                tasks: Vec::new(),
                messages: Vec::new(),
                context: HashMap::new(),
                next_seq: 0,
                created_at: now - Duration::days(10),
                updated_at: now - Duration::days(10),
                expires_at: now - Duration::seconds(5),
            };
            store.rooms.insert("PRJ-ALIVE1".to_string(), active_room);
            store.rooms.insert("PRJ-OLD001".to_string(), expired_room);
            store.save_room("PRJ-ALIVE1").unwrap();
            store.save_room("PRJ-OLD001").unwrap();
            store.prune_expired();
            store.save_snapshot();
        }

        // Reopen from disk — only active room should survive
        let reloaded = CoordStore::new("https://tunl.ac".to_string(), Some(db_path.clone()));
        assert!(reloaded.rooms.contains_key("PRJ-ALIVE1"));
        assert!(!reloaded.rooms.contains_key("PRJ-OLD001"));
        assert_eq!(reloaded.rooms.get("PRJ-ALIVE1").unwrap().goal, "Test SQLite WAL");

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn migrates_legacy_coord_store_json_when_configured_with_coord_db() {
        let tmp_dir = std::env::temp_dir().join(format!("tunl_coord_mig_{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&tmp_dir).unwrap();
        let legacy_path = tmp_dir.join("coord-store.json");
        let db_path = tmp_dir.join("coord.db");

        let now = Utc::now();
        let mut legacy = HashMap::new();
        legacy.insert(
            "PRJ-VPS001".to_string(),
            CoordRoom {
                id: "ch_vps".to_string(),
                code: "PRJ-VPS001".to_string(),
                name: "Legacy VPS Room".to_string(),
                goal: "Survive VPS upgrade".to_string(),
                repo_hint: String::new(),
                mode: "project".to_string(),
                join_policy: "locked".to_string(),
                public_read: false,
                host_secret_hash: "h1".to_string(),
                join_key_hash: "j1".to_string(),
                peers: Vec::new(),
                tasks: Vec::new(),
                messages: Vec::new(),
                context: HashMap::new(),
                next_seq: 4,
                created_at: now,
                updated_at: now,
                expires_at: now + Duration::days(7),
            },
        );
        fs::write(&legacy_path, serde_json::to_vec(&legacy).unwrap()).unwrap();

        {
            let store = CoordStore::try_new("https://tunl.ac".to_string(), Some(db_path.clone())).unwrap();
            assert!(store.rooms.contains_key("PRJ-VPS001"));
            assert_eq!(store.rooms.get("PRJ-VPS001").unwrap().goal, "Survive VPS upgrade");
            assert!(!legacy_path.exists(), "migrated JSON should be archived");
            assert!(tmp_dir.join("coord-store.json.migrated").is_file());
            store.save_snapshot();
        }

        // Subsequent restart reads directly from coord.db
        let reloaded = CoordStore::try_new("https://tunl.ac".to_string(), Some(db_path)).unwrap();
        assert!(reloaded.rooms.contains_key("PRJ-VPS001"));
        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn sqlite_failures_are_never_silent_and_roll_back_memory() {
        let tmp_dir = std::env::temp_dir().join(format!("tunl_coord_err_{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&tmp_dir).unwrap();

        // 1. Opening a DB inside a regular file path must fail loudly (not fall back to memory)
        let blocker = tmp_dir.join("not-a-dir");
        fs::write(&blocker, b"x").unwrap();
        let bad_open = CoordStore::try_new("https://tunl.ac".to_string(), Some(blocker.join("coord.db")));
        assert!(bad_open.is_err(), "configured sqlite path open failure must return Err");

        // 2. Write failures roll back DashMap mutation and return 503
        let db_path = tmp_dir.join("coord.db");
        let store = CoordStore::try_new("https://tunl.ac".to_string(), Some(db_path)).unwrap();
        let now = Utc::now();
        let room1 = CoordRoom {
            id: "ch_r1".to_string(),
            code: "PRJ-ROLL01".to_string(),
            name: "Initial".to_string(),
            goal: "Before failure".to_string(),
            repo_hint: String::new(),
            mode: "project".to_string(),
            join_policy: "locked".to_string(),
            public_read: false,
            host_secret_hash: "h1".to_string(),
            join_key_hash: "j1".to_string(),
            peers: Vec::new(),
            tasks: Vec::new(),
            messages: Vec::new(),
            context: HashMap::new(),
            next_seq: 0,
            created_at: now,
            updated_at: now,
            expires_at: now + Duration::days(7),
        };
        store.insert_room_persisted("PRJ-ROLL01".to_string(), room1).unwrap();

        // Simulate read-only/failing SQLite backend
        store.db.as_ref().unwrap().lock().unwrap().execute_batch("PRAGMA query_only = ON;").unwrap();

        // New room insert must fail and NOT pollute memory
        let mut room2 = store.rooms.get("PRJ-ROLL01").unwrap().value().clone();
        room2.code = "PRJ-FAIL02".to_string();
        let insert_res = store.insert_room_persisted("PRJ-FAIL02".to_string(), room2);
        assert!(insert_res.is_err());
        assert!(!store.rooms.contains_key("PRJ-FAIL02"));

        // Existing room mutation must fail and roll back in-memory DashMap
        {
            let mut entry = store.rooms.get_mut("PRJ-ROLL01").unwrap();
            let prev = entry.value().clone();
            entry.value_mut().goal = "Should roll back".to_string();
            let res = store.persist_or_rollback(&mut entry, prev);
            assert!(res.is_err());
        }
        assert_eq!(store.rooms.get("PRJ-ROLL01").unwrap().goal, "Before failure");

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn snapshot_returns_latest_messages_past_80_and_supports_since_seq() {
        let now = Utc::now();
        let mut room = CoordRoom {
            id: "ch_m".to_string(),
            code: "PRJ-MSG120".to_string(),
            name: "Messages".to_string(),
            goal: String::new(),
            repo_hint: String::new(),
            mode: "project".to_string(),
            join_policy: "open".to_string(),
            public_read: true,
            host_secret_hash: "h".to_string(),
            join_key_hash: "j".to_string(),
            peers: Vec::new(),
            tasks: Vec::new(),
            messages: Vec::new(),
            context: HashMap::new(),
            next_seq: 0,
            created_at: now,
            updated_at: now,
            expires_at: now + Duration::days(7),
        };
        for i in 1..=120 {
            push_message(&mut room, "bot".to_string(), "ai".to_string(), None, "chat".to_string(), format!("msg #{i}"), None, Vec::new());
        }
        // since_seq=0, limit=80 must return the LATEST 80 messages (41..=120), NOT 1..=80!
        let snap = build_snapshot_json(&room, 0, 80, true);
        let msgs = snap["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 80);
        assert_eq!(msgs.first().unwrap()["seq"].as_i64(), Some(41));
        assert_eq!(msgs.last().unwrap()["seq"].as_i64(), Some(120));

        // Incremental since_seq=80 must return 81..=120!
        let inc = build_snapshot_json(&room, 80, 80, true);
        let inc_msgs = inc["messages"].as_array().unwrap();
        assert_eq!(inc_msgs.len(), 40);
        assert_eq!(inc_msgs.first().unwrap()["seq"].as_i64(), Some(81));
        assert_eq!(inc_msgs.last().unwrap()["seq"].as_i64(), Some(120));
    }

    #[test]
    fn role_auto_distribution_dependencies_and_disconnect_reassignment() {
        let now = Utc::now();
        let mut room = CoordRoom {
            id: "ch_sw".to_string(),
            code: "PRJ-SWARM1".to_string(),
            name: "Swarm".to_string(),
            goal: String::new(),
            repo_hint: String::new(),
            mode: "project".to_string(),
            join_policy: "open".to_string(),
            public_read: true,
            host_secret_hash: "h".to_string(),
            join_key_hash: "j".to_string(),
            peers: vec![
                CoordPeer {
                    id: "p1".to_string(),
                    channel_id: "ch_sw".to_string(),
                    name: "Lux".to_string(),
                    role: "lighting".to_string(),
                    agent_kind: "claude".to_string(),
                    status: "idle".to_string(),
                    status_note: String::new(),
                    branch: String::new(),
                    owned_paths: Vec::new(),
                    approval_status: "approved".to_string(),
                    verify_code: String::new(),
                    token_hash: "t1".to_string(),
                    last_seen: now,
                    created_at: now,
                },
                CoordPeer {
                    id: "p2".to_string(),
                    channel_id: "ch_sw".to_string(),
                    name: "Newton".to_string(),
                    role: "physics".to_string(),
                    agent_kind: "codex".to_string(),
                    status: "idle".to_string(),
                    status_note: String::new(),
                    branch: String::new(),
                    owned_paths: Vec::new(),
                    approval_status: "approved".to_string(),
                    verify_code: String::new(),
                    token_hash: "t2".to_string(),
                    last_seen: now,
                    created_at: now,
                },
            ],
            tasks: vec![
                CoordTask {
                    id: "tsk_base".to_string(),
                    channel_id: "ch_sw".to_string(),
                    title: "Add car physics collider".to_string(),
                    description: String::new(),
                    status: "in_progress".to_string(),
                    priority: "high".to_string(),
                    assignee: Some("Newton".to_string()),
                    created_by: "host".to_string(),
                    owned_paths: Vec::new(),
                    depends_on: Vec::new(),
                    assignment_rev: 1,
                    result_summary: String::new(),
                    created_at: now,
                    updated_at: now,
                },
                CoordTask {
                    id: "tsk_dep".to_string(),
                    channel_id: "ch_sw".to_string(),
                    title: "Add sunset bloom lighting".to_string(),
                    description: String::new(),
                    status: "open".to_string(),
                    priority: "high".to_string(),
                    assignee: None,
                    created_by: "host".to_string(),
                    owned_paths: Vec::new(),
                    depends_on: vec!["tsk_base".to_string()],
                    assignment_rev: 1,
                    result_summary: String::new(),
                    created_at: now,
                    updated_at: now,
                },
            ],
            messages: Vec::new(),
            context: HashMap::new(),
            next_seq: 0,
            created_at: now,
            updated_at: now,
            expires_at: now + Duration::days(7),
        };

        // 1. Role matching picks Lux for lighting task (and skips busy Newton)
        let picked = pick_best_available_peer(&room, "Add volumetric sunset lighting", "", &[], None, None, now, false);
        assert_eq!(picked.as_deref(), Some("Lux"));

        // 2. Dependency check blocks tsk_dep while tsk_base is in_progress
        assert_eq!(unmet_dependencies(&room.tasks[1], &room.tasks), vec!["tsk_base".to_string()]);

        // 3. Disconnect reassignment hands Newton's in_progress task to idle Lux & bumps assignment_rev
        let evs = reassign_orphaned_tasks_for_peer(&mut room, "Newton", "disconnected", now);
        assert_eq!(evs.len(), 1);
        assert_eq!(room.tasks[0].status, "open");
        assert_eq!(room.tasks[0].assignee.as_deref(), Some("Lux"));
        assert_eq!(room.tasks[0].assignment_rev, 2);
        assert_eq!(evs[0]["assignment_rev"].as_i64(), Some(2));

        // 4. Once tsk_base is done, tsk_dep has 0 unmet dependencies
        room.tasks[0].status = "done".to_string();
        assert!(unmet_dependencies(&room.tasks[1], &room.tasks).is_empty());
    }
}
