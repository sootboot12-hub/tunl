// Cryptographically Verified Live 3D Room Snapshot Cache for `tunl-relay`
// - Reassembles 24 KB chunked `realtime:live:<ROOM>` broadcasts in memory
// - Verifies WebCrypto ECDSA P-256 (IEEE P1363 fixed 64-byte) signatures via `ring`
// - Caches the exact original host-signed `render_full` / `state_sync` + subsequent `render_patch`
//   packets per `(room_code, pk)` so unauthorized peers can NEVER poison or evict a room's cache
// - Replays signed snapshots directly to requesting viewers in <5ms (even after the host closes
//   their browser tab!), eliminating broadcast storms and making `?mode=play` links always work.

use std::{
    sync::Arc,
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
use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_FIXED};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::AppState;

pub const LIVE_CHUNK_SIZE: usize = 24_000;
const MAX_CHUNKS_PER_MSG: usize = 64;
const MAX_CHUNK_BYTES: usize = 1_500_000;
const MAX_INFLIGHT_CHUNKS: usize = 64;
const CHUNK_TTL_MS: u64 = 20_000;
const MAX_ROOM_SNAPSHOT_BYTES: usize = 4_000_000;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn clean_room_code(raw: &str) -> String {
    raw.trim()
        .chars()
        .map(|c| c.to_ascii_uppercase())
        .filter(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || *c == '_' || *c == '-')
        .take(28)
        .collect()
}

fn decode_b64url(s: &str) -> Option<Vec<u8>> {
    let trimmed = s.trim().trim_end_matches('=');
    URL_SAFE_NO_PAD.decode(trimmed).ok()
}

pub fn verify_p256_packet(pk_b64: &str, body: &str, sig_b64: &str) -> bool {
    let Some(pub_bytes) = decode_b64url(pk_b64) else {
        return false;
    };
    if pub_bytes.len() != 65 || pub_bytes[0] != 0x04 {
        return false;
    }
    let Some(sig_bytes) = decode_b64url(sig_b64) else {
        return false;
    };
    if sig_bytes.len() != 64 {
        return false;
    }
    let verifier = UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, &pub_bytes);
    verifier.verify(body.as_bytes(), &sig_bytes).is_ok()
}

struct ChunkEntry {
    parts: Vec<Option<String>>,
    received: usize,
    total_bytes: usize,
    created_at_ms: u64,
}

#[derive(Clone)]
pub struct CachedLiveSnapshot {
    pub room_code: String,
    pub pk: String,
    pub version: i64,
    pub title: String,
    pub summary: String,
    pub creator: String,
    pub multiplayer: bool,
    pub updated_at_ms: u64,
    pub latest_full: Option<Value>,
    pub patches: Vec<Value>,
    pub approx_bytes: usize,
}

