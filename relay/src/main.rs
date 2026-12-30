// tunl-relay — Standalone high-performance WebSocket + Control Plane relay for tunlMP
// Drop-in wire-compatible replacement for Supabase Realtime + mp-gate.
// Handles 10,000+ concurrent players in <50 MB RAM on a single $5/mo VPS.

mod coord;
mod live_cache;
mod playable;
mod world;
mod builds;

use std::{
    collections::{HashMap, HashSet},
    env,
    net::SocketAddr,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use axum::{
    extract::{
        ws::{Message, Utf8Bytes, WebSocket, WebSocketUpgrade},
        Query, State,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use dashmap::DashMap;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::sync::mpsc;
use tower_http::{
    cors::{Any, CorsLayer},
    services::ServeDir,
};

const HTTP_SESSION_TTL_MS: u64 = 90_000;
const OUTBOUND_QUEUE_CAP: usize = 128;

#[derive(Clone)]
struct Config {
    host: String,
    port: u16,
    region: String,
    public_ws_url: Option<String>,
    default_max_ccu: usize,
    game_limits: HashMap<String, usize>,
    max_msg_bytes: usize,
    rate_per_sec: f64,
    rate_burst: f64,
    idle_timeout: Duration,
    public_web_url: String,
    coord_store_path: Option<PathBuf>,
    web_dir: Option<PathBuf>,
    live_cache_max_rooms: usize,
    live_cache_ttl_secs: u64,
}

impl Config {
    fn from_env() -> Self {
        let mut cli_bind: Option<String> = None;
        let mut cli_web_dir: Option<String> = None;
        let args: Vec<String> = env::args().skip(1).collect();
        let mut i = 0;
        while i < args.len() {
            match args[i].as_str() {
                "--bind" if i + 1 < args.len() => {
                    cli_bind = Some(args[i + 1].clone());
                    i += 2;
                }
                "--web-dir" if i + 1 < args.len() => {
                    cli_web_dir = Some(args[i + 1].clone());
                    i += 2;
                }
                _ => {
                    if let Some(v) = args[i].strip_prefix("--bind=") {
                        cli_bind = Some(v.to_string());
                    } else if let Some(v) = args[i].strip_prefix("--web-dir=") {
                        cli_web_dir = Some(v.to_string());
                    }
                    i += 1;
                }
            }
        }

        let mut host = env::var("HOST").unwrap_or_else(|_| "0.0.0.0".to_string());
        let mut port = env::var("PORT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(8080);
        if let Some(bind) = cli_bind {
            if let Some((h, p)) = bind.rsplit_once(':') {
                if !h.is_empty() {
                    host = h.to_string();
                }
                if let Ok(parsed) = p.parse::<u16>() {
                    port = parsed;
                }
            }
        }
        let region = env::var("TUNL_REGION")
            .or_else(|_| env::var("FLY_REGION"))
            .unwrap_or_else(|_| "local".to_string());
        let public_ws_url = env::var("TUNL_PUBLIC_WS_URL")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let default_max_ccu = env::var("TUNL_DEFAULT_MAX_CCU")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(20);
        let game_limits = env::var("TUNL_GAME_LIMITS")
            .ok()
            .and_then(|raw| serde_json::from_str::<HashMap<String, usize>>(&raw).ok())
            .unwrap_or_default();
        let max_msg_bytes = env::var("TUNL_MAX_MSG_BYTES")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(65_536);
        let rate_per_sec = env::var("TUNL_RATE_PER_SEC")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(60.0);
        let rate_burst = env::var("TUNL_RATE_BURST")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(120.0);
        let idle_timeout_secs = env::var("TUNL_IDLE_TIMEOUT_SECS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(75);
        let public_web_url = env::var("TUNL_PUBLIC_WEB_URL")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "https://tunl.ac".to_string());
        let coord_store_path = env::var("TUNL_COORD_STORE_PATH")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let web_dir = cli_web_dir
            .or_else(|| env::var("TUNL_WEB_DIR").ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let live_cache_max_rooms = env::var("TUNL_LIVE_CACHE_MAX_ROOMS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(500);
        let live_cache_ttl_secs = env::var("TUNL_LIVE_CACHE_TTL_SECS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(86_400);

        Self {
            host,
            port,
            region,
            public_ws_url,
            default_max_ccu,
            game_limits,
            max_msg_bytes,
            rate_per_sec,
            rate_burst,
            idle_timeout: Duration::from_secs(idle_timeout_secs),
            public_web_url,
            coord_store_path,
            web_dir,
            live_cache_max_rooms,
            live_cache_ttl_secs,
        }
    }

    fn limit_for_game(&self, game_id: &str) -> (usize, &'static str) {
        if let Some(&cap) = self.game_limits.get(game_id) {
            (cap, "custom")
        } else {
            (self.default_max_ccu, "free")
        }
    }
}

struct PeerEntry {
    tx: mpsc::Sender<Message>,
    broadcast_self: bool,
    broadcast_ack: bool,
    presence_key: String,
    presence_meta: Option<Value>,
    phx_ref: String,
}

struct RoomState {
    game_id: String,
    room_code: String,
    peers: HashMap<u64, PeerEntry>,
}

#[derive(Default)]
struct PlayerLease {
    ws_conns: HashSet<u64>,
    http_last_seen_ms: Option<u64>,
    room_code: String,
}

impl PlayerLease {
    fn is_active(&self, now_ms: u64) -> bool {
        if !self.ws_conns.is_empty() {
            return true;
        }
        self.http_last_seen_ms
            .map(|ts| now_ms.saturating_sub(ts) <= HTTP_SESSION_TTL_MS)
            .unwrap_or(false)
    }
}

struct GameState {
    game_id: String,
    engine: String,
    total_joins: u64,
    last_seen_ms: u64,
    players: HashMap<String, PlayerLease>,
}

impl GameState {
    fn new(game_id: String, engine: String, now_ms: u64) -> Self {
        Self {
            game_id,
            engine,
            total_joins: 0,
            last_seen_ms: now_ms,
            players: HashMap::new(),
        }
    }

    fn prune_expired(&mut self, now_ms: u64) {
        self.players.retain(|_, lease| lease.is_active(now_ms));
    }

    fn active_ccu(&self, now_ms: u64) -> usize {
        self.players.values().filter(|l| l.is_active(now_ms)).count()
    }
}

pub(crate) struct AppState {
    config: Config,
    rooms: DashMap<String, RoomState>,
    games: DashMap<String, GameState>,
    pub(crate) coord: coord::CoordStore,
    pub(crate) live_cache: live_cache::LiveRoomCache,
    pub(crate) playable: playable::PlayableStore,
    pub(crate) world: world::WorldStore,
    pub(crate) builds: builds::Builds,
    next_conn_id: AtomicU64,
    started_at: Instant,
    total_messages: AtomicU64,
}

impl AppState {
    fn try_new(config: Config) -> Result<Self, String> {
        let coord = coord::CoordStore::try_new(config.public_web_url.clone(), config.coord_store_path.clone())?;
        let live_cache = live_cache::LiveRoomCache::new(
            config.live_cache_max_rooms,
            config.live_cache_ttl_secs,
        );
        let playable = playable::PlayableStore::try_new(
            config.public_web_url.clone(),
            config.coord_store_path.clone(),
        )?;
        let world = world::WorldStore::try_new(config.coord_store_path.clone())?;
        let builds = builds::Builds::new(config.coord_store_path.clone())?;
        Ok(Self {
            config,
            rooms: DashMap::new(),
            games: DashMap::new(),
            coord,
            live_cache,
            playable,
            world,
            builds,
            next_conn_id: AtomicU64::new(1),
            started_at: Instant::now(),
            total_messages: AtomicU64::new(0),
        })
    }

    pub(crate) fn broadcast_topic_event(&self, topic: &str, event: &str, payload: Value) {
        self.total_messages.fetch_add(1, Ordering::Relaxed);
        let out_msg = make_text_msg(&json!({
            "topic": topic,
            "event": "broadcast",
            "payload": {
                "type": "broadcast",
                "event": event,
                "payload": payload,
            },
            "ref": Value::Null,
        }));
        if let Some(room) = self.rooms.get(topic) {
            for peer in room.peers.values() {
                let _ = peer.tx.try_send(out_msg.clone());
            }
        }
    }

    fn resolve_ws_url(&self, headers: &HeaderMap, game_id: &str, room_code: &str) -> String {
        let base = if let Some(ref custom) = self.config.public_ws_url {
            custom.clone()
        } else {
            let host = headers
                .get("x-forwarded-host")
                .or_else(|| headers.get("host"))
                .and_then(|v| v.to_str().ok())
                .unwrap_or("localhost:8080");
            let proto = headers
                .get("x-forwarded-proto")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("http");
            let ws_scheme = if proto.eq_ignore_ascii_case("https") {
                "wss"
            } else {
                "ws"
            };
            format!("{ws_scheme}://{host}/ws")
        };
        let sep = if base.contains('?') { '&' } else { '?' };
        format!("{base}{sep}room=mp:{game_id}:{room_code}")
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn clean_slug(raw: &str, fallback: &str, max_len: usize) -> String {
    let mut out = String::with_capacity(raw.len().min(max_len));
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() || lower == '_' || lower == '-' {
            out.push(lower);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= max_len {
            break;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

fn clean_room(raw: &str) -> String {
    let s: String = raw
        .trim()
        .chars()
        .map(|c| c.to_ascii_uppercase())
        .filter(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || *c == '_' || *c == '-')
        .take(24)
        .collect();
    if s.is_empty() {
        "LOBBY".to_string()
    } else {
        s
    }
}

fn is_mp_topic(topic: &str) -> bool {
    !topic.starts_with("realtime:a2a:")
        && !topic.starts_with("a2a:")
        && !topic.starts_with("realtime:live:")
        && !topic.starts_with("live:")
        && !topic.starts_with("realtime:world:")
        && !topic.starts_with("world:")
}

fn parse_topic(topic: &str) -> (String, String) {
    if let Some(rest) = topic.strip_prefix("realtime:world:").or_else(|| topic.strip_prefix("world:")) {
        return ("world-cube".to_string(), clean_room(rest));
    }
    if let Some(rest) = topic.strip_prefix("realtime:live:").or_else(|| topic.strip_prefix("live:")) {
        return (format!("live-{}", clean_room(rest).to_ascii_lowercase()), clean_room(rest));
    }
    if let Some(rest) = topic.strip_prefix("realtime:a2a:").or_else(|| topic.strip_prefix("a2a:")) {
        return (format!("a2a-{}", clean_room(rest).to_ascii_lowercase()), clean_room(rest));
    }
    let stripped = topic
        .strip_prefix("realtime:mp:")
        .or_else(|| topic.strip_prefix("mp:"))
        .unwrap_or(topic);
    if let Some((g, r)) = stripped.split_once(':') {
        (clean_slug(g, "default-game", 40), clean_room(r))
    } else {
        (clean_slug(stripped, "default-game", 40), "LOBBY".to_string())
    }
}

fn format_iso_utc(ms: u64) -> String {
    // Simple RFC3339-like epoch seconds string or ISO timestamp without extra crates
    let secs = ms / 1000;
    format!("{secs}")
}

// --- Token Bucket Rate Limiter (per socket) ---
struct RateLimiter {
    tokens: f64,
    last: Instant,
    rate: f64,
    burst: f64,
}

impl RateLimiter {
    fn new(rate: f64, burst: f64) -> Self {
        Self {
            tokens: burst,
            last: Instant::now(),
            rate,
            burst,
        }
    }

    fn allow(&mut self) -> bool {
        if self.rate <= 0.0 {
            return true;
        }
        let now = Instant::now();
        let dt = now.duration_since(self.last).as_secs_f64();
        self.last = now;
        self.tokens = (self.tokens + dt * self.rate).min(self.burst);
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

// --- HTTP Control Plane Endpoints ---

#[derive(Deserialize, Default)]
struct ConnectReq {
    game_id: Option<String>,
    room_code: Option<String>,
    player_id: Option<String>,
    engine: Option<String>,
}

#[derive(Deserialize, Default)]
struct HeartbeatReq {
    game_id: Option<String>,
    room_code: Option<String>,
    player_id: Option<String>,
    engine: Option<String>,
}

#[derive(Serialize)]
struct RecentGameSummary {
    game_id: String,
    engine: String,
    plan: String,
    total_joins: u64,
    last_seen: String,
}

async fn health_handler(State(state): State<Arc<AppState>>) -> Json<Value> {
    let ts = now_ms();
    let mut active_players = 0usize;
    for g in state.games.iter() {
        active_players += g.active_ccu(ts);
    }
    Json(json!({
        "ok": true,
        "service": "tunl-relay",
        "engine": "rust",
        "region": state.config.region,
        "active_players": active_players,
        "active_rooms": state.rooms.len(),
        "coord_rooms": state.coord.rooms.len(),
        "cached_live_rooms": state.live_cache.len(),
        "playable_links": state.playable.len(),
        "world_plots": state.world.len(),
        "games_count": state.games.len(),
        "total_messages": state.total_messages.load(Ordering::Relaxed),
        "uptime_s": state.started_at.elapsed().as_secs(),
    }))
}

async fn stats_handler(State(state): State<Arc<AppState>>) -> Json<Value> {
    let ts = now_ms();
    let mut active_players = 0usize;
    let mut active_rooms_set: HashSet<String> = HashSet::new();
    let mut total_joins = 0u64;
    let mut recent: Vec<(u64, RecentGameSummary)> = Vec::new();

    for entry in state.games.iter() {
        let g = entry.value();
        total_joins += g.total_joins;
        for lease in g.players.values() {
            if lease.is_active(ts) {
                active_players += 1;
                active_rooms_set.insert(format!("{}:{}", g.game_id, lease.room_code));
            }
        }
        let (_, plan) = state.config.limit_for_game(&g.game_id);
        recent.push((
            g.last_seen_ms,
            RecentGameSummary {
                game_id: g.game_id.clone(),
                engine: g.engine.clone(),
                plan: plan.to_string(),
                total_joins: g.total_joins,
                last_seen: format_iso_utc(g.last_seen_ms),
            },
        ));
    }

    for r in state.rooms.iter() {
        if !r.peers.is_empty() {
            active_rooms_set.insert(format!("{}:{}", r.game_id, r.room_code));
        }
    }

    recent.sort_by(|a, b| b.0.cmp(&a.0));
    let recent_games: Vec<RecentGameSummary> = recent.into_iter().take(8).map(|(_, s)| s).collect();

    Json(json!({
        "ok": true,
        "games_count": state.games.len(),
        "active_players": active_players,
        "active_rooms": active_rooms_set.len(),
        "total_joins": total_joins,
        "recent_games": recent_games,
    }))
}

async fn connect_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<ConnectReq>,
) -> Response {
    let ts = now_ms();
    let game_id = clean_slug(body.game_id.as_deref().unwrap_or(""), "default-game", 40);
    let room_code = clean_room(body.room_code.as_deref().unwrap_or("LOBBY"));
    let fallback_pid = format!("p_{}", state.next_conn_id.fetch_add(1, Ordering::Relaxed));
    let player_id = clean_slug(body.player_id.as_deref().unwrap_or(""), &fallback_pid, 36);
    let engine = clean_slug(body.engine.as_deref().unwrap_or(""), "web", 20);
    let (max_ccu, plan) = state.config.limit_for_game(&game_id);

    let mut game = state
        .games
        .entry(game_id.clone())
        .or_insert_with(|| GameState::new(game_id.clone(), engine.clone(), ts));
    game.prune_expired(ts);
    game.engine = engine;
    game.last_seen_ms = ts;

    let already_active = game
        .players
        .get(&player_id)
        .map(|l| l.is_active(ts))
        .unwrap_or(false);
    let current_ccu = game.active_ccu(ts);

    if max_ccu > 0 && !already_active && current_ccu >= max_ccu {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({
                "allowed": false,
                "error": format!("Game '{}' reached the {} limit ({} concurrent players).", game_id, plan, max_ccu),
                "active_ccu": current_ccu,
                "max_ccu": max_ccu,
                "plan": plan,
            })),
        )
            .into_response();
    }

    let lease = game.players.entry(player_id).or_default();
    lease.http_last_seen_ms = Some(ts);
    lease.room_code = room_code.clone();
    game.total_joins += 1;
    let active_ccu = game.active_ccu(ts);
    drop(game);

    let topic = format!("realtime:mp:{game_id}:{room_code}");
    let ws_url = state.resolve_ws_url(&headers, &game_id, &room_code);

    (
        StatusCode::OK,
        Json(json!({
            "allowed": true,
            "game_id": game_id,
            "room_code": room_code,
            "topic": topic,
            "ws_url": ws_url,
            "active_ccu": active_ccu,
            "max_ccu": max_ccu,
            "plan": plan,
        })),
    )
        .into_response()
}

async fn heartbeat_handler(
    State(state): State<Arc<AppState>>,
    Json(body): Json<HeartbeatReq>,
) -> Response {
    let ts = now_ms();
    let game_id = clean_slug(body.game_id.as_deref().unwrap_or(""), "default-game", 40);
    let room_code = clean_room(body.room_code.as_deref().unwrap_or("LOBBY"));
    let player_id = clean_slug(body.player_id.as_deref().unwrap_or(""), "", 36);
    if player_id.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "player_id required" })),
        )
            .into_response();
    }
    let engine = clean_slug(body.engine.as_deref().unwrap_or(""), "web", 20);

    let mut game = state
        .games
        .entry(game_id.clone())
        .or_insert_with(|| GameState::new(game_id.clone(), engine.clone(), ts));
    game.last_seen_ms = ts;
    let lease = game.players.entry(player_id).or_default();
    lease.http_last_seen_ms = Some(ts);
    lease.room_code = room_code;

    (StatusCode::OK, Json(json!({ "ok": true }))).into_response()
}

// --- WebSocket Handler (Phoenix Realtime Wire Protocol) ---

#[derive(Deserialize, Default)]
struct WsQuery {
    #[allow(dead_code)]
    room: Option<String>,
    #[allow(dead_code)]
    vsn: Option<String>,
}

#[derive(Deserialize)]
struct ClientFrame {
    topic: String,
    event: String,
    #[serde(default)]
    payload: Value,
    #[serde(default)]
    r#ref: Option<Value>,
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    Query(_q): Query<WsQuery>,
    State(state): State<Arc<AppState>>,
) -> Response {
    let max_bytes = state.config.max_msg_bytes;
    ws.max_message_size(max_bytes)
        .max_frame_size(max_bytes)
        .on_upgrade(move |socket| handle_socket(socket, state))
}

fn make_text_msg(val: &Value) -> Message {
    let s = serde_json::to_string(val).unwrap_or_else(|_| "{}".to_string());
    Message::Text(Utf8Bytes::from(s))
}

fn send_reply(tx: &mpsc::Sender<Message>, topic: &str, status: &str, response: Value, msg_ref: Option<Value>) {
    let frame = json!({
        "topic": topic,
        "event": "phx_reply",
        "payload": {
            "status": status,
            "response": response,
        },
        "ref": msg_ref,
    });
    let _ = tx.try_send(make_text_msg(&frame));
}

fn build_presence_state(peers: &HashMap<u64, PeerEntry>) -> Value {
    let mut map = Map::new();
    for peer in peers.values() {
        if let Some(ref meta) = peer.presence_meta {
            map.insert(peer.presence_key.clone(), json!({ "metas": [meta] }));
        }
    }
    Value::Object(map)
}

fn enrich_meta(raw: &Value, phx_ref: &str) -> Value {
    let mut obj = match raw {
        Value::Object(m) => m.clone(),
        _ => Map::new(),
    };
    obj.insert("phx_ref".to_string(), Value::String(phx_ref.to_string()));
    Value::Object(obj)
}

fn leave_topic(state: &AppState, conn_id: u64, topic: &str) {
    let mut departed: Option<(String, String, Option<Value>)> = None;
    let mut targets: Vec<mpsc::Sender<Message>> = Vec::new();
    let mut should_remove_room = false;

    if let Some(mut room) = state.rooms.get_mut(topic) {
        if let Some(peer) = room.peers.remove(&conn_id) {
            departed = Some((room.game_id.clone(), peer.presence_key, peer.presence_meta));
            if !room.peers.is_empty() {
                targets = room.peers.values().map(|p| p.tx.clone()).collect();
            } else {
                should_remove_room = true;
            }
        }
    }

    if should_remove_room {
        state.rooms.remove_if(topic, |_, r| r.peers.is_empty());
    }

    if let Some((game_id, presence_key, maybe_meta)) = departed {
        if let Some(mut game) = state.games.get_mut(&game_id) {
            let lease_key = clean_slug(&presence_key, "", 36);
            if let Some(lease) = game.players.get_mut(&lease_key) {
                lease.ws_conns.remove(&conn_id);
                // Clear HTTP lease on clean WS disconnect so leaving frees CCU immediately
                if lease.ws_conns.is_empty() {
                    lease.http_last_seen_ms = None;
                }
            }
            game.prune_expired(now_ms());
        }

        if let Some(meta) = maybe_meta {
            if !targets.is_empty() {
                let mut leaves = Map::new();
                leaves.insert(presence_key, json!({ "metas": [meta] }));
                let diff = make_text_msg(&json!({
                    "topic": topic,
                    "event": "presence_diff",
                    "payload": {
                        "joins": {},
                        "leaves": Value::Object(leaves),
                    },
                    "ref": Value::Null,
                }));
                for tx in targets {
                    let _ = tx.try_send(diff.clone());
                }
            }
        }
    }
}

async fn handle_socket(socket: WebSocket, state: Arc<AppState>) {
    let conn_id = state.next_conn_id.fetch_add(1, Ordering::Relaxed);
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<Message>(OUTBOUND_QUEUE_CAP);

    let writer = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            if ws_tx.send(msg).await.is_err() {
                break;
            }
        }
    });

    let mut joined_topics: HashSet<String> = HashSet::new();
    let mut limiter = RateLimiter::new(state.config.rate_per_sec, state.config.rate_burst);
    let idle_timeout = state.config.idle_timeout;

    loop {
        let next = tokio::time::timeout(idle_timeout, ws_rx.next()).await;
        let msg = match next {
            Ok(Some(Ok(m))) => m,
            Ok(Some(Err(_))) | Ok(None) | Err(_) => break,
        };

        match msg {
            Message::Ping(data) => {
                let _ = out_tx.try_send(Message::Pong(data));
                continue;
            }
            Message::Pong(_) => continue,
            Message::Close(_) => break,
            Message::Binary(_) => continue,
            Message::Text(raw_text) => {
                if raw_text.len() > state.config.max_msg_bytes {
                    continue;
                }
                if !limiter.allow() {
                    continue;
                }

                let frame: ClientFrame = match serde_json::from_str(&raw_text) {
                    Ok(f) => f,
                    Err(_) => continue,
                };

                // 1. Phoenix heartbeat
                if frame.topic == "phoenix" && frame.event == "heartbeat" {
                    send_reply(&out_tx, "phoenix", "ok", json!({}), frame.r#ref);
                    continue;
                }

                // 2. Join room (`phx_join`)
                if frame.event == "phx_join" {
                    let topic = frame.topic.trim().to_string();
                    if topic.is_empty() || topic.len() > 120 {
                        send_reply(
                            &out_tx,
                            &topic,
                            "error",
                            json!({ "reason": "invalid topic" }),
                            frame.r#ref,
                        );
                        continue;
                    }

                    let (game_id, room_code) = parse_topic(&topic);
                    let broadcast_self = frame
                        .payload
                        .pointer("/config/broadcast/self")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let broadcast_ack = frame
                        .payload
                        .pointer("/config/broadcast/ack")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let raw_key = frame
                        .payload
                        .pointer("/config/presence/key")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    let fallback_key = format!("p_{conn_id}");
                    let presence_key = if raw_key.is_empty() {
                        fallback_key.clone()
                    } else {
                        raw_key.chars().take(48).collect()
                    };
                    let lease_key = clean_slug(&presence_key, &fallback_key, 36);
                    let phx_ref = format!("r_{conn_id}_{}", now_ms() % 1_000_000);

                    // Enforce per-game CCU cap for multiplayer (`mp:`) topics; live/a2a rooms scale independently
                    if is_mp_topic(&topic) {
                        let ts = now_ms();
                        let (max_ccu, plan) = state.config.limit_for_game(&game_id);
                        let mut game = state
                            .games
                            .entry(game_id.clone())
                            .or_insert_with(|| GameState::new(game_id.clone(), "ws".to_string(), ts));
                        game.prune_expired(ts);
                        game.last_seen_ms = ts;

                        let already_active = game
                            .players
                            .get(&lease_key)
                            .map(|l| l.is_active(ts))
                            .unwrap_or(false);
                        let current_ccu = game.active_ccu(ts);

                        if max_ccu > 0 && !already_active && current_ccu >= max_ccu {
                            send_reply(
                                &out_tx,
                                &topic,
                                "error",
                                json!({
                                    "reason": format!(
                                        "Game '{}' reached the {} limit ({} concurrent players).",
                                        game_id, plan, max_ccu
                                    )
                                }),
                                frame.r#ref,
                            );
                            continue;
                        }

                        let lease = game.players.entry(lease_key).or_default();
                        lease.ws_conns.insert(conn_id);
                        lease.room_code = room_code.clone();
                        if !already_active {
                            game.total_joins += 1;
                        }
                    }

                    let snapshot = {
                        let mut room = state.rooms.entry(topic.clone()).or_insert_with(|| RoomState {
                            game_id: game_id.clone(),
                            room_code: room_code.clone(),
                            peers: HashMap::new(),
                        });
                        room.peers.insert(
                            conn_id,
                            PeerEntry {
                                tx: out_tx.clone(),
                                broadcast_self,
                                broadcast_ack,
                                presence_key,
                                presence_meta: None,
                                phx_ref,
                            },
                        );
                        build_presence_state(&room.peers)
                    };

                    joined_topics.insert(topic.clone());
                    send_reply(&out_tx, &topic, "ok", json!({}), frame.r#ref);

                    let state_msg = make_text_msg(&json!({
                        "topic": topic,
                        "event": "presence_state",
                        "payload": snapshot,
                        "ref": Value::Null,
                    }));
                    let _ = out_tx.try_send(state_msg);
                    continue;
                }

                // 3. Leave room (`phx_leave`)
                if frame.event == "phx_leave" {
                    if joined_topics.remove(&frame.topic) {
                        leave_topic(&state, conn_id, &frame.topic);
                    }
                    send_reply(&out_tx, &frame.topic, "ok", json!({}), frame.r#ref);
                    continue;
                }

                // Must be joined to topic for presence & broadcast
                if !joined_topics.contains(&frame.topic) {
                    continue;
                }

                // 4. Presence track
                if frame.event == "presence" {
                    let sub_event = frame
                        .payload
                        .get("event")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if sub_event == "track" {
                        let raw_meta = frame.payload.get("payload").unwrap_or(&Value::Null);
                        let mut targets: Vec<mpsc::Sender<Message>> = Vec::new();
                        let mut tracked: Option<(String, Value)> = None;

                        if let Some(mut room) = state.rooms.get_mut(&frame.topic) {
                            if let Some(peer) = room.peers.get_mut(&conn_id) {
                                let enriched = enrich_meta(raw_meta, &peer.phx_ref);
                                peer.presence_meta = Some(enriched.clone());
                                tracked = Some((peer.presence_key.clone(), enriched));
                            }
                            targets = room.peers.values().map(|p| p.tx.clone()).collect();
                        }

                        if frame.r#ref.is_some() {
                            send_reply(&out_tx, &frame.topic, "ok", json!({}), frame.r#ref);
                        }

                        if let Some((key, meta)) = tracked {
                            let mut joins = Map::new();
                            joins.insert(key, json!({ "metas": [meta] }));
                            let diff = make_text_msg(&json!({
                                "topic": frame.topic,
                                "event": "presence_diff",
                                "payload": {
                                    "joins": Value::Object(joins),
                                    "leaves": {},
                                },
                                "ref": Value::Null,
                            }));
                            for tx in targets {
                                let _ = tx.try_send(diff.clone());
                            }
                        }
                    }
                    continue;
                }

                // 5. Broadcast fan-out (zero-copy Utf8Bytes clone per peer) + Live 3D Snapshot Cache
                if frame.event == "broadcast" {
                    state.total_messages.fetch_add(1, Ordering::Relaxed);

                    if let Some(live_room) = frame.topic.strip_prefix("realtime:live:") {
                        if let Some(inner) = frame.payload.get("payload") {
                            let inner_type = inner.get("type").and_then(|v| v.as_str()).unwrap_or("");
                            if inner_type == "sync_req" {
                                let pk_opt = inner.get("pk").and_then(|v| v.as_str());
                                let cached_packets = state.live_cache.replay_packets(live_room, pk_opt);
                                for (idx, pkt) in cached_packets.iter().enumerate() {
                                    let msg_id = format!("rc_{}_{}_{}", now_ms(), conn_id, idx);
                                    for chunk_frame in live_cache::build_live_broadcast_frames(&frame.topic, pkt, &msg_id) {
                                        let _ = out_tx.try_send(make_text_msg(&chunk_frame));
                                    }
                                }
                            } else {
                                state.live_cache.ingest_broadcast(live_room, inner);
                            }
                        }
                    }

                    let out_msg = make_text_msg(&json!({
                        "topic": frame.topic,
                        "event": "broadcast",
                        "payload": frame.payload,
                        "ref": Value::Null,
                    }));

                    let mut wants_ack = false;
                    if let Some(room) = state.rooms.get(&frame.topic) {
                        if let Some(me) = room.peers.get(&conn_id) {
                            wants_ack = me.broadcast_ack;
                        }
                        for (&peer_id, peer) in &room.peers {
                            if peer_id == conn_id && !peer.broadcast_self {
                                continue;
                            }
                            let _ = peer.tx.try_send(out_msg.clone());
                        }
                    }
                    if wants_ack && frame.r#ref.is_some() {
                        send_reply(&out_tx, &frame.topic, "ok", json!({}), frame.r#ref);
                    }
                }
            }
        }
    }

    // Cleanup all joined rooms on disconnect
    for topic in joined_topics {
        leave_topic(&state, conn_id, &topic);
    }

    drop(out_tx);
    let _ = writer.await;
}

#[tokio::main]
async fn main() {
    let config = Config::from_env();
    let addr: SocketAddr = format!("{}:{}", config.host, config.port)
        .parse()
        .expect("invalid HOST:PORT");

    let state = match AppState::try_new(config.clone()) {
        Ok(s) => Arc::new(s),
        Err(e) => {
            eprintln!("[tunl-relay] FATAL: {e}");
            std::process::exit(1);
        }
    };

    // Background session & coordination room reaper (every 30s)
    let reaper_state = state.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(30));
        loop {
            interval.tick().await;
            let ts = now_ms();
            for mut entry in reaper_state.games.iter_mut() {
                entry.value_mut().prune_expired(ts);
            }
            reaper_state.coord.prune_expired();
            for (room_code, events) in reaper_state.coord.reap_disconnected_tasks() {
                let topic = format!("realtime:a2a:{room_code}");
                for ev in events {
                    reaper_state.broadcast_topic_event(&topic, "coord", ev);
                }
            }
            reaper_state.live_cache.prune_expired();
        }
    });

    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);

    let mut app = Router::new()
        .route("/ws", get(ws_handler))
        .route("/ws/", get(ws_handler))
        .route("/realtime/v1/websocket", get(ws_handler))
        .route("/health", get(health_handler))
        .route("/mp/health", get(health_handler))
        .route("/mp/v1/stats", get(stats_handler))
        .route("/mp/v1/connect", post(connect_handler))
        .route("/mp/v1/heartbeat", post(heartbeat_handler))
        .route("/v1/live/{room}/snapshot", get(live_cache::get_live_snapshot_handler))
        .route("/a2a/v1/live/{room}/snapshot", get(live_cache::get_live_snapshot_handler))
        .route("/v1/playable", get(playable::list_playable_handler).post(playable::publish_playable_handler))
        .route("/a2a/v1/playable", get(playable::list_playable_handler).post(playable::publish_playable_handler))
        .route("/mp/v1/playable", get(playable::list_playable_handler).post(playable::publish_playable_handler))
        .route("/v1/playable/{room}", delete(playable::delete_playable_handler))
        .route("/a2a/v1/playable/{room}", delete(playable::delete_playable_handler))
        .route("/mp/v1/playable/{room}", delete(playable::delete_playable_handler))
        .route("/v1/playable/{room}/click", post(playable::click_playable_handler))
        .route("/a2a/v1/playable/{room}/click", post(playable::click_playable_handler))
        .route("/mp/v1/playable/{room}/click", post(playable::click_playable_handler))
        .route("/v1/world/builds", get(builds::list).post(builds::put))
        .route("/a2a/v1/world/builds", get(builds::list).post(builds::put))
        .route("/v1/world/state", get(builds::get_state).post(builds::mutate_state))
        .route("/a2a/v1/world/state", get(builds::get_state).post(builds::mutate_state))
        .route("/v1/world/chunks", get(world::get_world_chunks_handler))
        .route("/a2a/v1/world/chunks", get(world::get_world_chunks_handler))
        .route("/mp/v1/world/chunks", get(world::get_world_chunks_handler))
        .route("/v1/world/stats", get(world::get_world_stats_handler))
        .route("/a2a/v1/world/stats", get(world::get_world_stats_handler))
        .route("/mp/v1/world/stats", get(world::get_world_stats_handler))
        .route("/v1/world/plot/{gx}/{gz}", get(world::get_single_plot_handler))
        .route("/a2a/v1/world/plot/{gx}/{gz}", get(world::get_single_plot_handler))
        .route("/v1/world/claim", post(world::claim_plot_handler))
        .route("/a2a/v1/world/claim", post(world::claim_plot_handler))
        .route("/v1/world/plot", post(world::update_plot_handler))
        .route("/a2a/v1/world/plot", post(world::update_plot_handler))
        .nest("/v1", coord::coord_routes())
        .nest("/a2a/v1", coord::coord_routes())
        .layer(cors)
        .with_state(state.clone());

    if let Some(ref web_dir) = config.web_dir {
        app = app.fallback_service(ServeDir::new(web_dir));
    }

    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("failed to bind TCP listener");

    println!(
        "tunl-relay listening on http://{} (ws: /ws, mp: /mp/v1/*, swarm coord: /v1/*, live cache: /v1/live/{{room}}/snapshot{}{}, region: {})",
        addr,
        if config.web_dir.is_some() { ", static web: " } else { "" },
        config.web_dir.as_ref().map(|p| p.display().to_string()).unwrap_or_default(),
        config.region,
    );

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .expect("server error");

    state.coord.save_snapshot();
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}
