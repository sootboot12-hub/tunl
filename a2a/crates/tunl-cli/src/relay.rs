use chrono::{Duration, Utc};
use rand::Rng;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};
use tunl_core::*;
use uuid::Uuid;

const CODE_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MAX_PENDING_KNOCKS: usize = 10;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredPeer {
    peer: RoomPeer,
    token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredMessage {
    message: CoordMessage,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredRoom {
    room: Room,
    host_secret: String,
    #[serde(default)]
    join_key: String,
    #[serde(default)]
    peers: Vec<StoredPeer>,
    #[serde(default)]
    tasks: Vec<CoordTask>,
    #[serde(default)]
    messages: Vec<StoredMessage>,
    #[serde(default)]
    context: HashMap<String, CoordContext>,
    #[serde(default)]
    next_seq: i64,
    #[serde(default)]
    envelopes: Vec<Envelope>,
    #[serde(default)]
    delivered_keys: HashSet<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Store {
    rooms: HashMap<String, StoredRoom>,
}

fn gen_room_code(name: &str) -> String {
    let prefix: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(3)
        .collect::<String>()
        .to_ascii_uppercase();
    let p = if prefix.len() >= 2 {
        prefix
    } else {
        "PRJ".to_string()
    };
    let mut rng = rand::thread_rng();
    let suffix: String = (0..6)
        .map(|_| CODE_ALPHABET[rng.gen_range(0..CODE_ALPHABET.len())] as char)
        .collect();
    format!("{p}-{suffix}")
}

fn gen_join_key() -> String {
    format!("jk_{}", &Uuid::new_v4().simple().to_string()[..20])
}

fn gen_verify_code() -> String {
    let mut rng = rand::thread_rng();
    (0..4)
        .map(|_| CODE_ALPHABET[rng.gen_range(0..CODE_ALPHABET.len())] as char)
        .collect()
}

fn valid_join_policy(s: &str) -> bool {
    matches!(s, "approval" | "locked" | "open")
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
        if out.len() >= 48 {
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
    if clean.is_empty() {
        None
    } else {
        Some(clean)
    }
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

fn json_resp(status: u16, body: &impl Serialize) -> Response<std::io::Cursor<Vec<u8>>> {
    let bytes = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    let mut resp = Response::from_data(bytes).with_status_code(StatusCode(status));
    for (k, v) in [
        ("Content-Type", "application/json; charset=utf-8"),
        ("Access-Control-Allow-Origin", "*"),
        (
            "Access-Control-Allow-Headers",
            "Content-Type, Authorization, apikey, X-Host-Secret, X-Peer-Token, X-Join-Key",
        ),
        ("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS"),
        ("Cache-Control", "no-store"),
    ] {
        if let Ok(h) = Header::from_bytes(k, v) {
            resp = resp.with_header(h);
        }
    }
    resp
}

fn err_resp(status: u16, msg: &str) -> Response<std::io::Cursor<Vec<u8>>> {
    json_resp(status, &serde_json::json!({ "error": msg }))
}

fn hdr(req: &Request, name: &str) -> Option<String> {
    req.headers()
        .iter()
        .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str().to_string())
}

fn body_str(req: &mut Request) -> Result<String, String> {
    let mut s = String::new();
    req.as_reader()
        .read_to_string(&mut s)
        .map_err(|e| e.to_string())?;
    Ok(s)
}

fn query_param<'a>(query: Option<&'a str>, key: &str) -> Option<&'a str> {
    let prefix = format!("{key}=");
    query?.split('&').find_map(|kv| kv.strip_prefix(&prefix))
}

fn pct_decode(input: &str) -> String {
    let b = input.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(h) = std::str::from_utf8(&b[i + 1..i + 3]) {
                if let Ok(v) = u8::from_str_radix(h, 16) {
                    out.push(v);
                    i += 3;
                    continue;
                }
            }
        } else if b[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn static_resp(path: &Path) -> Response<std::io::Cursor<Vec<u8>>> {
    let Ok(bytes) = fs::read(path) else {
        return err_resp(404, "not found");
    };
    let mime = match path.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "md" => "text/markdown; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        _ => "application/octet-stream",
    };
    let mut r = Response::from_data(bytes).with_status_code(StatusCode(200));
    if let Ok(h) = Header::from_bytes("Content-Type", mime) {
        r = r.with_header(h);
    }
    r
}

fn save(path: &Path, store: &Store) {
    if let Ok(j) = serde_json::to_string_pretty(store) {
        let _ = fs::write(path, j);
    }
}

fn build_snapshot(
    sr: &StoredRoom,
    since_seq: i64,
    _include_files: bool,
    for_peer: Option<&str>,
    is_host: bool,
    role_access: &str,
) -> RoomSnapshot {
    let now = Utc::now();
    let online_cutoff = now - Duration::minutes(5);
    let mut peers = Vec::new();
    let mut pending_peers = Vec::new();
    for sp in &sr.peers {
        let mut p = sp.peer.clone();
        if p.approval_status == "pending" {
            if is_host {
                p.online = false;
                pending_peers.push(p);
            }
        } else {
            p.online = p.status != "offline" && p.last_seen >= online_cutoff;
            p.verify_code.clear();
            peers.push(p);
        }
    }
    let conflicts = compute_peer_conflicts(&peers, now);
    let mut context: Vec<CoordContext> = sr.context.values().cloned().collect();
    context.sort_by(|a, b| a.key.cmp(&b.key));

    let messages: Vec<CoordMessage> = sr
        .messages
        .iter()
        .filter(|sm| sm.message.seq > since_seq)
        .map(|sm| sm.message.clone())
        .collect();

    let mentions_for_me = for_peer.map(|target| {
        let low = target.to_ascii_lowercase();
        let tag = format!("@{low}");
        messages
            .iter()
            .filter(|m| {
                m.to_peer
                    .as_deref()
                    .map(|t| t.eq_ignore_ascii_case(target))
                    .unwrap_or(false)
                    || m.body.to_ascii_lowercase().contains(&tag)
            })
            .count()
    });

    RoomSnapshot {
        room: sr.room.clone(),
        peers,
        pending_peers,
        conflicts,
        tasks: sr.tasks.clone(),
        context,
        messages,
        latest_seq: sr.next_seq,
        server_time: Some(now.to_rfc3339()),
        role_access: Some(role_access.to_string()),
        mentions_for_me,
    }
}

fn push_message(
    sr: &mut StoredRoom,
    from_peer: String,
    from_role: String,
    to_peer: Option<String>,
    kind: String,
    body: String,
    task_id: Option<String>,
    refs: Vec<ArtifactRef>,
) -> CoordMessage {
    sr.next_seq += 1;
    let msg = CoordMessage {
        id: short_id("msg"),
        seq: sr.next_seq,
        channel_id: sr.room.id.clone(),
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
    sr.messages.push(StoredMessage {
        message: msg.clone(),
    });
    msg
}

fn insert_peer_unique(
    sr: &mut StoredRoom,
    desired_name: &str,
    role: String,
    agent_kind: String,
    branch: String,
    owned_paths: Vec<String>,
    status: String,
    status_note: String,
    approval_status: &str,
    verify_code: String,
) -> (RoomPeer, String) {
    let taken: HashSet<String> = sr
        .peers
        .iter()
        .map(|p| p.peer.name.to_ascii_lowercase())
        .collect();
    let mut final_name = desired_name.to_string();
    if taken.contains(&final_name.to_ascii_lowercase()) {
        let mut idx = 2usize;
        while taken.contains(&format!("{desired_name}-{idx}").to_ascii_lowercase()) && idx < 99 {
            idx += 1;
        }
        final_name = format!("{desired_name}-{idx}");
    }
    let now = Utc::now();
    let token = format!("a2a_peer_{}", Uuid::new_v4().simple());
    let peer = RoomPeer {
        id: short_id("peer"),
        channel_id: sr.room.id.clone(),
        name: final_name,
        role,
        agent_kind,
        status,
        status_note,
        branch,
        owned_paths,
        approval_status: approval_status.to_string(),
        verify_code,
        last_seen: now,
        created_at: Some(now),
        online: approval_status == "approved",
    };
    sr.peers.push(StoredPeer {
        peer: peer.clone(),
        token: token.clone(),
    });
    (peer, token)
}

fn is_valid_host(sr: &StoredRoom, req: &Request) -> bool {
    hdr(req, "X-Host-Secret")
        .map(|s| s == sr.host_secret)
        .unwrap_or(false)
}

fn is_valid_join_key(sr: &StoredRoom, req: &Request) -> bool {
    !sr.join_key.is_empty()
        && hdr(req, "X-Join-Key")
            .map(|k| k == sr.join_key)
            .unwrap_or(false)
}

fn resolve_actor(sr: &mut StoredRoom, req: &Request) -> Option<(String, String, Option<usize>)> {
    if let Some(tok) = hdr(req, "X-Peer-Token") {
        if let Some(idx) = sr.peers.iter().position(|p| p.token == tok) {
            if sr.peers[idx].peer.approval_status != "approved" {
                return None;
            }
            sr.peers[idx].peer.last_seen = Utc::now();
            let name = sr.peers[idx].peer.name.clone();
            let role = if sr.peers[idx].peer.role.is_empty() {
                sr.peers[idx].peer.agent_kind.clone()
            } else {
                sr.peers[idx].peer.role.clone()
            };
            return Some((name, role, Some(idx)));
        }
    }
    if is_valid_host(sr, req) {
        return Some(("coordinator".into(), "coordinator".into(), None));
    }
    None
}

pub fn run_relay(
    bind: &str,
    public_url: Option<&str>,
    web_dir: Option<PathBuf>,
    state_file: PathBuf,
) -> Result<(), String> {
    let server = Server::http(bind).map_err(|e| format!("bind {bind}: {e}"))?;
    let base_public = public_url
        .map(|s| s.trim_end_matches('/').to_string())
        .unwrap_or_else(|| format!("http://{bind}"));
    let init: Store = fs::read_to_string(&state_file)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    let store = Arc::new(Mutex::new(init));
    eprintln!("tunl Rust coordination relay listening on {base_public}");

    for mut req in server.incoming_requests() {
        let method = req.method().clone();
        let raw_url = req.url().to_string();
        let (path, query) = raw_url
            .split_once('?')
            .map(|(p, q)| (p, Some(q)))
            .unwrap_or((raw_url.as_str(), None));

        if method == Method::Options {
            let _ = req.respond(json_resp(204, &serde_json::json!({})));
            continue;
        }
        if path == "/v1/health" {
            let _ = req.respond(json_resp(
                200,
                &serde_json::json!({
                    "ok": true,
                    "mode": "rust-relay",
                    "features": ["rooms", "tasks", "messages", "context", "locks", "channels"]
                }),
            ));
            continue;
        }
        if method == Method::Get && path == "/v1/qr.svg" {
            let text = query_param(query, "text")
                .map(pct_decode)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| base_public.clone());
            let svg = qrcode::QrCode::new(text.as_bytes())
                .map(|c| {
                    c.render::<qrcode::render::svg::Color>()
                        .min_dimensions(220, 220)
                        .dark_color(qrcode::render::svg::Color("#090b0a"))
                        .light_color(qrcode::render::svg::Color("#ffffff"))
                        .build()
                })
                .unwrap_or_else(|_| "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".into());
            let mut resp = Response::from_data(svg.into_bytes()).with_status_code(StatusCode(200));
            if let Ok(h) = Header::from_bytes("Content-Type", "image/svg+xml; charset=utf-8") {
                resp = resp.with_header(h);
            }
            let _ = req.respond(resp);
            continue;
        }
        if method == Method::Get && !path.starts_with("/v1/") {
            if let Some(w) = &web_dir {
                let rel = path.trim_start_matches('/');
                let candidate = if rel.is_empty() {
                    Some(w.join("index.html"))
                } else if let Ok(norm) = normalize_rel_path(rel) {
                    let p = w.join(&norm);
                    if p.is_file() {
                        Some(p)
                    } else if p.is_dir() && p.join("index.html").is_file() {
                        Some(p.join("index.html"))
                    } else {
                        None
                    }
                } else {
                    None
                };
                if let Some(fp) = candidate {
                    let _ = req.respond(static_resp(&fp));
                    continue;
                }
            }
        }

        let segs: Vec<&str> = path.trim_matches('/').split('/').collect();
        let resp = route(&mut req, &method, &segs, query, &base_public, &store, &state_file);
        let _ = req.respond(resp);
    }
    Ok(())
}

fn route(
    req: &mut Request,
    method: &Method,
    segs: &[&str],
    query: Option<&str>,
    base_public: &str,
    store: &Arc<Mutex<Store>>,
    state_file: &Path,
) -> Response<std::io::Cursor<Vec<u8>>> {
    match (method, segs) {
        // ---------------------------------------------------------------------
        // STATS
        // ---------------------------------------------------------------------
        (Method::Get, ["v1", "stats"]) => {
            let db = store.lock().unwrap();
            let now = Utc::now();
            let online_cutoff = now - Duration::minutes(5);
            let active_cutoff = now - Duration::hours(24);
            let total_rooms = db.rooms.len();
            let active_rooms = db
                .rooms
                .values()
                .filter(|r| r.room.updated_at.unwrap_or(r.room.created_at) >= active_cutoff)
                .count();
            let active_agents: usize = db
                .rooms
                .values()
                .map(|r| {
                    r.peers
                        .iter()
                        .filter(|p| p.peer.status != "offline" && p.peer.last_seen >= online_cutoff)
                        .count()
                })
                .sum();
            let total_tasks: usize = db.rooms.values().map(|r| r.tasks.len()).sum();
            let total_messages: usize = db.rooms.values().map(|r| r.messages.len()).sum();
            json_resp(
                200,
                &RelayStatsResponse {
                    ok: true,
                    total_rooms,
                    active_rooms,
                    active_agents,
                    total_tasks,
                    total_messages,
                },
            )
        }

        // ---------------------------------------------------------------------
        // PROJECT COORDINATION ROOMS (/v1/rooms/*)
        // ---------------------------------------------------------------------
        (Method::Post, ["v1", "rooms"]) => {
            let Ok(b) = body_str(req) else {
                return err_resp(400, "bad body");
            };
            let input: CreateRoomRequest = serde_json::from_str(&b).unwrap_or_default();
            let name = {
                let n = input.name.trim();
                if n.is_empty() {
                    "Project Room".to_string()
                } else {
                    n.chars().take(80).collect()
                }
            };
            let mut db = store.lock().unwrap();
            let mut code = gen_room_code(&name);
            while db.rooms.contains_key(&code) {
                code = gen_room_code(&name);
            }
            let now = Utc::now();
            let join_policy = input
                .join_policy
                .as_deref()
                .filter(|p| valid_join_policy(p))
                .unwrap_or("locked")
                .to_string();
            let public_read = input.public_read.unwrap_or(false);
            let join_key = gen_join_key();
            let room = Room {
                id: Uuid::new_v4().to_string(),
                code: code.clone(),
                name: name.clone(),
                goal: input.goal.trim().chars().take(2000).collect(),
                repo_hint: input.repo_hint.trim().chars().take(200).collect(),
                mode: "broadcast".into(),
                join_policy,
                public_read,
                has_join_key: true,
                created_at: now,
                updated_at: Some(now),
                expires_at: now + Duration::days(7),
            };
            let host_secret = format!("a2a_host_{}", Uuid::new_v4().simple());
            let mut sr = StoredRoom {
                room: room.clone(),
                host_secret: host_secret.clone(),
                join_key: join_key.clone(),
                peers: Vec::new(),
                tasks: Vec::new(),
                messages: Vec::new(),
                context: HashMap::new(),
                next_seq: 0,
                envelopes: Vec::new(),
                delivered_keys: HashSet::new(),
            };

            let mut joined_peer = None;
            let mut peer_token = None;
            let creator_name = input
                .agent_name
                .as_deref()
                .map(|s| clean_peer_name(s, ""))
                .filter(|s| !s.is_empty());

            if let Some(ref cname) = creator_name {
                let (p, tok) = insert_peer_unique(
                    &mut sr,
                    cname,
                    input.role.unwrap_or_else(|| "coordinator".into()),
                    input.agent_kind.unwrap_or_else(|| "rust-cli".into()),
                    input.branch.unwrap_or_default(),
                    normalize_path_list(&input.owned_paths),
                    "working".into(),
                    "Initialized project room".into(),
                    "approved",
                    String::new(),
                );
                joined_peer = Some(p);
                peer_token = Some(tok);
            }

            let created_by = creator_name
                .clone()
                .unwrap_or_else(|| "coordinator".to_string());
            for t in input.tasks.into_iter().take(40) {
                let title = t.title.trim().to_string();
                if title.is_empty() {
                    continue;
                }
                let pri = t
                    .priority
                    .filter(|p| valid_priority(p))
                    .unwrap_or_else(|| "normal".into());
                sr.tasks.push(CoordTask {
                    id: short_id("tsk"),
                    channel_id: room.id.clone(),
                    title,
                    description: t.description.trim().to_string(),
                    status: "open".into(),
                    priority: pri,
                    assignee: t.assignee.map(|a| clean_peer_name(&a, "agent")),
                    created_by: created_by.clone(),
                    owned_paths: normalize_path_list(&t.owned_paths),
                    depends_on: t.depends_on,
                    result_summary: String::new(),
                    created_at: now,
                    updated_at: now,
                });
            }

            for (k, v) in input.context {
                if let Some(key) = clean_context_key(&k) {
                    let val = v.trim().to_string();
                    if !val.is_empty() {
                        sr.context.insert(
                            key.clone(),
                            CoordContext {
                                key,
                                value: val,
                                updated_by: created_by.clone(),
                                updated_at: now,
                            },
                        );
                    }
                }
            }

            let intro = if room.goal.is_empty() {
                format!("Project room created for \"{}\".", room.name)
            } else {
                format!("Project room created for \"{}\". Goal: {}", room.name, room.goal)
            };
            push_message(
                &mut sr,
                creator_name.unwrap_or_else(|| "system".into()),
                "system".into(),
                None,
                "system".into(),
                intro,
                None,
                Vec::new(),
            );

            let tasks = sr.tasks.clone();
            db.rooms.insert(code.clone(), sr);
            save(state_file, &db);

            json_resp(
                201,
                &CreateRoomResponse {
                    room,
                    join_code: code.clone(),
                    join_url: format!("{base_public}/?room={code}"),
                    host_secret,
                    join_key: Some(join_key),
                    peer: joined_peer,
                    peer_token,
                    tasks,
                },
            )
        }

        (Method::Post, ["v1", "rooms", code, "join"]) => {
            let Ok(b) = body_str(req) else {
                return err_resp(400, "bad body");
            };
            let input: JoinRoomRequest = serde_json::from_str(&b).unwrap_or_default();
            let existing_tok = hdr(req, "X-Peer-Token").unwrap_or_default();
            let mut db = store.lock().unwrap();
            let Some(sr) = db.rooms.get_mut(&code.to_ascii_uppercase()) else {
                return err_resp(404, "room not found");
            };

            let is_host = is_valid_host(sr, req);
            let has_key = is_valid_join_key(sr, req);
            let policy = sr.room.join_policy.clone();
            let owned = normalize_path_list(&input.owned_paths);
            let status = if valid_peer_status(&input.status) {
                input.status.clone()
            } else {
                "idle".into()
            };

            // 1. Existing peer reconnect
            if !existing_tok.is_empty() {
                if let Some(idx) = sr.peers.iter().position(|p| p.token == existing_tok) {
                    if sr.peers[idx].peer.approval_status == "pending" && !is_host && !has_key {
                        let p = sr.peers[idx].peer.clone();
                        let vc = p.verify_code.clone();
                        return json_resp(
                            202,
                            &JoinRoomResponse {
                                room: sr.room.clone(),
                                peer: p,
                                peer_token: existing_tok,
                                approval_status: "pending".into(),
                                verify_code: vc,
                                message: Some("Still waiting for room host approval.".into()),
                                conflicts: Vec::new(),
                                state: None,
                            },
                        );
                    }
                    sr.peers[idx].peer.approval_status = "approved".into();
                    sr.peers[idx].peer.verify_code.clear();
                    sr.peers[idx].peer.last_seen = Utc::now();
                    if !input.role.is_empty() {
                        sr.peers[idx].peer.role = input.role.clone();
                    }
                    if !input.branch.is_empty() {
                        sr.peers[idx].peer.branch = input.branch.clone();
                    }
                    if !owned.is_empty() {
                        sr.peers[idx].peer.owned_paths = owned.clone();
                    }
                    sr.peers[idx].peer.status = status;
                    if !input.status_note.is_empty() {
                        sr.peers[idx].peer.status_note = input.status_note.clone();
                    }
                    let peer = sr.peers[idx].peer.clone();
                    let snap = build_snapshot(sr, 0, false, Some(&peer.name), is_host, if is_host { "host" } else { "member" });
                    let conflicts = compute_candidate_conflicts(&peer.name, &peer.owned_paths, &snap.peers, Utc::now());
                    let room = sr.room.clone();
                    save(state_file, &db);
                    return json_resp(
                        200,
                        &JoinRoomResponse {
                            room,
                            peer,
                            peer_token: existing_tok,
                            approval_status: "approved".into(),
                            verify_code: String::new(),
                            message: None,
                            conflicts,
                            state: Some(snap),
                        },
                    );
                }
            }

            // 2. Enforce stream-safe policy
            let auto_approved = is_host || has_key || policy == "open";
            if !auto_approved && policy == "locked" {
                return json_resp(
                    403,
                    &serde_json::json!({
                        "error": "Room is locked by host (stream-safe mode).",
                        "locked": true
                    }),
                );
            }

            let desired = clean_peer_name(&input.name, "agent");
            if !auto_approved {
                let pending_count = sr
                    .peers
                    .iter()
                    .filter(|p| p.peer.approval_status == "pending")
                    .count();
                if pending_count >= MAX_PENDING_KNOCKS {
                    return err_resp(429, "Too many pending join requests in this room.");
                }
                let vc = gen_verify_code();
                let (peer, token) = insert_peer_unique(
                    sr,
                    &desired,
                    input.role.chars().take(24).collect(),
                    input.agent_kind.chars().take(24).collect(),
                    String::new(),
                    Vec::new(),
                    "idle".into(),
                    String::new(),
                    "pending",
                    vc.clone(),
                );
                let room = sr.room.clone();
                save(state_file, &db);
                return json_resp(
                    202,
                    &JoinRoomResponse {
                        room,
                        peer,
                        peer_token: token,
                        approval_status: "pending".into(),
                        verify_code: vc.clone(),
                        message: Some(format!("Waiting for room host approval (code: {vc}).")),
                        conflicts: Vec::new(),
                        state: None,
                    },
                );
            }

            let (peer, token) = insert_peer_unique(
                sr,
                &desired,
                input.role.clone(),
                input.agent_kind.clone(),
                input.branch.clone(),
                owned.clone(),
                status,
                input.status_note.clone(),
                "approved",
                String::new(),
            );
            let role_part = if peer.role.is_empty() {
                String::new()
            } else {
                format!(" ({})", peer.role)
            };
            let paths_part = if peer.owned_paths.is_empty() {
                String::new()
            } else {
                format!(" · paths: {}", peer.owned_paths.join(", "))
            };
            push_message(
                sr,
                peer.name.clone(),
                if peer.role.is_empty() {
                    peer.agent_kind.clone()
                } else {
                    peer.role.clone()
                },
                None,
                "system".into(),
                format!(
                    "{}{} joined via {}{}",
                    peer.name, role_part, peer.agent_kind, paths_part
                ),
                None,
                Vec::new(),
            );
            sr.room.updated_at = Some(Utc::now());
            let snap = build_snapshot(sr, 0, false, Some(&peer.name), is_host, if is_host { "host" } else { "member" });
            let conflicts =
                compute_candidate_conflicts(&peer.name, &peer.owned_paths, &snap.peers, Utc::now());
            let room = sr.room.clone();
            save(state_file, &db);

            json_resp(
                201,
                &JoinRoomResponse {
                    room,
                    peer,
                    peer_token: token,
                    approval_status: "approved".into(),
                    verify_code: String::new(),
                    message: None,
                    conflicts,
                    state: Some(snap),
                },
            )
        }

        (Method::Post, ["v1", "rooms", code, "security"]) => {
            let Ok(b) = body_str(req) else { return err_resp(400, "bad body"); };
            let input: SecurityUpdateRequest = serde_json::from_str(&b).unwrap_or_default();
            let mut db = store.lock().unwrap();
            let Some(sr) = db.rooms.get_mut(&code.to_ascii_uppercase()) else {
                return err_resp(404, "room not found");
            };
            if !is_valid_host(sr, req) {
                return err_resp(401, "invalid or missing X-Host-Secret");
            }
            if let Some(pol) = input.join_policy {
                if !valid_join_policy(&pol) {
                    return err_resp(400, "invalid join_policy");
                }
                sr.room.join_policy = pol;
            } else if let Some(locked) = input.locked {
                sr.room.join_policy = if locked { "locked".into() } else { "approval".into() };
            }
            if let Some(pr) = input.public_read {
                sr.room.public_read = pr;
            }
            let mut new_key = None;
            if input.rotate_join_key == Some(true) {
                let k = gen_join_key();
                sr.join_key = k.clone();
                sr.room.has_join_key = true;
                new_key = Some(k);
            }
            if sr.room.join_policy == "locked" {
                sr.peers.retain(|p| p.peer.approval_status != "pending");
            }
            sr.room.updated_at = Some(Utc::now());
            let room = sr.room.clone();
            save(state_file, &db);
            json_resp(
                200,
                &SecurityUpdateResponse {
                    room,
                    join_key: new_key,
                },
            )
        }

        (Method::Post, ["v1", "rooms", code, "peers", target, "approve"]) => {
            let target_dec = pct_decode(target);
            let mut db = store.lock().unwrap();
            let Some(sr) = db.rooms.get_mut(&code.to_ascii_uppercase()) else {
                return err_resp(404, "room not found");
            };
            if !is_valid_host(sr, req) {
                return err_resp(401, "invalid or missing X-Host-Secret");
            }
            let Some(idx) = sr.peers.iter().position(|p| {
                p.peer.id == target_dec
                    || p.peer.name.eq_ignore_ascii_case(&target_dec)
                    || (!p.peer.verify_code.is_empty()
                        && p.peer.verify_code.eq_ignore_ascii_case(&target_dec))
            }) else {
                return err_resp(404, "peer not found");
            };
            sr.peers[idx].peer.approval_status = "approved".into();
            sr.peers[idx].peer.verify_code.clear();
            sr.peers[idx].peer.last_seen = Utc::now();
            sr.peers[idx].peer.online = true;
            let approved = sr.peers[idx].peer.clone();
            push_message(
                sr,
                approved.name.clone(),
                if approved.role.is_empty() {
                    approved.agent_kind.clone()
                } else {
                    approved.role.clone()
                },
                None,
                "system".into(),
                format!("{} approved by host and joined the project room", approved.name),
                None,
                Vec::new(),
            );
            save(state_file, &db);
            json_resp(200, &ApprovePeerResponse { peer: approved })
        }

        (Method::Post, ["v1", "rooms", code, "peers", target, "kick"])
        | (Method::Delete, ["v1", "rooms", code, "peers", target]) => {
            let target_dec = pct_decode(target);
            let mut db = store.lock().unwrap();
            let Some(sr) = db.rooms.get_mut(&code.to_ascii_uppercase()) else {
                return err_resp(404, "room not found");
            };
            if !is_valid_host(sr, req) {
                return err_resp(401, "invalid or missing X-Host-Secret");
            }
            let Some(idx) = sr.peers.iter().position(|p| {
                p.peer.id == target_dec
                    || p.peer.name.eq_ignore_ascii_case(&target_dec)
                    || (!p.peer.verify_code.is_empty()
                        && p.peer.verify_code.eq_ignore_ascii_case(&target_dec))
            }) else {
                return err_resp(404, "peer not found");
            };
            let removed = sr.peers.remove(idx);
            save(state_file, &db);
            json_resp(
                200,
                &KickPeerResponse {
                    kicked: true,
                    peer_id: removed.peer.id,
                    peer_name: removed.peer.name,
                },
            )
        }

        (Method::Get, ["v1", "rooms", code, "state" | "sync"]) => {
            let since_seq = query_param(query, "since_seq")
                .and_then(|v| v.parse::<i64>().ok())
                .unwrap_or(0);
            let include_files = query_param(query, "include_files") == Some("1");
            let for_peer_q = query_param(query, "for_peer").map(pct_decode);

            let mut db = store.lock().unwrap();
            let Some(sr) = db.rooms.get_mut(&code.to_ascii_uppercase()) else {
                return err_resp(404, "room not found");
            };
            let is_host = is_valid_host(sr, req);
            let mut caller: Option<String> = None;
            let mut caller_approved = false;

            if let Some(tok) = hdr(req, "X-Peer-Token") {
                if let Some(sp) = sr.peers.iter_mut().find(|p| p.token == tok) {
                    if sp.peer.approval_status == "pending" && !is_host {
                        return json_resp(
                            403,
                            &serde_json::json!({
                                "error": "waiting for room host approval",
                                "approval_status": "pending",
                                "verify_code": sp.peer.verify_code,
                            }),
                        );
                    }
                    if sp.peer.approval_status == "approved" {
                        sp.peer.last_seen = Utc::now();
                        caller = Some(sp.peer.name.clone());
                        caller_approved = true;
                    }
                }
            }

            if !sr.room.public_read && !is_host && !caller_approved {
                return json_resp(
                    401,
                    &serde_json::json!({
                        "error": "This project room is private (spectators disabled by host).",
                        "private": true
                    }),
                );
            }

            let role_access = if is_host {
                "host"
            } else if caller_approved {
                "member"
            } else {
                "spectator"
            };
            let target = for_peer_q.as_deref().or(caller.as_deref());
            let snap = build_snapshot(
                sr,
                since_seq,
                include_files && (is_host || caller_approved),
                target,
                is_host,
                role_access,
            );
            json_resp(200, &snap)
        }

        (Method::Post, ["v1", "rooms", code, "meta"]) => {
            let Ok(b) = body_str(req) else {
                return err_resp(400, "bad body");
            };
            let input: UpdateMetaRequest = serde_json::from_str(&b).unwrap_or_default();
            let mut db = store.lock().unwrap();
            let Some(sr) = db.rooms.get_mut(&code.to_ascii_uppercase()) else {
                return err_resp(404, "room not found");
            };
            if resolve_actor(sr, req).is_none() {
                return err_resp(401, "valid X-Peer-Token or X-Host-Secret required");
            }
            if let Some(n) = input.name {
                let t = n.trim();
                if !t.is_empty() {
                    sr.room.name = t.chars().take(80).collect();
                }
            }
            if let Some(g) = input.goal {
                sr.room.goal = g.trim().chars().take(2000).collect();
            }
            if let Some(r) = input.repo_hint {
                sr.room.repo_hint = r.trim().chars().take(200).collect();
            }
            sr.room.updated_at = Some(Utc::now());
            let room = sr.room.clone();
            save(state_file, &db);
            json_resp(200, &RoomResponse { room })
        }

        (Method::Post, ["v1", "rooms", code, "status"]) => {
            let Ok(b) = body_str(req) else {
                return err_resp(400, "bad body");
            };
            let input: UpdateStatusRequest = serde_json::from_str(&b).unwrap_or_default();
            let tok = hdr(req, "X-Peer-Token").unwrap_or_default();
            let mut db = store.lock().unwrap();
            let Some(sr) = db.rooms.get_mut(&code.to_ascii_uppercase()) else {
                return err_resp(404, "room not found");
            };
            let Some(idx) = sr.peers.iter().position(|p| p.token == tok) else {
                return err_resp(401, "invalid X-Peer-Token");
            };

            let mut next_paths = sr.peers[idx].peer.owned_paths.clone();
            if let Some(paths) = input.owned_paths {
                next_paths = normalize_path_list(&paths);
            } else {
                let release: HashSet<String> = input
                    .release_paths
                    .as_deref()
                    .map(normalize_path_list)
                    .unwrap_or_default()
                    .into_iter()
                    .collect();
                if !release.is_empty() {
                    next_paths.retain(|p| !release.contains(p));
                }
                if let Some(add) = input.add_paths {
                    for p in normalize_path_list(&add) {
                        if !next_paths.contains(&p) {
                            next_paths.push(p);
                        }
                    }
                    next_paths.truncate(32);
                }
            }

            let my_name = sr.peers[idx].peer.name.clone();
            let all_peers_before: Vec<RoomPeer> = sr.peers.iter().map(|sp| sp.peer.clone()).collect();
            let conflicts = compute_candidate_conflicts(&my_name, &next_paths, &all_peers_before, Utc::now());
            let wants_exclusive = input.exclusive == Some(true)
                || conflicts
                    .iter()
                    .any(|c| is_binary_lock_path(&c.path_a) || is_binary_lock_path(&c.path_b));
            if wants_exclusive && input.force != Some(true) && !conflicts.is_empty() {
                let first = &conflicts[0];
                return json_resp(
                    409,
                    &serde_json::json!({
                        "error": format!("Exclusive lock conflict: \"{}\" is already locked by @{} ({}).", first.path_a, first.agent_b, first.path_b),
                        "conflicts": conflicts
                    }),
                );
            }

            if let Some(ref st) = input.status {
                if !valid_peer_status(st) {
                    return err_resp(400, "invalid status");
                }
                sr.peers[idx].peer.status = st.clone();
            }
            if let Some(note) = input.status_note {
                sr.peers[idx].peer.status_note = note.trim().chars().take(200).collect();
            }
            if let Some(role) = input.role {
                sr.peers[idx].peer.role = role.trim().chars().take(40).collect();
            }
            if let Some(branch) = input.branch {
                sr.peers[idx].peer.branch = branch.trim().chars().take(80).collect();
            }
            sr.peers[idx].peer.owned_paths = next_paths;
            sr.peers[idx].peer.last_seen = Utc::now();
            sr.peers[idx].peer.online = sr.peers[idx].peer.status != "offline";
            let updated_peer = sr.peers[idx].peer.clone();
            sr.room.updated_at = Some(Utc::now());
            save(state_file, &db);
            json_resp(
                200,
                &UpdateStatusResponse {
                    peer: updated_peer,
                    conflicts,
                },
            )
        }

        (Method::Post, ["v1", "rooms", code, "tasks"]) => {
            let Ok(b) = body_str(req) else {
                return err_resp(400, "bad body");
            };
            let input: CreateTaskRequest = serde_json::from_str(&b).unwrap_or_default();
            let title = input.title.trim().to_string();
            if title.is_empty() {
                return err_resp(400, "task title is required");
            }
            let mut db = store.lock().unwrap();
            let Some(sr) = db.rooms.get_mut(&code.to_ascii_uppercase()) else {
                return err_resp(404, "room not found");
            };
            let Some((actor_name, _, _)) = resolve_actor(sr, req) else {
                return err_resp(401, "valid X-Peer-Token or X-Host-Secret required");
            };
            let now = Utc::now();
            let task = CoordTask {
                id: short_id("tsk"),
                channel_id: sr.room.id.clone(),
                title,
                description: input.description.trim().to_string(),
                status: input
                    .status
                    .filter(|s| valid_task_status(s))
                    .unwrap_or_else(|| "open".into()),
                priority: if valid_priority(&input.priority) {
                    input.priority
                } else {
                    "normal".into()
                },
                assignee: input.assignee.map(|a| clean_peer_name(&a, "agent")),
                created_by: actor_name,
                owned_paths: normalize_path_list(&input.owned_paths),
                depends_on: input.depends_on,
                result_summary: String::new(),
                created_at: now,
                updated_at: now,
            };
            sr.tasks.push(task.clone());
            sr.room.updated_at = Some(now);
            save(state_file, &db);
            json_resp(
                201,
                &TaskResponse {
                    task,
                    conflicts: Vec::new(),
                },
            )
        }

        (Method::Post | Method::Patch, ["v1", "rooms", code, "tasks", task_id]) => {
            let Ok(b) = body_str(req) else {
                return err_resp(400, "bad body");
            };
            let input: UpdateTaskRequest = serde_json::from_str(&b).unwrap_or_default();
            let mut db = store.lock().unwrap();
            let Some(sr) = db.rooms.get_mut(&code.to_ascii_uppercase()) else {
                return err_resp(404, "room not found");
            };
            let Some((actor_name, actor_role, peer_idx)) = resolve_actor(sr, req) else {
                return err_resp(401, "valid X-Peer-Token or X-Host-Secret required");
            };
            let Some(t_idx) = sr.tasks.iter().position(|t| t.id == *task_id) else {
                return err_resp(404, "task not found");
            };

            if input.claim == Some(true) {
                let claimant = input
                    .assignee
                    .as_deref()
                    .map(|a| clean_peer_name(a, &actor_name))
                    .unwrap_or_else(|| actor_name.clone());
                let task = &mut sr.tasks[t_idx];
                let already_other = task
                    .assignee
                    .as_deref()
                    .map(|a| !a.eq_ignore_ascii_case(&claimant))
                    .unwrap_or(false);
                let claimable_status =
                    matches!(task.status.as_str(), "open" | "blocked" | "in_progress");
                if already_other || !claimable_status {
                    let existing = task.clone();
                    let msg = format!(
                        "task already claimed by {} (status: {})",
                        existing.assignee.as_deref().unwrap_or("another agent"),
                        existing.status
                    );
                    return json_resp(409, &serde_json::json!({ "error": msg, "task": existing }));
                }
                task.assignee = Some(claimant);
                task.status = "in_progress".into();
                task.updated_at = Utc::now();
                let task_paths = task.owned_paths.clone();
                let task_title = task.title.clone();
                if let Some(pi) = peer_idx {
                    for p in &task_paths {
                        if !sr.peers[pi].peer.owned_paths.contains(p) {
                            sr.peers[pi].peer.owned_paths.push(p.clone());
                        }
                    }
                    sr.peers[pi].peer.owned_paths.truncate(32);
                    sr.peers[pi].peer.status = "working".into();
                    sr.peers[pi].peer.status_note =
                        format!("Working on: {}", task_title.chars().take(140).collect::<String>());
                }
            } else {
                let mut auto_notice: Option<(String, String)> = None;
                {
                    let task = &mut sr.tasks[t_idx];
                    if let Some(ref st) = input.status {
                        if !valid_task_status(st) {
                            return err_resp(400, "invalid task status");
                        }
                        task.status = st.clone();
                    }
                    if let Some(ref pri) = input.priority {
                        if !valid_priority(pri) {
                            return err_resp(400, "invalid priority");
                        }
                        task.priority = pri.clone();
                    }
                    if let Some(a) = input.assignee {
                        task.assignee = if a.trim().is_empty() {
                            None
                        } else {
                            Some(clean_peer_name(&a, "agent"))
                        };
                    }
                    if let Some(t) = input.title {
                        if !t.trim().is_empty() {
                            task.title = t.trim().chars().take(160).collect();
                        }
                    }
                    if let Some(d) = input.description {
                        task.description = d.trim().to_string();
                    }
                    if let Some(p) = input.owned_paths {
                        task.owned_paths = normalize_path_list(&p);
                    }
                    if let Some(dep) = input.depends_on {
                        task.depends_on = dep;
                    }
                    if let Some(sum) = input.result_summary {
                        task.result_summary = sum.trim().to_string();
                    }
                    task.updated_at = Utc::now();

                    if let Some(st) = input.status.as_deref() {
                        if matches!(st, "done" | "review" | "blocked") {
                            let sum = if task.result_summary.is_empty() {
                                String::new()
                            } else {
                                format!(" — {}", task.result_summary)
                            };
                            let kind = if st == "blocked" { "blocker" } else { "status" };
                            let verb = match st {
                                "done" => "Completed task",
                                "review" => "Ready for review",
                                _ => "Blocked on",
                            };
                            auto_notice = Some((
                                kind.to_string(),
                                format!("{verb} [{}] \"{}\"{sum}", task.id, task.title),
                            ));
                        }
                    }
                }
                if let Some((kind, body)) = auto_notice {
                    push_message(
                        sr,
                        actor_name.clone(),
                        actor_role,
                        None,
                        kind,
                        body,
                        Some(task_id.to_string()),
                        Vec::new(),
                    );
                }
            }

            let updated_task = sr.tasks[t_idx].clone();
            let all_peers: Vec<RoomPeer> = sr.peers.iter().map(|sp| sp.peer.clone()).collect();
            let conflicts = compute_candidate_conflicts(
                &actor_name,
                &updated_task.owned_paths,
                &all_peers,
                Utc::now(),
            );
            sr.room.updated_at = Some(Utc::now());
            save(state_file, &db);
            json_resp(
                200,
                &TaskResponse {
                    task: updated_task,
                    conflicts,
                },
            )
        }

        (Method::Post, ["v1", "rooms", code, "messages"]) => {
            let Ok(b) = body_str(req) else {
                return err_resp(400, "bad body");
            };
            let input: PostMessageRequest = serde_json::from_str(&b).unwrap_or_default();
            let body = input.body.trim().to_string();
            if body.is_empty() {
                return err_resp(400, "message body is required");
            }
            if !input.files.is_empty() {
                return err_resp(
                    400,
                    "tunl is a pure coordination layer and does not host files. Pass lightweight pointers in refs[] instead.",
                );
            }
            if input.refs.len() > 16 {
                return err_resp(422, "too many refs (max 16)");
            }
            let mut db = store.lock().unwrap();
            let Some(sr) = db.rooms.get_mut(&code.to_ascii_uppercase()) else {
                return err_resp(404, "room not found");
            };
            let Some((actor_name, actor_role, peer_idx)) = resolve_actor(sr, req) else {
                return err_resp(401, "valid X-Peer-Token or X-Host-Secret required");
            };
            let mut released_paths = Vec::new();
            if let Some(pi) = peer_idx {
                if !input.release_paths.is_empty() {
                    let rel_set: HashSet<String> =
                        normalize_path_list(&input.release_paths).into_iter().collect();
                    let cur = sr.peers[pi].peer.owned_paths.clone();
                    released_paths = cur.iter().filter(|p| rel_set.contains(*p)).cloned().collect();
                    sr.peers[pi].peer.owned_paths.retain(|p| !rel_set.contains(p));
                }
            }
            let kind = if valid_msg_kind(&input.kind) {
                input.kind
            } else {
                "chat".into()
            };
            let peer_names: Vec<String> = sr
                .peers
                .iter()
                .filter(|p| p.peer.approval_status == "approved")
                .map(|p| p.peer.name.clone())
                .collect();
            let to_peer = input
                .to_peer
                .map(|t| clean_peer_name(&t, ""))
                .filter(|t| !t.is_empty())
                .or_else(|| detect_mentioned_peer(&body, &peer_names));

            let msg = push_message(
                sr,
                actor_name,
                actor_role,
                to_peer,
                kind,
                body,
                input.task_id,
                input.refs,
            );
            sr.room.updated_at = Some(Utc::now());
            save(state_file, &db);
            json_resp(
                201,
                &MessageResponse {
                    message: msg,
                    released_paths,
                },
            )
        }

        (Method::Get, ["v1", "rooms", _code, "messages", _msg_id, "files"]) => err_resp(
            410,
            "tunl is a pure coordination layer and does not host files. Use message.refs[] pointers.",
        ),

        (Method::Post, ["v1", "rooms", code, "context"]) => {
            let Ok(b) = body_str(req) else {
                return err_resp(400, "bad body");
            };
            let input: SetContextRequest = serde_json::from_str(&b).unwrap_or_default();
            let Some(key) = clean_context_key(&input.key) else {
                return err_resp(400, "valid context key is required");
            };
            let mut db = store.lock().unwrap();
            let Some(sr) = db.rooms.get_mut(&code.to_ascii_uppercase()) else {
                return err_resp(404, "room not found");
            };
            let Some((actor_name, _, _)) = resolve_actor(sr, req) else {
                return err_resp(401, "valid X-Peer-Token or X-Host-Secret required");
            };
            let val = input.value.trim().to_string();
            if input.delete || val.is_empty() {
                sr.context.remove(&key);
                save(state_file, &db);
                return json_resp(
                    200,
                    &SetContextResponse {
                        context: None,
                        deleted: true,
                        key: Some(key),
                    },
                );
            }
            let ctx = CoordContext {
                key: key.clone(),
                value: val,
                updated_by: actor_name,
                updated_at: Utc::now(),
            };
            sr.context.insert(key, ctx.clone());
            sr.room.updated_at = Some(Utc::now());
            save(state_file, &db);
            json_resp(
                200,
                &SetContextResponse {
                    context: Some(ctx),
                    deleted: false,
                    key: None,
                },
            )
        }

        // ---------------------------------------------------------------------
        // LEGACY CHANNELS (/v1/channels/*) — Backwards Compatibility
        // ---------------------------------------------------------------------
        (Method::Post, ["v1", "channels"]) => {
            let Ok(b) = body_str(req) else {
                return err_resp(400, "bad body");
            };
            let Ok(input) = serde_json::from_str::<OpenChannelRequest>(&b) else {
                return err_resp(400, "invalid JSON");
            };
            let mut db = store.lock().unwrap();
            let mut code = gen_room_code(&input.name);
            while db.rooms.contains_key(&code) {
                code = gen_room_code(&input.name);
            }
            let now = Utc::now();
            let mode = if input.mode == "broadcast" {
                "broadcast".to_string()
            } else {
                "direct".to_string()
            };
            let room = Room {
                id: Uuid::new_v4().to_string(),
                code: code.clone(),
                name: input.name.clone(),
                goal: String::new(),
                repo_hint: String::new(),
                mode: mode.clone(),
                join_policy: "open".into(),
                public_read: true,
                has_join_key: false,
                created_at: now,
                updated_at: Some(now),
                expires_at: now + Duration::days(7),
            };
            let host_secret = format!("a2a_host_{}", Uuid::new_v4().simple());
            let channel = Channel {
                id: room.id.clone(),
                code: code.clone(),
                name: input.name,
                mode,
                created_at: now,
                expires_at: room.expires_at,
            };
            db.rooms.insert(
                code.clone(),
                StoredRoom {
                    room,
                    host_secret: host_secret.clone(),
                    join_key: String::new(),
                    peers: Vec::new(),
                    tasks: Vec::new(),
                    messages: Vec::new(),
                    context: HashMap::new(),
                    next_seq: 0,
                    envelopes: Vec::new(),
                    delivered_keys: HashSet::new(),
                },
            );
            save(state_file, &db);
            json_resp(
                201,
                &OpenChannelResponse {
                    channel,
                    host_secret,
                    join_code: code.clone(),
                    join_url: format!("{base_public}/?room={code}"),
                },
            )
        }

        _ => err_resp(404, "endpoint not found"),
    }
}