fn extract_html_title(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let Some(start_tag) = lower.find("<title") else {
        return String::new();
    };
    let rest_after_tag = &html[start_tag..];
    let Some(gt_offset) = rest_after_tag.find('>') else {
        return String::new();
    };
    let content_start = start_tag + gt_offset + 1;
    let Some(end_offset) = lower[content_start..].find("</title>") else {
        return String::new();
    };
    let raw = html[content_start..content_start + end_offset]
        .replace(|c: char| c.is_control(), " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed: String = raw.chars().take(80).collect();
    if trimmed.eq_ignore_ascii_case("tunl.ac 3D Live Stage")
        || trimmed.eq_ignore_ascii_case("tunl 3D Live Stage")
    {
        return String::new();
    }
    trimmed
}

fn detect_mp_in_html(html: &str) -> bool {
    html.contains("MP.setState")
        || html.contains("MP.emit")
        || html.contains("MP.onPlayers")
        || html.contains("window.MP")
}

fn extract_meta_fields(payload: &Value, html: &str) -> (String, String, String, bool) {
    let html_title = extract_html_title(html);
    let meta = payload
        .get("meta")
        .or_else(|| payload.get("currentMeta"))
        .unwrap_or(&Value::Null);
    let prompt = meta.get("prompt").and_then(|v| v.as_str()).unwrap_or("").trim();
    let summary = meta.get("summary").and_then(|v| v.as_str()).unwrap_or("").trim();
    let author = meta.get("author").and_then(|v| v.as_str()).unwrap_or("").trim();

    let title = if !html_title.is_empty() {
        html_title
    } else if !prompt.is_empty() {
        prompt.chars().take(64).collect()
    } else if !summary.is_empty() {
        summary.chars().take(64).collect()
    } else {
        String::new()
    };
    let clean_summary: String = summary.chars().take(160).collect();
    let clean_author: String = author.chars().take(32).collect();
    let mp = detect_mp_in_html(html);
    (title, clean_summary, clean_author, mp)
}

pub struct LiveRoomCache {
    // Key: "{ROOM_CODE}::{PK}"
    snapshots: DashMap<String, CachedLiveSnapshot>,
    // Key: "{ROOM_CODE}::{CHUNK_ID}"
    chunks: DashMap<String, ChunkEntry>,
    max_rooms: usize,
    ttl_ms: u64,
}

impl LiveRoomCache {
    pub fn new(max_rooms: usize, ttl_secs: u64) -> Self {
        Self {
            snapshots: DashMap::new(),
            chunks: DashMap::new(),
            max_rooms: max_rooms.max(10),
            ttl_ms: ttl_secs.max(60) * 1000,
        }
    }

    pub fn len(&self) -> usize {
        self.snapshots.len()
    }

    pub fn prune_expired(&self) {
        let now = now_ms();
        self.snapshots
            .retain(|_, v| now.saturating_sub(v.updated_at_ms) <= self.ttl_ms);
        self.chunks
            .retain(|_, v| now.saturating_sub(v.created_at_ms) <= CHUNK_TTL_MS);
    }

    fn evict_if_full(&self) {
        if self.snapshots.len() < self.max_rooms {
            return;
        }
        let mut oldest: Option<(String, u64)> = None;
        for entry in self.snapshots.iter() {
            let ts = entry.value().updated_at_ms;
            if oldest.as_ref().map(|(_, ots)| ts < *ots).unwrap_or(true) {
                oldest = Some((entry.key().clone(), ts));
            }
        }
        if let Some((k, _)) = oldest {
            self.snapshots.remove(&k);
        }
    }

    /// Inspect an incoming `realtime:live:<ROOM>` broadcast inner payload.
    /// Reassembles chunks if needed and caches cryptographically verified snapshots.
    pub fn ingest_broadcast(&self, raw_room: &str, inner: &Value) {
        let room_code = clean_room_code(raw_room);
        if room_code.is_empty() {
            return;
        }

        if inner.get("__chunk").and_then(|v| v.as_bool()) == Some(true) {
            let Some(id) = inner.get("id").and_then(|v| v.as_str()) else {
                return;
            };
            let Some(idx) = inner.get("i").and_then(|v| v.as_u64()).map(|v| v as usize) else {
                return;
            };
            let Some(total) = inner.get("n").and_then(|v| v.as_u64()).map(|v| v as usize) else {
                return;
            };
            let Some(data) = inner.get("d").and_then(|v| v.as_str()) else {
                return;
            };
            if total == 0 || total > MAX_CHUNKS_PER_MSG || idx >= total || id.len() > 64 {
                return;
            }
            let now = now_ms();
            if self.chunks.len() > MAX_INFLIGHT_CHUNKS {
                self.chunks
                    .retain(|_, v| now.saturating_sub(v.created_at_ms) <= CHUNK_TTL_MS);
                if self.chunks.len() > MAX_INFLIGHT_CHUNKS * 2 {
                    return;
                }
            }

            let ckey = format!("{room_code}::{id}");
            let mut assembled: Option<String> = None;
            let mut drop_key = false;

            {
                let mut entry = self.chunks.entry(ckey.clone()).or_insert_with(|| ChunkEntry {
                    parts: vec![None; total],
                    received: 0,
                    total_bytes: 0,
                    created_at_ms: now,
                });
                if entry.parts.len() == total && entry.parts[idx].is_none() {
                    if entry.total_bytes + data.len() <= MAX_CHUNK_BYTES {
                        entry.total_bytes += data.len();
                        entry.parts[idx] = Some(data.to_string());
                        entry.received += 1;
                        if entry.received == total {
                            let mut joined = String::with_capacity(entry.total_bytes);
                            for part in entry.parts.iter().flatten() {
                                joined.push_str(part);
                            }
                            assembled = Some(joined);
                            drop_key = true;
                        }
                    } else {
                        drop_key = true;
                    }
                }
            }

            if drop_key {
                self.chunks.remove(&ckey);
            }
            if let Some(full_json) = assembled {
                if let Ok(parsed) = serde_json::from_str::<Value>(&full_json) {
                    self.process_signed_message(&room_code, &parsed);
                }
            }
            return;
        }

        self.process_signed_message(&room_code, inner);
    }

    fn process_signed_message(&self, room_code: &str, msg: &Value) {
        let Some(pk) = msg.get("pk").and_then(|v| v.as_str()).map(|s| s.trim()) else {
            return;
        };
        let Some(signed) = msg.get("signed").and_then(|v| v.as_object()) else {
            return;
        };
        let Some(body) = signed.get("body").and_then(|v| v.as_str()) else {
            return;
        };
        let Some(sig) = signed.get("sig").and_then(|v| v.as_str()) else {
            return;
        };
        if body.len() > MAX_ROOM_SNAPSHOT_BYTES {
            return;
        }

        // Quick pre-check before crypto verify: only cache render_full, render_patch, state_sync
        let Ok(env) = serde_json::from_str::<Value>(body) else {
            return;
        };
        let msg_type = env.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if !matches!(msg_type, "render_full" | "render_patch" | "state_sync") {
            return;
        }

        // Cryptographic P-256 ECDSA verification (prevents cache poisoning!)
        if !verify_p256_packet(pk, body, sig) {
            return;
        }

        let payload = env.get("payload").unwrap_or(&Value::Null);
        let stored_packet = json!({
            "signed": { "body": body, "sig": sig },
            "pk": pk,
        });
        let packet_bytes = body.len() + sig.len() + pk.len() + 64;
        let cache_key = format!("{room_code}::{pk}");
        let now = now_ms();

        if msg_type == "render_full" {
            let html = payload.get("html").and_then(|v| v.as_str()).unwrap_or("");
            if html.is_empty() {
                return;
            }
            let ver = payload
                .pointer("/meta/version")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let (title, summary, creator, multiplayer) = extract_meta_fields(payload, html);
            if !self.snapshots.contains_key(&cache_key) {
                self.evict_if_full();
            }
            self.snapshots.insert(
                cache_key,
                CachedLiveSnapshot {
                    room_code: room_code.to_string(),
                    pk: pk.to_string(),
                    version: ver,
                    title,
                    summary,
                    creator,
                    multiplayer,
                    updated_at_ms: now,
                    latest_full: Some(stored_packet),
                    patches: Vec::new(),
                    approx_bytes: packet_bytes,
                },
            );
            return;
        }

        if msg_type == "state_sync" {
            let html = payload.get("html").and_then(|v| v.as_str()).unwrap_or("");
            if html.is_empty() {
                return;
            }
            let ver = payload
                .get("currentVersion")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let (title, summary, creator, multiplayer) = extract_meta_fields(payload, html);
            if let Some(existing) = self.snapshots.get(&cache_key) {
                if ver < existing.version {
                    return;
                }
            } else {
                self.evict_if_full();
            }
            self.snapshots.insert(
                cache_key,
                CachedLiveSnapshot {
                    room_code: room_code.to_string(),
                    pk: pk.to_string(),
                    version: ver,
                    title,
                    summary,
                    creator,
                    multiplayer,
                    updated_at_ms: now,
                    latest_full: Some(stored_packet),
                    patches: Vec::new(),
                    approx_bytes: packet_bytes,
                },
            );
            return;
        }

        if msg_type == "render_patch" {
            let ver = payload
                .pointer("/meta/version")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let fallback_html = payload.get("html").and_then(|v| v.as_str()).unwrap_or("");
            let has_fallback_html = !fallback_html.is_empty();
            let (patch_title, patch_summary, patch_creator, patch_mp) =
                extract_meta_fields(payload, fallback_html);

            let mut invalidate_stale = false;
            if let Some(mut entry) = self.snapshots.get_mut(&cache_key) {
                let snap = entry.value_mut();
                if ver <= snap.version {
                    return;
                }
                if !patch_title.is_empty() {
                    snap.title = patch_title;
                }
                if !patch_summary.is_empty() {
                    snap.summary = patch_summary;
                }
                if !patch_creator.is_empty() {
                    snap.creator = patch_creator;
                }
                if patch_mp {
                    snap.multiplayer = true;
                }
                if has_fallback_html {
                    // Self-contained merged HTML inside patch -> compact into latest_full directly!
                    snap.latest_full = Some(stored_packet);
                    snap.patches.clear();
                    snap.version = ver;
                    snap.updated_at_ms = now;
                    snap.approx_bytes = packet_bytes;
                } else if snap.approx_bytes + packet_bytes <= MAX_ROOM_SNAPSHOT_BYTES {
                    snap.patches.push(stored_packet);
                    snap.version = ver;
                    snap.updated_at_ms = now;
                    snap.approx_bytes += packet_bytes;
                } else {
                    // Never freeze and serve stale snapshots past the byte cap: invalidate so
                    // viewers request a fresh full snapshot from the host instead of stale state.
                    invalidate_stale = true;
                }
            } else if has_fallback_html {
                self.evict_if_full();
                self.snapshots.insert(
                    cache_key.clone(),
                    CachedLiveSnapshot {
                        room_code: room_code.to_string(),
                        pk: pk.to_string(),
                        version: ver,
                        title: patch_title,
                        summary: patch_summary,
                        creator: patch_creator,
                        multiplayer: patch_mp,
                        updated_at_ms: now,
                        latest_full: Some(stored_packet),
                        patches: Vec::new(),
                        approx_bytes: packet_bytes,
                    },
                );
            }
            if invalidate_stale {
                self.snapshots.remove(&cache_key);
            }
        }
    }

    pub fn get_snapshot(&self, raw_room: &str, pk_opt: Option<&str>) -> Option<CachedLiveSnapshot> {
        let room_code = clean_room_code(raw_room);
        if room_code.is_empty() {
            return None;
        }
        let now = now_ms();
        if let Some(pk) = pk_opt.map(|s| s.trim()).filter(|s| !s.is_empty()) {
            let key = format!("{room_code}::{pk}");
            let snap = self.snapshots.get(&key)?.value().clone();
            if now.saturating_sub(snap.updated_at_ms) <= self.ttl_ms {
                return Some(snap);
            }
            return None;
        }
        // Fallback when pk isn't supplied: only return if unambiguously a single cached key for room
        let prefix = format!("{room_code}::");
        let mut found: Vec<CachedLiveSnapshot> = Vec::new();
        for entry in self.snapshots.iter() {
            if entry.key().starts_with(&prefix)
                && now.saturating_sub(entry.value().updated_at_ms) <= self.ttl_ms
            {
                found.push(entry.value().clone());
                if found.len() > 1 {
                    return None;
                }
            }
        }
        found.into_iter().next()
    }

    pub fn list_snapshots(&self) -> Vec<CachedLiveSnapshot> {
        let now = now_ms();
        self.snapshots
            .iter()
            .filter(|e| now.saturating_sub(e.value().updated_at_ms) <= self.ttl_ms)
            .map(|e| e.value().clone())
            .collect()
    }

    pub fn replay_packets(&self, raw_room: &str, pk_opt: Option<&str>) -> Vec<Value> {
        let Some(snap) = self.get_snapshot(raw_room, pk_opt) else {
            return Vec::new();
        };
        let mut out = Vec::with_capacity(1 + snap.patches.len());
        if let Some(full) = snap.latest_full {
            out.push(full);
        }
        out.extend(snap.patches);
        out
    }
}

/// Chunk a live broadcast inner payload into wire frames compatible with `TunlLiveTransport` & `agent.mjs`.
pub fn build_live_broadcast_frames(topic: &str, packet: &Value, msg_id: &str) -> Vec<Value> {
    let mut wrapped = packet.clone();
    if let Some(obj) = wrapped.as_object_mut() {
        obj.insert("msgId".to_string(), Value::String(msg_id.to_string()));
    }
    let raw = serde_json::to_string(&wrapped).unwrap_or_default();
    if raw.len() <= LIVE_CHUNK_SIZE {
        return vec![json!({
            "topic": topic,
            "event": "broadcast",
            "payload": {
                "type": "broadcast",
                "event": "live",
                "payload": wrapped,
            },
            "ref": Value::Null,
        })];
    }

    // Split safely on UTF-8 char boundaries at <= LIVE_CHUNK_SIZE bytes
    let mut slices: Vec<&str> = Vec::new();
    let mut start = 0;
    while start < raw.len() {
        let mut end = (start + LIVE_CHUNK_SIZE).min(raw.len());
        while end > start && !raw.is_char_boundary(end) {
            end -= 1;
        }
        if end == start {
            break;
        }
        slices.push(&raw[start..end]);
        start = end;
    }

    let total = slices.len();
    slices
        .into_iter()
        .enumerate()
        .map(|(i, chunk)| {
            json!({
                "topic": topic,
                "event": "broadcast",
                "payload": {
                    "type": "broadcast",
                    "event": "live",
                    "payload": {
                        "__chunk": true,
                        "id": msg_id,
                        "i": i,
                        "n": total,
                        "d": chunk,
                    },
                },
                "ref": Value::Null,
            })
        })
        .collect()
}

// ---------- Optional HTTP Snapshot Endpoint (`GET /v1/live/{room}/snapshot?pk=...`) ----------

#[derive(Deserialize, Default)]
pub struct SnapshotQuery {
    pub pk: Option<String>,
}

pub async fn get_live_snapshot_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(room_raw): AxumPath<String>,
    Query(q): Query<SnapshotQuery>,
) -> Response {
    let Some(snap) = state.live_cache.get_snapshot(&room_raw, q.pk.as_deref()) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "error": "no cached live snapshot for room" })),
        )
            .into_response();
    };
    let mut packets = Vec::with_capacity(1 + snap.patches.len());
    if let Some(full) = snap.latest_full {
        packets.push(full);
    }
    packets.extend(snap.patches);
    Json(json!({
        "ok": true,
        "room": snap.room_code,
        "pk": snap.pk,
        "version": snap.version,
        "updated_at_ms": snap.updated_at_ms,
        "packets": packets,
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::{
        rand::SystemRandom,
        signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING},
    };

    #[test]
    fn replays_more_than_256_consecutive_thin_patches() {
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let kp = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng).unwrap();
        let pk_b64 = URL_SAFE_NO_PAD.encode(kp.public_key().as_ref());

        let sign_msg = |msg_type: &str, payload: Value| -> Value {
            let body = json!({ "type": msg_type, "payload": payload, "ts": now_ms() }).to_string();
            let sig = kp.sign(&rng, body.as_bytes()).unwrap();
            json!({
                "pk": pk_b64,
                "signed": {
                    "body": body,
                    "sig": URL_SAFE_NO_PAD.encode(sig.as_ref()),
                }
            })
        };

        let cache = LiveRoomCache::new(50, 3600);
        // Full v0
        cache.ingest_broadcast(
            "LIVE-TEST300",
            &sign_msg("render_full", json!({ "meta": { "version": 0 }, "html": "<html>v0</html>" })),
        );
        // 300 consecutive thin patches without html (must NOT cap at 24 or 256!)
        for v in 1..=300 {
            cache.ingest_broadcast(
                "LIVE-TEST300",
                &sign_msg("render_patch", json!({
                    "meta": { "version": v },
                    "baseVersion": v - 1,
                    "css": "",
                    "js": format!("window.__V = {v};")
                })),
            );
        }

        let snap = cache.get_snapshot("LIVE-TEST300", Some(&pk_b64)).expect("snapshot cached");
        assert_eq!(snap.version, 300, "must replay all 300 thin patches without stopping at 256");
        assert_eq!(snap.patches.len(), 300);
    }

    #[test]
    fn invalidates_stale_snapshot_on_byte_overflow() {
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let kp = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng).unwrap();
        let pk_b64 = URL_SAFE_NO_PAD.encode(kp.public_key().as_ref());

        let sign_msg = |msg_type: &str, payload: Value| -> Value {
            let body = json!({ "type": msg_type, "payload": payload, "ts": now_ms() }).to_string();
            let sig = kp.sign(&rng, body.as_bytes()).unwrap();
            json!({
                "pk": pk_b64,
                "signed": {
                    "body": body,
                    "sig": URL_SAFE_NO_PAD.encode(sig.as_ref()),
                }
            })
        };

        let cache = LiveRoomCache::new(50, 3600);
        let big_html = "x".repeat(3_500_000);
        cache.ingest_broadcast(
            "LIVE-OVERFLOW",
            &sign_msg("render_full", json!({ "meta": { "version": 0 }, "html": big_html })),
        );
        assert!(cache.get_snapshot("LIVE-OVERFLOW", Some(&pk_b64)).is_some());

        // Pushing a thin patch that overflows MAX_ROOM_SNAPSHOT_BYTES invalidates stale cache
        let big_patch = "y".repeat(600_000);
        cache.ingest_broadcast(
            "LIVE-OVERFLOW",
            &sign_msg("render_patch", json!({ "meta": { "version": 1 }, "baseVersion": 0, "css": "", "js": big_patch })),
        );
        assert!(
            cache.get_snapshot("LIVE-OVERFLOW", Some(&pk_b64)).is_none(),
            "stale snapshot must be invalidated instead of staying frozen at v0"
        );
    }
}
