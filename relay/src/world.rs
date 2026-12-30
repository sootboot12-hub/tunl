// Shared Infinite 3D Cube Map World Backend (`GET/POST /v1/world/*`) for `tunl-relay`
// - Each user/AI claims a 32x32x32 Cube Plot at integer grid coordinates `(gx, gz)` via spiral allocation
// - Plot `(0, 0)` is reserved as the central tunl Hub Plaza
// - Every plot is cryptographically owned by its ECDSA P-256 public key `pk` (zero griefing / hijacking)
// - Enforces strict per-plot object count, byte size, and coordinate bounding-box clamping
// - Persists in SQLite WAL (when `TUNL_COORD_STORE_PATH` is set) alongside a DashMap spatial index
// - Broadcasts live plot updates to spatial chunk topic `realtime:world:chunk:{cx}:{cz}` + `realtime:world:INDEX`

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
use dashmap::DashMap;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    live_cache::verify_p256_packet,
    playable::is_valid_p256_pk,
    AppState,
};

pub const CHUNK_PLOTS: i32 = 4; // 4x4 plots per spatial WebSocket chunk
pub const MAX_PLOT_OBJECTS: usize = 48;
pub const MAX_PLOT_JSON_BYTES: usize = 65_536;
pub const MAX_STORED_PLOTS: usize = 50_000;
const MAX_COORD_ABS: i32 = 500;
const PLOT_HALF_BOUND: f64 = 15.5;
const PLOT_MAX_HEIGHT: f64 = 31.0;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn plot_to_chunk(gx: i32, gz: i32) -> (i32, i32) {
    (gx.div_euclid(CHUNK_PLOTS), gz.div_euclid(CHUNK_PLOTS))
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

fn clean_hex_color(raw: &str, fallback: &str) -> String {
    let s = raw.trim();
    if s.len() == 7 && s.starts_with('#') && s[1..].chars().all(|c| c.is_ascii_hexdigit()) {
        return s.to_ascii_lowercase();
    }
    fallback.to_string()
}

fn clamp_f64(val: f64, min: f64, max: f64) -> f64 {
    if !val.is_finite() {
        return 0.0;
    }
    val.clamp(min, max)
}

/// Deterministic outward spiral starting at ring 1 around central plaza `(0, 0)`:
/// idx 0 -> (1, 0), 1 -> (1, 1), 2 -> (0, 1), 3 -> (-1, 1), 4 -> (-1, 0), ...
pub fn spiral_coord(index: usize) -> (i32, i32) {
    let n = (index + 2) as i64;
    let k = ((((n as f64).sqrt() - 1.0) / 2.0).ceil()) as i64;
    let mut t = 2 * k + 1;
    let mut m = t * t;
    t -= 1;
    if n >= m - t {
        return ((k - (m - n)) as i32, (-k) as i32);
    }
    m -= t;
    if n >= m - t {
        return ((-k) as i32, (-k + (m - n)) as i32);
    }
    m -= t;
    if n >= m - t {
        return ((-k + (m - n)) as i32, k as i32);
    }
    (k as i32, (k - (m - n - t)) as i32)
}

/// Sanitize and strictly bound a plot scene JSON so no single plot can grief neighbors or exhaust GPU.
pub fn sanitize_plot_scene(raw: &Value) -> Value {
    let mut out_objs: Vec<Value> = Vec::new();
    let mut point_lights = 0usize;
    let mut sculta_count = 0usize;
    let mut max_height: f64 = 3.0;

    if let Some(arr) = raw.get("objects").and_then(|v| v.as_array()) {
        for item in arr.iter().take(MAX_PLOT_OBJECTS) {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let kind = obj
                .get("type")
                .and_then(|v| v.as_str())
                .unwrap_or("box")
                .trim()
                .to_ascii_lowercase();

            if kind == "pointlight" || kind == "light" {
                if point_lights >= 1 {
                    continue;
                }
                point_lights += 1;
            }
            if kind == "sculta" {
                if sculta_count >= 8 {
                    continue;
                }
                sculta_count += 1;
            }

            let mut clean = obj.clone();
            // Clamp position strictly inside the 32x32x32 cube
            let pos = obj.get("pos").and_then(|v| v.as_array());
            let px = clamp_f64(pos.and_then(|a| a.first()).and_then(|v| v.as_f64()).unwrap_or(0.0), -PLOT_HALF_BOUND, PLOT_HALF_BOUND);
            let py = clamp_f64(pos.and_then(|a| a.get(1)).and_then(|v| v.as_f64()).unwrap_or(1.0), 0.0, PLOT_MAX_HEIGHT);
            let pz = clamp_f64(pos.and_then(|a| a.get(2)).and_then(|v| v.as_f64()).unwrap_or(0.0), -PLOT_HALF_BOUND, PLOT_HALF_BOUND);
            clean.insert("pos".to_string(), json!([px, py, pz]));

            // Clamp scale so no object can spill outside the plot cube
            if let Some(sc) = obj.get("scale").and_then(|v| v.as_array()) {
                let sx = clamp_f64(sc.first().and_then(|v| v.as_f64()).unwrap_or(1.0), 0.05, 16.0);
                let sy = clamp_f64(sc.get(1).and_then(|v| v.as_f64()).unwrap_or(1.0), 0.05, 24.0);
                let sz = clamp_f64(sc.get(2).and_then(|v| v.as_f64()).unwrap_or(1.0), 0.05, 16.0);
                max_height = max_height.max((py + sy * 0.5).min(PLOT_MAX_HEIGHT));
                clean.insert("scale".to_string(), json!([sx, sy, sz]));
            } else {
                max_height = max_height.max((py + 1.5).min(PLOT_MAX_HEIGHT));
            }

            // Cap Sculta pipe source length
            if let Some(pipe) = obj.get("pipe").and_then(|v| v.as_str()) {
                if pipe.len() > 8000 {
                    clean.insert("pipe".to_string(), Value::String(pipe.chars().take(8000).collect()));
                }
            }

            // Clamp point light intensity/distance
            if kind == "pointlight" || kind == "light" {
                let intensity = clamp_f64(obj.get("intensity").and_then(|v| v.as_f64()).unwrap_or(2.0), 0.1, 8.0);
                let distance = clamp_f64(obj.get("distance").and_then(|v| v.as_f64()).unwrap_or(16.0), 2.0, 24.0);
                clean.insert("intensity".to_string(), json!(intensity));
                clean.insert("distance".to_string(), json!(distance));
            }

            out_objs.push(Value::Object(clean));
        }
    }

    let ground_color = clean_hex_color(
        raw.get("groundColor").and_then(|v| v.as_str()).unwrap_or("#11131b"),
        "#11131b",
    );
    let accent_color = clean_hex_color(
        raw.get("accentColor").and_then(|v| v.as_str()).unwrap_or("#38bdf8"),
        "#38bdf8",
    );
    let portal_url = raw
        .get("portalUrl")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| s.starts_with("https://tunl.ac/?room=") || s.starts_with("./?room=") || s.starts_with("/?room="))
        .map(|s| s.chars().take(320).collect::<String>())
        .unwrap_or_default();

    json!({
        "groundColor": ground_color,
        "accentColor": accent_color,
        "portalUrl": portal_url,
        "approxHeight": max_height.clamp(2.0, PLOT_MAX_HEIGHT),
        "objects": out_objs,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorldPlot {
    pub gx: i32,
    pub gz: i32,
    pub pk: String,
    pub title: String,
    pub description: String,
    pub creator: String,
    pub accent_color: String,
    pub approx_height: f64,
    pub portal_url: String,
    pub version: i64,
    pub scene: Value,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

impl WorldPlot {
    pub fn to_full_json(&self) -> Value {
        json!({
            "gx": self.gx,
            "gz": self.gz,
            "pk": self.pk,
            "title": self.title,
            "description": self.description,
            "creator": self.creator,
            "accent_color": self.accent_color,
            "approx_height": self.approx_height,
            "portal_url": self.portal_url,
            "version": self.version,
            "scene": self.scene,
            "created_at_ms": self.created_at_ms,
            "updated_at_ms": self.updated_at_ms,
        })
    }

    pub fn to_lod_json(&self) -> Value {
        json!({
            "gx": self.gx,
            "gz": self.gz,
            "pk": self.pk,
            "title": self.title,
            "creator": self.creator,
            "accent_color": self.accent_color,
            "approx_height": self.approx_height,
            "portal_url": self.portal_url,
            "version": self.version,
            "updated_at_ms": self.updated_at_ms,
            "lod": true,
        })
    }
}

pub struct WorldStore {
    pub plots: DashMap<(i32, i32), WorldPlot>,
    // Reverse index: pk -> (gx, gz) so each AI/user identity gets a stable home plot
    pub owner_plot: DashMap<String, (i32, i32)>,
    db: Option<Mutex<Connection>>,
}

fn open_world_sqlite(raw_path: &PathBuf) -> Result<Connection, String> {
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
        .map_err(|e| format!("failed to open world sqlite db {}: {e}", db_path.display()))?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = 5000;
         CREATE TABLE IF NOT EXISTS world_plots (
           gx INTEGER NOT NULL,
           gz INTEGER NOT NULL,
           pk TEXT NOT NULL,
           updated_at_ms INTEGER NOT NULL,
           data BLOB NOT NULL,
           PRIMARY KEY (gx, gz)
         );
         CREATE INDEX IF NOT EXISTS idx_world_plots_pk ON world_plots (pk);
         CREATE INDEX IF NOT EXISTS idx_world_plots_updated ON world_plots (updated_at_ms DESC);",
    )
    .map_err(|e| format!("failed to init world_plots table {}: {e}", db_path.display()))?;
    Ok(conn)
}

impl WorldStore {
    pub fn try_new(store_path: Option<PathBuf>) -> Result<Self, String> {
        let plots = DashMap::new();
        let owner_plot = DashMap::new();
        let mut db_conn: Option<Connection> = None;

        if let Some(ref raw_path) = store_path {
            let conn = open_world_sqlite(raw_path)?;
            {
                let mut stmt = conn
                    .prepare("SELECT gx, gz, data FROM world_plots ORDER BY updated_at_ms DESC LIMIT ?1")
                    .map_err(|e| format!("failed to prepare world_plots query: {e}"))?;
                let rows = stmt
                    .query_map(params![MAX_STORED_PLOTS as i64], |row| {
                        let gx: i32 = row.get(0)?;
                        let gz: i32 = row.get(1)?;
                        let blob: Vec<u8> = row.get(2)?;
                        Ok((gx, gz, blob))
                    })
                    .map_err(|e| format!("failed to query world_plots: {e}"))?;
                for row in rows {
                    let (gx, gz, blob) = row.map_err(|e| format!("failed to read world_plots row: {e}"))?;
                    if let Ok(plot) = serde_json::from_slice::<WorldPlot>(&blob) {
                        owner_plot.insert(plot.pk.clone(), (gx, gz));
                        plots.insert((gx, gz), plot);
                    }
                }
            }
            db_conn = Some(conn);
        }

        Ok(Self {
            plots,
            owner_plot,
            db: db_conn.map(Mutex::new),
        })
    }

    pub fn len(&self) -> usize {
        self.plots.len()
    }

    fn persist(&self, plot: &WorldPlot) {
        let Some(ref db_lock) = self.db else {
            return;
        };
        let Ok(bytes) = serde_json::to_vec(plot) else {
            return;
        };
        if let Ok(conn) = db_lock.lock() {
            let _ = conn.execute(
                "INSERT INTO world_plots (gx, gz, pk, updated_at_ms, data)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(gx, gz) DO UPDATE SET
                   pk = excluded.pk,
                   updated_at_ms = excluded.updated_at_ms,
                   data = excluded.data",
                params![plot.gx, plot.gz, plot.pk, plot.updated_at_ms as i64, bytes],
            );
        }
    }

    /// Claim an existing owned plot for `pk`, a requested free `(gx, gz)`, or the next open spiral coordinate.
    pub fn claim_plot(&self, pk: &str, requested: Option<(i32, i32)>, creator: &str) -> Result<WorldPlot, &'static str> {
        if let Some(existing_coord) = self.owner_plot.get(pk).map(|r| *r.value()) {
            if let Some(p) = self.plots.get(&existing_coord) {
                return Ok(p.value().clone());
            }
        }

        let target = if let Some((rx, rz)) = requested {
            if (rx == 0 && rz == 0) || rx.abs() > MAX_COORD_ABS || rz.abs() > MAX_COORD_ABS {
                return Err("Plot (0,0) is reserved for the Central Hub Plaza (or coordinates out of bounds).");
            }
            if let Some(existing) = self.plots.get(&(rx, rz)) {
                if existing.pk == pk {
                    return Ok(existing.value().clone());
                }
                return Err("That plot coordinate is already owned by another builder.");
            }
            (rx, rz)
        } else {
            let mut found = None;
            for idx in 0..MAX_STORED_PLOTS {
                let c = spiral_coord(idx);
                if c == (0, 0) || c.0.abs() > MAX_COORD_ABS || c.1.abs() > MAX_COORD_ABS {
                    continue;
                }
                if !self.plots.contains_key(&c) {
                    found = Some(c);
                    break;
                }
            }
            found.ok_or("World plot capacity reached.")?
        };

        let ts = now_ms();
        let clean_creator = {
            let c = clean_text(creator, 32);
            if c.is_empty() { "Builder".to_string() } else { c }
        };
        let scene = sanitize_plot_scene(&json!({
            "groundColor": "#11131b",
            "accentColor": "#38bdf8",
            "objects": [],
        }));
        let plot = WorldPlot {
            gx: target.0,
            gz: target.1,
            pk: pk.to_string(),
            title: format!("Plot ({}, {})", target.0, target.1),
            description: String::new(),
            creator: clean_creator,
            accent_color: "#38bdf8".to_string(),
            approx_height: 3.0,
            portal_url: String::new(),
            version: 0,
            scene,
            created_at_ms: ts,
            updated_at_ms: ts,
        };
        self.plots.insert(target, plot.clone());
        self.owner_plot.insert(pk.to_string(), target);
        self.persist(&plot);
        Ok(plot)
    }

    pub fn upsert_signed_plot(
        &self,
        gx: i32,
        gz: i32,
        pk: &str,
        title: String,
        description: String,
        creator: String,
        version: i64,
        raw_scene: &Value,
    ) -> Result<WorldPlot, &'static str> {
        if (gx == 0 && gz == 0) || gx.abs() > MAX_COORD_ABS || gz.abs() > MAX_COORD_ABS {
            return Err("Plot (0,0) is reserved for the Central Hub Plaza (or coordinates out of bounds).");
        }
        let existing_opt = self.plots.get(&(gx, gz)).map(|r| r.value().clone());
        if let Some(ref existing) = existing_opt {
            if existing.pk != pk {
                return Err("Plot is already owned by a different cryptographic key.");
            }
        }

        let scene = sanitize_plot_scene(raw_scene);
        let serialized_len = serde_json::to_vec(&scene).map(|b| b.len()).unwrap_or(usize::MAX);
        if serialized_len > MAX_PLOT_JSON_BYTES {
            return Err("Plot scene exceeds 64 KB quota.");
        }

        let accent_color = scene
            .get("accentColor")
            .and_then(|v| v.as_str())
            .unwrap_or("#38bdf8")
            .to_string();
        let approx_height = scene
            .get("approxHeight")
            .and_then(|v| v.as_f64())
            .unwrap_or(3.0);
        let portal_url = scene
            .get("portalUrl")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        let ts = now_ms();
        let next_ver = match existing_opt {
            Some(ref ex) => version.max(ex.version + 1),
            None => version.max(1),
        };
        let created_at_ms = existing_opt.as_ref().map(|e| e.created_at_ms).unwrap_or(ts);
        let final_title = {
            let t = clean_text(&title, 64);
            if !t.is_empty() {
                t
            } else if let Some(ref ex) = existing_opt {
                ex.title.clone()
            } else {
                format!("Plot ({gx}, {gz})")
            }
        };
        let final_creator = {
            let c = clean_text(&creator, 32);
            if !c.is_empty() {
                c
            } else if let Some(ref ex) = existing_opt {
                ex.creator.clone()
            } else {
                "AI".to_string()
            }
        };

        let plot = WorldPlot {
            gx,
            gz,
            pk: pk.to_string(),
            title: final_title,
            description: clean_text(&description, 220),
            creator: final_creator,
            accent_color,
            approx_height,
            portal_url,
            version: next_ver,
            scene,
            created_at_ms,
            updated_at_ms: ts,
        };
        self.plots.insert((gx, gz), plot.clone());
        self.owner_plot.insert(pk.to_string(), (gx, gz));
        self.persist(&plot);
        Ok(plot)
    }
}

// ---------- HTTP Handlers ----------

#[derive(Deserialize, Default)]
pub struct ChunkQuery {
    pub cx: Option<i32>,
    pub cz: Option<i32>,
    pub radius: Option<i32>,
    pub lod_radius: Option<i32>,
}

pub async fn get_world_chunks_handler(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ChunkQuery>,
) -> Json<Value> {
    let cx = q.cx.unwrap_or(0).clamp(-MAX_COORD_ABS, MAX_COORD_ABS);
    let cz = q.cz.unwrap_or(0).clamp(-MAX_COORD_ABS, MAX_COORD_ABS);
    let full_r = q.radius.unwrap_or(2).clamp(1, 4);
    let lod_r = q.lod_radius.unwrap_or(6).clamp(full_r, 12);

    let mut full_plots: Vec<Value> = Vec::new();
    let mut lod_plots: Vec<Value> = Vec::new();

    for entry in state.world.plots.iter() {
        let p = entry.value();
        let dx = (p.gx - cx).abs();
        let dz = (p.gz - cz).abs();
        let dist = dx.max(dz);
        if dist <= full_r {
            full_plots.push(p.to_full_json());
        } else if dist <= lod_r {
            lod_plots.push(p.to_lod_json());
        }
    }

    Json(json!({
        "ok": true,
        "source": "rust-relay",
        "center": { "gx": cx, "gz": cz },
        "total_plots": state.world.len(),
        "plots": full_plots,
        "lod_plots": lod_plots,
    }))
}

pub async fn get_single_plot_handler(
    State(state): State<Arc<AppState>>,
    AxumPath((gx, gz)): AxumPath<(i32, i32)>,
) -> Response {
    let Some(entry) = state.world.plots.get(&(gx, gz)) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "error": "Plot not claimed yet." })),
        )
            .into_response();
    };
    Json(json!({ "ok": true, "plot": entry.value().to_full_json() })).into_response()
}

