// Public Playable Links Directory (`GET/POST/DELETE /v1/playable`) for `tunl-relay`
// - Stores opted-in / submitted playable `https://tunl.ac/?room=...&pk=...&mode=play` links
// - Persists in SQLite WAL (when `TUNL_COORD_STORE_PATH` is set) alongside DashMap in-memory index
// - Verifies WebCrypto ECDSA P-256 signatures for host-verified listings & unpublishing
// - Enriches every item in real time with live WebSocket presence, player count & snapshot cache status

use std::{
    fs,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
    extract::{Path as AxumPath, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use dashmap::DashMap;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{live_cache::verify_p256_packet, AppState};

const MAX_PLAYABLE_ENTRIES: usize = 500;
const MAX_TAGS: usize = 6;

const ALLOWED_CATEGORIES: &[&str] = &[
    "Arena & PvP",
    "Parkour & Rage",
    "Racing & Drift",
    "Sandbox & World",
    "Shooter",
    "Co-op & Party",
    "Showcase & 3D",
];

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn clean_room_code(raw: &str) -> String {
    raw.trim()
        .chars()
        .map(|c| c.to_ascii_uppercase())
        .filter(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || *c == '_' || *c == '-')
        .take(28)
        .collect()
}

pub fn is_valid_p256_pk(pk_b64: &str) -> bool {
    let trimmed = pk_b64.trim().trim_end_matches('=');
    if trimmed.len() < 80 || trimmed.len() > 100 {
        return false;
    }
    let Ok(bytes) = URL_SAFE_NO_PAD.decode(trimmed) else {
        return false;
    };
    bytes.len() == 65 && bytes[0] == 0x04
}

fn clean_text(raw: &str, max_chars: usize) -> String {
    raw.replace(|c: char| c.is_control(), " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max_chars)
        .collect()
}

fn normalize_category(raw: &str) -> String {
    let trimmed = raw.trim();
    for &cat in ALLOWED_CATEGORIES {
        if cat.eq_ignore_ascii_case(trimmed) {
            return cat.to_string();
        }
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("race") || lower.contains("drift") || lower.contains("car") {
        return "Racing & Drift".to_string();
    }
    if lower.contains("parkour") || lower.contains("rage") || lower.contains("climb") || lower.contains("obby") {
        return "Parkour & Rage".to_string();
    }
    if lower.contains("arena") || lower.contains("pvp") || lower.contains("fight") || lower.contains("boss") {
        return "Arena & PvP".to_string();
    }
    if lower.contains("shoot") || lower.contains("fps") || lower.contains("space") {
        return "Shooter".to_string();
    }
    if lower.contains("sandbox") || lower.contains("world") || lower.contains("city") || lower.contains("gta") {
        return "Sandbox & World".to_string();
    }
    if lower.contains("co-op") || lower.contains("coop") || lower.contains("party") || lower.contains("stream") {
        return "Co-op & Party".to_string();
    }
    "Showcase & 3D".to_string()
}

fn normalize_tags(raw: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for t in raw {
        let cleaned: String = t
            .trim()
            .to_ascii_lowercase()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_' || *c == ' ')
            .take(20)
            .collect::<String>()
            .trim()
            .to_string();
        if !cleaned.is_empty() && !out.contains(&cleaned) {
            out.push(cleaned);
            if out.len() >= MAX_TAGS {
                break;
            }
        }
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlayableLink {
    pub room: String,
    pub pk: String,
    pub title: String,
    pub description: String,
    pub category: String,
    pub tags: Vec<String>,
    pub creator: String,
    pub version: i64,
    pub summary: String,
    pub multiplayer: bool,
    pub verified: bool,
    pub plays: u64,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

pub struct PlayableStore {
    // Key: "{ROOM}::{PK}"
    pub items: DashMap<String, PlayableLink>,
    pub public_web: String,
    db: Option<Mutex<Connection>>,
}

fn open_playable_sqlite(raw_path: &PathBuf) -> Result<Connection, String> {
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
    if let Some(parent) = db_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create sqlite dir {}: {e}", parent.display()))?;
        }
    }
    let conn = Connection::open(&db_path)
        .map_err(|e| format!("failed to open playable sqlite db {}: {e}", db_path.display()))?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = 5000;
         CREATE TABLE IF NOT EXISTS playable_links (
           cache_key TEXT PRIMARY KEY,
           updated_at_ms INTEGER NOT NULL,
           data BLOB NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_playable_links_updated ON playable_links (updated_at_ms DESC);",
    )
    .map_err(|e| format!("failed to init playable_links table {}: {e}", db_path.display()))?;
    Ok(conn)
}

impl PlayableStore {
    pub fn try_new(public_web: String, store_path: Option<PathBuf>) -> Result<Self, String> {
        let items = DashMap::new();
        let mut db_conn: Option<Connection> = None;

        if let Some(ref raw_path) = store_path {
            let conn = open_playable_sqlite(raw_path)?;
            {
                let mut stmt = conn
                    .prepare("SELECT cache_key, data FROM playable_links ORDER BY updated_at_ms DESC LIMIT ?1")
                    .map_err(|e| format!("failed to prepare playable load query: {e}"))?;
                let rows = stmt
                    .query_map(params![MAX_PLAYABLE_ENTRIES as i64], |row| {
                        let key: String = row.get(0)?;
                        let blob: Vec<u8> = row.get(1)?;
                        Ok((key, blob))
                    })
                    .map_err(|e| format!("failed to query playable_links: {e}"))?;
                for row in rows {
                    let (key, blob) =
                        row.map_err(|e| format!("failed to read playable_links row: {e}"))?;
                    if let Ok(entry) = serde_json::from_slice::<PlayableLink>(&blob) {
                        items.insert(key, entry);
                    }
                }
            }
            db_conn = Some(conn);
        }

        Ok(Self {
            items,
            public_web: public_web.trim_end_matches('/').to_string(),
            db: db_conn.map(Mutex::new),
        })
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    fn persist_item(&self, key: &str, item: &PlayableLink) {
        let Some(ref db_lock) = self.db else {
            return;
        };
        let Ok(bytes) = serde_json::to_vec(item) else {
            return;
        };
        if let Ok(conn) = db_lock.lock() {
            let _ = conn.execute(
                "INSERT INTO playable_links (cache_key, updated_at_ms, data)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(cache_key) DO UPDATE SET
                   updated_at_ms = excluded.updated_at_ms,
                   data = excluded.data",
                params![key, item.updated_at_ms as i64, bytes],
            );
        }
    }

    fn delete_persisted(&self, key: &str) {
        let Some(ref db_lock) = self.db else {
            return;
        };
        if let Ok(conn) = db_lock.lock() {
            let _ = conn.execute("DELETE FROM playable_links WHERE cache_key = ?1", params![key]);
        }
    }

    fn evict_if_full(&self) {
        if self.items.len() < MAX_PLAYABLE_ENTRIES {
            return;
        }
        // Prefer evicting oldest unverified item first; fall back to oldest overall
        let mut oldest_unverified: Option<(String, u64)> = None;
        let mut oldest_any: Option<(String, u64)> = None;
        for entry in self.items.iter() {
            let v = entry.value();
            if !v.verified
                && oldest_unverified
                    .as_ref()
                    .map(|(_, ts)| v.updated_at_ms < *ts)
                    .unwrap_or(true)
            {
                oldest_unverified = Some((entry.key().clone(), v.updated_at_ms));
            }
            if oldest_any
                .as_ref()
                .map(|(_, ts)| v.updated_at_ms < *ts)
                .unwrap_or(true)
            {
                oldest_any = Some((entry.key().clone(), v.updated_at_ms));
            }
        }
        if let Some((victim, _)) = oldest_unverified.or(oldest_any) {
            self.items.remove(&victim);
            self.delete_persisted(&victim);
        }
    }

    pub fn upsert(&self, next: PlayableLink) -> Result<PlayableLink, &'static str> {
        let key = format!("{}::{}", next.room, next.pk);
        if let Some(existing) = self.items.get(&key) {
            if existing.verified && !next.verified {
                return Err("verified room listing can only be updated by its host");
            }
            let merged = PlayableLink {
                room: existing.room.clone(),
                pk: existing.pk.clone(),
                title: if next.title.is_empty() { existing.title.clone() } else { next.title },
                description: if next.description.is_empty() {
                    existing.description.clone()
                } else {
                    next.description
                },
                category: next.category,
                tags: if next.tags.is_empty() { existing.tags.clone() } else { next.tags },
                creator: if next.creator.is_empty() {
                    existing.creator.clone()
                } else {
                    next.creator
                },
                version: next.version.max(existing.version),
                summary: if next.summary.is_empty() {
                    existing.summary.clone()
                } else {
                    next.summary
                },
                multiplayer: next.multiplayer,
                verified: existing.verified || next.verified,
                plays: existing.plays,
                created_at_ms: existing.created_at_ms,
                updated_at_ms: next.updated_at_ms,
            };
            drop(existing);
            self.items.insert(key.clone(), merged.clone());
            self.persist_item(&key, &merged);
            return Ok(merged);
        }

        self.evict_if_full();
        self.items.insert(key.clone(), next.clone());
        self.persist_item(&key, &next);
        Ok(next)
    }

    pub fn remove_verified(&self, room: &str, pk: &str) -> bool {
        let key = format!("{room}::{pk}");
        let existed = self.items.remove(&key).is_some();
        if existed {
            self.delete_persisted(&key);
        }
        existed
    }

    pub fn increment_click(&self, raw_room: &str, pk_opt: Option<&str>) -> Option<u64> {
        let room = clean_room_code(raw_room);
        if room.is_empty() {
            return None;
        }
        let target_key = if let Some(pk) = pk_opt.map(|s| s.trim()).filter(|s| !s.is_empty()) {
            let k = format!("{room}::{pk}");
            self.items.contains_key(&k).then_some(k)
        } else {
            let prefix = format!("{room}::");
            let matches: Vec<String> = self
                .items
                .iter()
                .filter(|e| e.key().starts_with(&prefix))
                .map(|e| e.key().clone())
                .collect();
            if matches.len() == 1 {
                Some(matches[0].clone())
            } else {
                None
            }
        }?;

        let updated = {
            let mut entry = self.items.get_mut(&target_key)?;
            entry.plays = entry.plays.saturating_add(1);
            entry.value().clone()
        };
        self.persist_item(&target_key, &updated);
        Some(updated.plays)
    }
}

// ---------- HTTP Handlers ----------

#[derive(Deserialize, Default)]
pub struct ListPlayableQuery {
    pub q: Option<String>,
    pub category: Option<String>,
    pub live: Option<String>,
    pub multiplayer: Option<String>,
    pub limit: Option<usize>,
}

fn enrich_item(state: &AppState, item: &PlayableLink) -> Value {
    let live_topic = format!("realtime:live:{}", item.room);
    let mp_topic = format!("realtime:mp:{}:main", item.room.to_ascii_lowercase());

    let live_peers = state
        .rooms
        .get(&live_topic)
        .map(|r| r.peers.len())
        .unwrap_or(0);
    let mp_peers = state
        .rooms
        .get(&mp_topic)
        .map(|r| r.peers.len())
        .unwrap_or(0);
    let players_online = mp_peers.max(live_peers);
    let is_live = players_online > 0;

    let snap = state.live_cache.get_snapshot(&item.room, Some(&item.pk));
    let has_snapshot = snap.is_some();
    let effective_version = snap
        .as_ref()
        .map(|s| s.version.max(item.version))
        .unwrap_or(item.version);
    let base = &state.playable.public_web;
    let common = format!("{base}/?room={}&pk={}", item.room, item.pk);

    json!({
        "room": item.room,
        "pk": item.pk,
        "play_url": format!("{common}&mode=play"),
        "collective_url": common,
        "title": item.title,
        "description": item.description,
        "category": item.category,
        "tags": item.tags,
        "creator": item.creator,
        "version": effective_version,
        "summary": item.summary,
        "multiplayer": item.multiplayer,
        "verified": item.verified,
        "is_live": is_live,
        "has_snapshot": has_snapshot,
        "players_online": players_online,
        "plays": item.plays,
        "created_at_ms": item.created_at_ms,
        "updated_at_ms": item.updated_at_ms,
    })
}

pub async fn list_playable_handler(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ListPlayableQuery>,
) -> Json<Value> {
    let search = q
        .q
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let cat_filter = q
        .category
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let live_only = matches!(q.live.as_deref(), Some("1" | "true" | "yes"));
    let mp_only = matches!(q.multiplayer.as_deref(), Some("1" | "true" | "yes"));
    let limit = q.limit.unwrap_or(100).clamp(1, 250);

    let mut rows: Vec<(bool, bool, bool, u64, Value)> = Vec::new();
    let mut live_now = 0usize;
    let mut snapshot_count = 0usize;
    let mut seen_keys = std::collections::HashSet::new();

    // Collect explicit directory listings + auto-discovered cached live AI builds (version >= 1)
    let mut all_links: Vec<PlayableLink> = Vec::new();
    for entry in state.playable.items.iter() {
        seen_keys.insert(entry.key().clone());
        all_links.push(entry.value().clone());
    }
    for snap in state.live_cache.list_snapshots() {
        if snap.version < 1 {
            continue;
        }
        let key = format!("{}::{}", snap.room_code, snap.pk);
        if seen_keys.contains(&key) {
            continue;
        }
        seen_keys.insert(key);
        let title = if !snap.title.is_empty() {
            snap.title.clone()
        } else {
            format!("AI 3D Project ({})", snap.room_code)
        };
        let category = normalize_category(&format!("{} {}", title, snap.summary));
        all_links.push(PlayableLink {
            room: snap.room_code,
            pk: snap.pk,
            title,
            description: snap.summary.clone(),
            category,
            tags: if snap.multiplayer {
                vec!["3d".to_string(), "multiplayer".to_string()]
            } else {
                vec!["3d".to_string()]
            },
            creator: if !snap.creator.is_empty() {
                snap.creator
            } else {
                "AI".to_string()
            },
            version: snap.version,
            summary: snap.summary,
            multiplayer: snap.multiplayer,
            verified: true,
            plays: 0,
            created_at_ms: snap.updated_at_ms,
            updated_at_ms: snap.updated_at_ms,
        });
    }

    for item in &all_links {
        let enriched = enrich_item(&state, item);
        let is_live = enriched
            .get("is_live")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let has_snap = enriched
            .get("has_snapshot")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if is_live {
            live_now += 1;
        }
        if has_snap {
            snapshot_count += 1;
        }

        if live_only && !is_live {
            continue;
        }
        if mp_only && !item.multiplayer {
            continue;
        }
        if !cat_filter.is_empty() && cat_filter != "all" && item.category.to_ascii_lowercase() != cat_filter {
            continue;
        }
        if !search.is_empty() {
            let hay = format!(
                "{} {} {} {} {} {}",
                item.title,
                item.room,
                item.description,
                item.creator,
                item.summary,
                item.tags.join(" ")
            )
            .to_ascii_lowercase();
            if !hay.contains(&search) {
                continue;
            }
        }
        rows.push((is_live, has_snap, item.verified, item.updated_at_ms, enriched));
    }

    rows.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| b.3.cmp(&a.3))
    });

    let total = rows.len();
    let items: Vec<Value> = rows.into_iter().take(limit).map(|r| r.4).collect();

    Json(json!({
        "ok": true,
        "source": "rust-relay",
        "total": total,
        "live_now": live_now,
        "snapshot_count": snapshot_count,
        "items": items,
    }))
}

#[derive(Deserialize)]
struct SignedEnvelope {
    body: String,
    sig: String,
}

#[derive(Deserialize, Default)]
pub struct PublishPlayableReq {
    room: Option<String>,
    pk: Option<String>,
    title: Option<String>,
    description: Option<String>,
    category: Option<String>,
    tags: Option<Vec<String>>,
    creator: Option<String>,
    version: Option<i64>,
    summary: Option<String>,
    multiplayer: Option<bool>,
    signed: Option<SignedEnvelope>,
    // Guard fields so accidental private-key submissions are explicitly rejected
    k: Option<Value>,
    d: Option<Value>,
    #[serde(rename = "privateJwk")]
    private_jwk: Option<Value>,
}

pub async fn publish_playable_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<PublishPlayableReq>,
) -> Response {
    if req.k.is_some() || req.d.is_some() || req.private_jwk.is_some() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "ok": false,
                "error": "Never submit private room keys (#k= or privateJwk). Only submit public Play Game links (?room=...&pk=...&mode=play)."
            })),
        )
            .into_response();
    }

    let pk = req.pk.as_deref().unwrap_or("").trim().to_string();
    if !is_valid_p256_pk(&pk) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": "Invalid P-256 public key (pk)." })),
        )
            .into_response();
    }

    let mut verified = false;
    let (room_raw, title_raw, desc_raw, cat_raw, tags_raw, creator_raw, version, summary_raw, multiplayer) =
        if let Some(ref signed) = req.signed {
            if !verify_p256_packet(&pk, &signed.body, &signed.sig) {
                return (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "ok": false, "error": "Invalid ECDSA P-256 host signature." })),
                )
                    .into_response();
            }
            let Ok(env) = serde_json::from_str::<Value>(&signed.body) else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "ok": false, "error": "Malformed signed payload JSON." })),
                )
                    .into_response();
            };
            if env.get("type").and_then(|v| v.as_str()) != Some("playable_publish") {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "ok": false, "error": "Unexpected signed packet type." })),
                )
                    .into_response();
            }
            verified = true;
            let p = env.get("payload").unwrap_or(&Value::Null);
            let tags_vec: Vec<String> = p
                .get("tags")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            (
                p.get("room").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                p.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                p.get("description").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                p.get("category").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                tags_vec,
                p.get("creator").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                p.get("version").and_then(|v| v.as_i64()).unwrap_or(0).max(0),
                p.get("summary").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                p.get("multiplayer").and_then(|v| v.as_bool()).unwrap_or(false),
            )
        } else {
            (
                req.room.unwrap_or_default(),
                req.title.unwrap_or_default(),
                req.description.unwrap_or_default(),
                req.category.unwrap_or_default(),
                req.tags.unwrap_or_default(),
                req.creator.unwrap_or_default(),
                req.version.unwrap_or(0).max(0),
                req.summary.unwrap_or_default(),
                req.multiplayer.unwrap_or(false),
            )
        };

    let room = clean_room_code(&room_raw);
    if room.len() < 4 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": "Valid room code is required (e.g. LIVE-XXXXXX)." })),
        )
            .into_response();
    }

    let mut title = clean_text(&title_raw, 80);
    if title.is_empty() {
        title = format!("Live 3D World ({room})");
    }
    let description = clean_text(&desc_raw, 280);
    let category = normalize_category(&cat_raw);
    let tags = normalize_tags(&tags_raw);
    let mut creator = clean_text(&creator_raw, 32);
    if creator.is_empty() {
        creator = "Creator".to_string();
    }
    let summary = clean_text(&summary_raw, 160);
    let ts = now_ms();

    let entry = PlayableLink {
        room,
        pk,
        title,
        description,
        category,
        tags,
        creator,
        version,
        summary,
        multiplayer,
        verified,
        plays: 0,
        created_at_ms: ts,
        updated_at_ms: ts,
    };

    match state.playable.upsert(entry) {
        Ok(saved) => (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "item": enrich_item(&state, &saved),
            })),
        )
            .into_response(),
        Err(msg) => (
            StatusCode::FORBIDDEN,
            Json(json!({ "ok": false, "error": msg })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
pub struct DeletePlayableReq {
    pk: String,
    signed: SignedEnvelope,
}

pub async fn delete_playable_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(room_raw): AxumPath<String>,
    Json(req): Json<DeletePlayableReq>,
) -> Response {
    let room = clean_room_code(&room_raw);
    let pk = req.pk.trim();
    if room.is_empty() || !is_valid_p256_pk(pk) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": "Valid room and pk required." })),
        )
            .into_response();
    }
    if !verify_p256_packet(pk, &req.signed.body, &req.signed.sig) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "error": "Invalid host signature." })),
        )
            .into_response();
    }
    let Ok(env) = serde_json::from_str::<Value>(&req.signed.body) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": "Malformed signed body." })),
        )
            .into_response();
    };
    if env.get("type").and_then(|v| v.as_str()) != Some("playable_unpublish") {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": "Expected playable_unpublish signed packet." })),
        )
            .into_response();
    }
    let signed_room = clean_room_code(
        env.pointer("/payload/room")
            .and_then(|v| v.as_str())
            .unwrap_or(""),
    );
    if signed_room != room {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": "Room code mismatch in signed payload." })),
        )
            .into_response();
    }

    let removed = state.playable.remove_verified(&room, pk);
    Json(json!({ "ok": true, "removed": removed })).into_response()
}

