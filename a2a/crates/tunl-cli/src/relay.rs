use chrono::{Duration, Utc};
use rand::Rng;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};
use tunl_core::*;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredPeer {
    peer: Peer,
    token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredChannel {
    channel: Channel,
    host_secret: String,
    peers: Vec<StoredPeer>,
    envelopes: Vec<Envelope>,
    /// Per-peer delivered envelope keys (`peer_id::envelope_id`) for broadcast fan-out.
    #[serde(default)]
    delivered_keys: std::collections::HashSet<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Store {
    channels: HashMap<String, StoredChannel>,
}

fn gen_code(name: &str) -> String {
    let prefix: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(3)
        .collect::<String>()
        .to_ascii_uppercase();
    let p = if prefix.len() >= 2 { prefix } else { "TNL".into() };
    let n: u16 = rand::thread_rng().gen_range(100..1000);
    format!("{p}-{n}")
}

fn json_resp(status: u16, body: &impl Serialize) -> Response<std::io::Cursor<Vec<u8>>> {
    let bytes = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    let mut resp = Response::from_data(bytes).with_status_code(StatusCode(status));
    for (k, v) in [
        ("Content-Type", "application/json; charset=utf-8"),
        ("Access-Control-Allow-Origin", "*"),
        (
            "Access-Control-Allow-Headers",
            "Content-Type, Authorization, apikey, X-Host-Secret, X-Peer-Token",
        ),
        ("Access-Control-Allow-Methods", "GET,POST,OPTIONS"),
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
        "js" => "application/javascript; charset=utf-8",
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
    eprintln!("tunl-a2a relay listening on {base_public}");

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
            let _ = req.respond(json_resp(200, &serde_json::json!({ "ok": true })));
            continue;
        }
        if method == Method::Get && path == "/v1/qr.svg" {
            let text = query
                .and_then(|q| q.split('&').find_map(|kv| kv.strip_prefix("text=")))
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
        (Method::Post, ["v1", "channels"]) => {
            let Ok(b) = body_str(req) else { return err_resp(400, "bad body"); };
            let Ok(input) = serde_json::from_str::<OpenChannelRequest>(&b) else {
                return err_resp(400, "invalid JSON");
            };
            let mut db = store.lock().unwrap();
            let mut code = gen_code(&input.name);
            while db.channels.contains_key(&code) {
                code = gen_code(&input.name);
            }
            let now = Utc::now();
            let channel = Channel {
                id: Uuid::new_v4().to_string(),
                code: code.clone(),
                name: input.name,
                mode: if input.mode == "broadcast" {
                    "broadcast".into()
                } else {
                    "direct".into()
                },
                created_at: now,
                expires_at: now + Duration::hours(24),
            };
            let host_secret = format!("a2a_host_{}", Uuid::new_v4().simple());
            db.channels.insert(
                code.clone(),
                StoredChannel {
                    channel: channel.clone(),
                    host_secret: host_secret.clone(),
                    peers: Vec::new(),
                    envelopes: Vec::new(),
                    delivered_keys: std::collections::HashSet::new(),
                },
            );
            save(state_file, &db);
            json_resp(
                201,
                &OpenChannelResponse {
                    channel,
                    host_secret,
                    join_code: code.clone(),
                    join_url: format!("{base_public}/connect/?code={code}"),
                },
            )
        }

        (Method::Get, ["v1", "channels", code]) => {
            let db = store.lock().unwrap();
            let Some(ch) = db.channels.get(&code.to_ascii_uppercase()) else {
                return err_resp(404, "channel not found");
            };
            let cutoff = Utc::now() - Duration::seconds(120);
            let active_peers = ch.peers.iter().filter(|p| p.peer.last_seen >= cutoff).count();
            let pushed_count = ch.envelopes.iter().filter(|e| e.direction == "push").count();
            let replies_count = ch.envelopes.iter().filter(|e| e.direction == "reply").count();
            json_resp(
                200,
                &ChannelStatusResponse {
                    channel: ch.channel.clone(),
                    peers: ch.peers.iter().map(|p| p.peer.clone()).collect(),
                    active_peers,
                    pushed_count,
                    replies_count,
                },
            )
        }

        (Method::Post, ["v1", "channels", code, "join"]) => {
            let Ok(b) = body_str(req) else { return err_resp(400, "bad body"); };
            let Ok(input) = serde_json::from_str::<JoinChannelRequest>(&b) else {
                return err_resp(400, "invalid JSON");
            };
            let mut db = store.lock().unwrap();
            let Some(ch) = db.channels.get_mut(&code.to_ascii_uppercase()) else {
                return err_resp(404, "channel not found");
            };
            let peer = Peer {
                id: format!("peer_{}", &Uuid::new_v4().simple().to_string()[..8]),
                channel_id: ch.channel.id.clone(),
                name: input.name.trim().to_string(),
                agent_kind: input.agent_kind.trim().to_string(),
                last_seen: Utc::now(),
            };
            let token = format!("a2a_peer_{}", Uuid::new_v4().simple());
            ch.peers.push(StoredPeer {
                peer: peer.clone(),
                token: token.clone(),
            });
            let channel = ch.channel.clone();
            save(state_file, &db);
            json_resp(
                201,
                &JoinChannelResponse {
                    channel,
                    peer,
                    peer_token: token,
                },
            )
        }

        (Method::Post, ["v1", "channels", code, "push"]) => {
            let secret = hdr(req, "X-Host-Secret").unwrap_or_default();
            let Ok(b) = body_str(req) else { return err_resp(400, "bad body"); };
            let Ok(input) = serde_json::from_str::<PushEnvelopeRequest>(&b) else {
                return err_resp(400, "invalid JSON");
            };
            let report = check_files(&input.files, &[], &SafetyLimits::default());
            if !report.ok {
                return err_resp(422, &report.errors.join("; "));
            }
            let mut db = store.lock().unwrap();
            let Some(ch) = db.channels.get_mut(&code.to_ascii_uppercase()) else {
                return err_resp(404, "channel not found");
            };
            if ch.host_secret != secret {
                return err_resp(401, "invalid X-Host-Secret");
            }
            let sha = compute_files_sha256(&input.prompt, &report.normalized_files);
            let env = Envelope {
                id: format!("env_{}", &Uuid::new_v4().simple().to_string()[..8]),
                channel_id: ch.channel.id.clone(),
                direction: "push".into(),
                parent_id: None,
                from_name: ch.channel.name.clone(),
                to_peer: input.to_peer,
                prompt: input.prompt,
                files: report.normalized_files,
                constraints: input.constraints,
                status: "queued".into(),
                ack_note: None,
                content_sha256: sha,
                created_at: Utc::now(),
            };
            ch.envelopes.push(env.clone());
            save(state_file, &db);
            json_resp(201, &EnvelopeResponse { envelope: env })
        }

        (Method::Get, ["v1", "channels", code, "inbox"]) => {
            let token = hdr(req, "X-Peer-Token").unwrap_or_default();
            let unread = query.map(|q| q.contains("unread=1")).unwrap_or(false);
            let mut db = store.lock().unwrap();
            let Some(ch) = db.channels.get_mut(&code.to_ascii_uppercase()) else {
                return err_resp(404, "channel not found");
            };
            let Some(p) = ch.peers.iter_mut().find(|p| p.token == token) else {
                return err_resp(401, "invalid X-Peer-Token");
            };
            p.peer.last_seen = Utc::now();
            let peer_id = p.peer.id.clone();
            let peer_name = p.peer.name.clone();
            let is_direct = ch.channel.mode == "direct";
            let mut envelopes = Vec::new();
            for env in &mut ch.envelopes {
                if env.direction != "push" {
                    continue;
                }
                if let Some(ref target) = env.to_peer {
                    if !target.eq_ignore_ascii_case(&peer_name) {
                        continue;
                    }
                }
                let dkey = format!("{peer_id}::{}", env.id);
                let already = ch.delivered_keys.contains(&dkey);
                if unread && already {
                    continue;
                }
                if !already {
                    ch.delivered_keys.insert(dkey);
                    if is_direct && env.status == "queued" {
                        env.status = "delivered".into();
                    }
                }
                let mut cloned = env.clone();
                if cloned.status == "queued" {
                    cloned.status = "delivered".into();
                }
                envelopes.push(cloned);
            }
            save(state_file, &db);
            json_resp(200, &ListEnvelopesResponse { envelopes })
        }

        (Method::Post, ["v1", "channels", code, "reply"]) => {
            let token = hdr(req, "X-Peer-Token").unwrap_or_default();
            let Ok(b) = body_str(req) else { return err_resp(400, "bad body"); };
            let Ok(input) = serde_json::from_str::<ReplyEnvelopeRequest>(&b) else {
                return err_resp(400, "invalid JSON");
            };
            let mut db = store.lock().unwrap();
            let Some(ch) = db.channels.get_mut(&code.to_ascii_uppercase()) else {
                return err_resp(404, "channel not found");
            };
            let Some(p) = ch.peers.iter_mut().find(|p| p.token == token) else {
                return err_resp(401, "invalid X-Peer-Token");
            };
            p.peer.last_seen = Utc::now();
            let from_name = p.peer.name.clone();
            let Some(parent) = ch
                .envelopes
                .iter()
                .find(|e| e.id == input.parent_id && e.direction == "push")
                .cloned()
            else {
                return err_resp(404, "parent pushed envelope not found");
            };

            let report = check_files(
                &input.files,
                &parent.constraints.allowed_paths,
                &SafetyLimits::default(),
            );
            if !report.ok {
                return err_resp(422, &report.errors.join("; "));
            }
            if let Some(p_mut) = ch.envelopes.iter_mut().find(|e| e.id == input.parent_id) {
                p_mut.status = "replied".into();
            }
            let sha = compute_files_sha256(&input.text, &report.normalized_files);
            let env = Envelope {
                id: format!("rep_{}", &Uuid::new_v4().simple().to_string()[..8]),
                channel_id: ch.channel.id.clone(),
                direction: "reply".into(),
                parent_id: Some(input.parent_id),
                from_name,
                to_peer: None,
                prompt: input.text,
                files: report.normalized_files,
                constraints: parent.constraints,
                status: "queued".into(),
                ack_note: None,
                content_sha256: sha,
                created_at: Utc::now(),
            };
            ch.envelopes.push(env.clone());
            save(state_file, &db);
            json_resp(201, &EnvelopeResponse { envelope: env })
        }

        (Method::Get, ["v1", "channels", code, "replies"]) => {
            let secret = hdr(req, "X-Host-Secret").unwrap_or_default();
            let parent_filter = query.and_then(|q| {
                q.split('&')
                    .find_map(|kv| kv.strip_prefix("parent_id="))
                    .filter(|s| !s.is_empty())
            });
            let db = store.lock().unwrap();
            let Some(ch) = db.channels.get(&code.to_ascii_uppercase()) else {
                return err_resp(404, "channel not found");
            };
            if ch.host_secret != secret {
                return err_resp(401, "invalid X-Host-Secret");
            }
            let envelopes: Vec<Envelope> = ch
                .envelopes
                .iter()
                .filter(|e| {
                    e.direction == "reply"
                        && parent_filter
                            .map(|pf| e.parent_id.as_deref() == Some(pf))
                            .unwrap_or(true)
                })
                .cloned()
                .collect();
            json_resp(200, &ListEnvelopesResponse { envelopes })
        }

        (Method::Post, ["v1", "channels", code, "envelopes", env_id, "ack"]) => {
            let secret = hdr(req, "X-Host-Secret").unwrap_or_default();
            let Ok(b) = body_str(req) else { return err_resp(400, "bad body"); };
            let Ok(input) = serde_json::from_str::<AckEnvelopeRequest>(&b) else {
                return err_resp(400, "invalid JSON");
            };
            let mut db = store.lock().unwrap();
            let Some(ch) = db.channels.get_mut(&code.to_ascii_uppercase()) else {
                return err_resp(404, "channel not found");
            };
            if ch.host_secret != secret {
                return err_resp(401, "invalid X-Host-Secret");
            }
            let Some(env) = ch.envelopes.iter_mut().find(|e| e.id == *env_id) else {
                return err_resp(404, "envelope not found");
            };
            env.status = if input.status == "rejected" {
                "rejected".into()
            } else {
                "acked".into()
            };
            env.ack_note = input.note;
            let cloned = env.clone();
            save(state_file, &db);
            json_resp(200, &EnvelopeResponse { envelope: cloned })
        }

        _ => err_resp(404, "endpoint not found"),
    }
}