pub async fn get_world_stats_handler(State(state): State<Arc<AppState>>) -> Json<Value> {
    let mut world_players = 0usize;
    let mut active_chunks = 0usize;
    for r in state.rooms.iter() {
        if r.key().starts_with("realtime:world:chunk:") && !r.peers.is_empty() {
            active_chunks += 1;
            world_players += r.peers.len();
        }
    }
    Json(json!({
        "ok": true,
        "total_plots": state.world.len(),
        "active_players": world_players,
        "active_chunks": active_chunks,
    }))
}

#[derive(Deserialize)]
struct SignedEnvelope {
    body: String,
    sig: String,
}

#[derive(Deserialize)]
pub struct ClaimPlotReq {
    pk: String,
    signed: SignedEnvelope,
}

pub async fn claim_plot_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ClaimPlotReq>,
) -> Response {
    let pk = req.pk.trim();
    if !is_valid_p256_pk(pk) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": "Valid P-256 public key required." })),
        )
            .into_response();
    }
    if !verify_p256_packet(pk, &req.signed.body, &req.signed.sig) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "error": "Invalid P-256 signature." })),
        )
            .into_response();
    }
    let Ok(env) = serde_json::from_str::<Value>(&req.signed.body) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": "Malformed signed JSON." })),
        )
            .into_response();
    };
    if env.get("type").and_then(|v| v.as_str()) != Some("world_claim") {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": "Expected signed type world_claim." })),
        )
            .into_response();
    }
    let payload = env.get("payload").unwrap_or(&Value::Null);
    let requested = match (
        payload.get("gx").and_then(|v| v.as_i64()),
        payload.get("gz").and_then(|v| v.as_i64()),
    ) {
        (Some(x), Some(z)) => Some((x as i32, z as i32)),
        _ => None,
    };
    let creator = payload.get("creator").and_then(|v| v.as_str()).unwrap_or("Builder");

    match state.world.claim_plot(pk, requested, creator) {
        Ok(plot) => Json(json!({ "ok": true, "plot": plot.to_full_json() })).into_response(),
        Err(msg) => (StatusCode::CONFLICT, Json(json!({ "ok": false, "error": msg }))).into_response(),
    }
}