#[derive(Deserialize, Default)]
pub struct ClickPlayableReq {
    pk: Option<String>,
}

pub async fn click_playable_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(room_raw): AxumPath<String>,
    body: Option<Json<ClickPlayableReq>>,
) -> Response {
    let pk_opt = body.and_then(|b| b.0.pk);
    match state.playable.increment_click(&room_raw, pk_opt.as_deref()) {
        Some(plays) => Json(json!({ "ok": true, "plays": plays })).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "error": "Playable link not found." })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::{
        rand::SystemRandom,
        signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING},
    };

    fn make_keypair() -> (EcdsaKeyPair, String) {
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let kp = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng).unwrap();
        let pk_b64 = URL_SAFE_NO_PAD.encode(kp.public_key().as_ref());
        (kp, pk_b64)
    }

    #[test]
    fn validates_p256_public_keys_and_rejects_garbage() {
        let (_, pk) = make_keypair();
        assert!(is_valid_p256_pk(&pk));
        assert!(!is_valid_p256_pk("not-a-valid-key"));
        assert!(!is_valid_p256_pk("AAAA"));
    }

    #[test]
    fn blocks_unsigned_overwrite_of_verified_listing_and_persists_sqlite() {
        let (_, pk) = make_keypair();
        let db_path = std::env::temp_dir().join(format!("tunl_playable_test_{}.db", now_ms()));
        let store = PlayableStore::try_new("https://tunl.ac".to_string(), Some(db_path.clone())).unwrap();

        let verified_entry = PlayableLink {
            room: "LIVE-ABC123".to_string(),
            pk: pk.clone(),
            title: "Neon Sky Parkour".to_string(),
            description: "Climb floating neon platforms".to_string(),
            category: "Parkour & Rage".to_string(),
            tags: vec!["3d".to_string(), "parkour".to_string()],
            creator: "HostDev".to_string(),
            version: 3,
            summary: "Added checkpoints".to_string(),
            multiplayer: true,
            verified: true,
            plays: 0,
            created_at_ms: 1000,
            updated_at_ms: 2000,
        };
        store.upsert(verified_entry).unwrap();

        // Unsigned overwrite must be blocked
        let spoof = PlayableLink {
            room: "LIVE-ABC123".to_string(),
            pk: pk.clone(),
            title: "Hijacked Title".to_string(),
            description: "".to_string(),
            category: "Shooter".to_string(),
            tags: vec![],
            creator: "Troll".to_string(),
            version: 99,
            summary: "".to_string(),
            multiplayer: false,
            verified: false,
            plays: 0,
            created_at_ms: 3000,
            updated_at_ms: 3000,
        };
        assert!(store.upsert(spoof).is_err());

        // Click increment persists
        assert_eq!(store.increment_click("LIVE-ABC123", Some(&pk)), Some(1));

        // Reload from SQLite WAL
        let reloaded = PlayableStore::try_new("https://tunl.ac".to_string(), Some(db_path.clone())).unwrap();
        assert_eq!(reloaded.len(), 1);
        {
            let item = reloaded.items.get(&format!("LIVE-ABC123::{pk}")).unwrap();
            assert_eq!(item.title, "Neon Sky Parkour");
            assert_eq!(item.plays, 1);
            assert!(item.verified);
        }

        assert!(reloaded.remove_verified("LIVE-ABC123", &pk));
        assert_eq!(reloaded.len(), 0);

        let _ = fs::remove_file(&db_path);
        let _ = fs::remove_file(db_path.with_extension("db-wal"));
        let _ = fs::remove_file(db_path.with_extension("db-shm"));
    }
}