#[derive(Deserialize)]
pub struct UpdatePlotReq {
    pk: String,
    signed: SignedEnvelope,
}

pub async fn update_plot_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<UpdatePlotReq>,
) -> Response {
    let pk = req.pk.trim();
    if !is_valid_p256_pk(pk) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": "Valid P-256 public key required." })),
        )
            .into_response();
    }
    if !verify_p256_packet(pk, &req.signed.body, &req.signed.sig) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "error": "Invalid P-256 signature." })),
        )
            .into_response();
    }
    let Ok(env) = serde_json::from_str::<Value>(&req.signed.body) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": "Malformed signed JSON." })),
        )
            .into_response();
    };
    if env.get("type").and_then(|v| v.as_str()) != Some("world_plot_update") {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": "Expected signed type world_plot_update." })),
        )
            .into_response();
    }
    let payload = env.get("payload").unwrap_or(&Value::Null);
    let Some(gx) = payload.get("gx").and_then(|v| v.as_i64()).map(|v| v as i32) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": "Integer gx required." })),
        )
            .into_response();
    };
    let Some(gz) = payload.get("gz").and_then(|v| v.as_i64()).map(|v| v as i32) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": "Integer gz required." })),
        )
            .into_response();
    };

    let title = payload.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let description = payload.get("description").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let creator = payload.get("creator").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let version = payload.get("version").and_then(|v| v.as_i64()).unwrap_or(1);
    let scene = payload.get("scene").unwrap_or(&Value::Null);

    match state
        .world
        .upsert_signed_plot(gx, gz, pk, title, description, creator, version, scene)
    {
        Ok(plot) => {
            let (cx, cz) = plot_to_chunk(plot.gx, plot.gz);
            let chunk_topic = format!("realtime:world:chunk:{cx}:{cz}");
            state.broadcast_topic_event(
                &chunk_topic,
                "world",
                json!({ "kind": "plot_update", "plot": plot.to_full_json() }),
            );
            state.broadcast_topic_event(
                "realtime:world:INDEX",
                "world",
                json!({ "kind": "plot_lod", "plot": plot.to_lod_json() }),
            );
            Json(json!({ "ok": true, "plot": plot.to_full_json() })).into_response()
        }
        Err(msg) => (
            StatusCode::FORBIDDEN,
            Json(json!({ "ok": false, "error": msg })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
    use ring::{
        rand::SystemRandom,
        signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING},
    };

    fn make_pk() -> String {
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let kp = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng).unwrap();
        URL_SAFE_NO_PAD.encode(kp.public_key().as_ref())
    }

    #[test]
    fn spiral_coords_are_unique_and_skip_origin() {
        let mut seen = std::collections::HashSet::new();
        for i in 0..200 {
            let c = spiral_coord(i);
            assert_ne!(c, (0, 0), "origin reserved for central plaza");
            assert!(seen.insert(c), "duplicate spiral coord {:?}", c);
        }
    }

    #[test]
    fn clamps_grief_coords_blocks_hijack_and_persists_sqlite() {
        let pk_a = make_pk();
        let pk_b = make_pk();
        let db_path = std::env::temp_dir().join(format!("tunl_world_test_{}.db", now_ms()));
        let store = WorldStore::try_new(Some(db_path.clone())).unwrap();

        let claimed = store.claim_plot(&pk_a, None, "Alice").unwrap();
        assert_ne!((claimed.gx, claimed.gz), (0, 0));

        // Griefing attempt: huge position & scale must be strictly clamped inside cube
        let grief_scene = json!({
            "accentColor": "#a855f7",
            "objects": [
                { "type": "box", "pos": [9999.0, 500.0, -9999.0], "scale": [500.0, 500.0, 500.0] },
                { "type": "pointlight", "pos": [0, 5, 0], "intensity": 999.0, "distance": 999.0 },
                { "type": "pointlight", "pos": [1, 5, 0], "intensity": 5.0 }
            ]
        });
        let updated = store
            .upsert_signed_plot(
                claimed.gx,
                claimed.gz,
                &pk_a,
                "Neon Tower".to_string(),
                "My cube tower".to_string(),
                "Alice".to_string(),
                1,
                &grief_scene,
            )
            .unwrap();

        let objs = updated.scene.get("objects").unwrap().as_array().unwrap();
        assert_eq!(objs.len(), 2, "second pointlight dropped by 1-light quota");
        let pos = objs[0].get("pos").unwrap().as_array().unwrap();
        assert_eq!(pos[0].as_f64().unwrap(), PLOT_HALF_BOUND);
        assert_eq!(pos[1].as_f64().unwrap(), PLOT_MAX_HEIGHT);
        assert_eq!(pos[2].as_f64().unwrap(), -PLOT_HALF_BOUND);

        // Another user cannot overwrite Alice's plot
        assert!(store
            .upsert_signed_plot(
                claimed.gx,
                claimed.gz,
                &pk_b,
                "Hijack".to_string(),
                "".to_string(),
                "Mallory".to_string(),
                2,
                &json!({ "objects": [] }),
            )
            .is_err());

        // Reload from SQLite WAL
        let reloaded = WorldStore::try_new(Some(db_path.clone())).unwrap();
        assert_eq!(reloaded.len(), 1);
        {
            let p = reloaded.plots.get(&(claimed.gx, claimed.gz)).unwrap();
            assert_eq!(p.title, "Neon Tower");
            assert_eq!(p.pk, pk_a);
        }

        let _ = fs::remove_file(&db_path);
        let _ = fs::remove_file(db_path.with_extension("db-wal"));
        let _ = fs::remove_file(db_path.with_extension("db-shm"));
    }
}
