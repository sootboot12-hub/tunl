use crate::api::TunlClient;
use crate::state::{resolve_optional_host_secret, resolve_ws_url, save_session, AgentSession};
use serde_json::{json, Value};
use std::io::ErrorKind;
use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};
use tunl_core::{CoordMessage, RoomSnapshot};
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{connect, Message};

pub struct WaitOutcome {
    pub woke: bool,
    pub trigger: String,
    pub snapshot: RoomSnapshot,
}

fn has_relevant_message(msgs: &[CoordMessage], my_name: &str, for_mention: bool) -> bool {
    let my_lower = my_name.to_ascii_lowercase();
    let mention_tag = format!("@{my_lower}");
    msgs.iter().any(|m| {
        if m.from_peer.eq_ignore_ascii_case(my_name) {
            return false;
        }
        if !for_mention {
            return true;
        }
        let direct = m
            .to_peer
            .as_deref()
            .map(|t| t.eq_ignore_ascii_case(my_name))
            .unwrap_or(false);
        direct || m.body.to_ascii_lowercase().contains(&mention_tag)
    })
}

fn sync_and_advance(
    client: &TunlClient,
    session: &mut AgentSession,
    dir: &Path,
) -> Result<RoomSnapshot, String> {
    let host_sec = resolve_optional_host_secret(dir, &session.code);
    let snap = client.sync_room(
        &session.code,
        Some(&session.peer_token),
        host_sec.as_deref(),
        session.last_seq,
        false,
        Some(&session.peer_name),
    )?;
    if snap.latest_seq > session.last_seq {
        session.last_seq = snap.latest_seq;
        let _ = save_session(dir, session);
    }
    Ok(snap)
}

pub fn wait_for_approval(
    api_url: &str,
    code: &str,
    peer_id: &str,
    peer_token: &str,
    timeout_secs: u64,
) -> Result<bool, String> {
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = TunlClient::new(api_url);
    let deadline = Instant::now() + Duration::from_secs(timeout_secs.clamp(5, 300));

    let check = || -> Result<Option<bool>, String> {
        match client.sync_room(code, Some(peer_token), None, 0, false, None) {
            Ok(_) => Ok(Some(true)),
            Err(e) if e.starts_with("HTTP 401") => Err("Join request was denied by the room host.".into()),
            Err(_) => Ok(None),
        }
    };

    if let Some(ws_url) = resolve_ws_url(api_url) {
        let topic = format!("realtime:a2a:{}", code.to_ascii_uppercase());
        if let Ok((mut ws, _)) = connect(&ws_url) {
            set_socket_timeout(ws.get_ref(), Duration::from_secs(2));
            let mut ref_c: u64 = 1;
            let join_msg = json!({
                "topic": topic,
                "event": "phx_join",
                "payload": { "config": { "broadcast": { "self": false } } },
                "ref": ref_c.to_string(),
            });
            ref_c += 1;
            if ws.send(Message::Text(join_msg.to_string())).is_ok() {
                let mut last_hb = Instant::now();
                while Instant::now() < deadline {
                    if last_hb.elapsed() >= Duration::from_secs(25) {
                        let hb = json!({ "topic": "phoenix", "event": "heartbeat", "payload": {}, "ref": ref_c.to_string() });
                        ref_c += 1;
                        if ws.send(Message::Text(hb.to_string())).is_err() {
                            break;
                        }
                        last_hb = Instant::now();
                    }
                    match ws.read() {
                        Ok(Message::Text(txt)) => {
                            let Ok(frame) = serde_json::from_str::<Value>(&txt) else { continue; };
                            let ev = frame.get("event").and_then(Value::as_str).unwrap_or("");
                            if ev == "phx_reply"
                                && frame.get("topic").and_then(Value::as_str) == Some(topic.as_str())
                                && frame.pointer("/payload/status").and_then(Value::as_str) == Some("ok")
                            {
                                if let Some(ok) = check()? {
                                    let _ = ws.close(None);
                                    return Ok(ok);
                                }
                            } else if ev == "broadcast" {
                                let inner = frame.pointer("/payload/payload").or_else(|| frame.get("payload")).cloned().unwrap_or(Value::Null);
                                let kind = inner.get("kind").and_then(Value::as_str).unwrap_or("");
                                let target_id = inner.get("peer_id").and_then(Value::as_str).unwrap_or("");
                                if matches!(kind, "peer_approved" | "peer_kicked" | "security_updated")
                                    && (target_id.is_empty() || target_id == peer_id)
                                {
                                    if let Some(ok) = check()? {
                                        let _ = ws.close(None);
                                        return Ok(ok);
                                    }
                                }
                            }
                        }
                        Ok(Message::Ping(p)) => { let _ = ws.send(Message::Pong(p)); }
                        Ok(Message::Close(_)) => break,
                        Ok(_) => {}
                        Err(tungstenite::Error::Io(ref io_err))
                            if matches!(io_err.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
                        Err(_) => break,
                    }
                }
            }
        }
    }

    while Instant::now() < deadline {
        if let Some(ok) = check()? {
            return Ok(ok);
        }
        thread::sleep(Duration::from_secs(2));
    }
    Ok(false)
}

fn set_socket_timeout(stream: &MaybeTlsStream<std::net::TcpStream>, timeout: Duration) {
    match stream {
        MaybeTlsStream::Plain(tcp) => {
            let _ = tcp.set_read_timeout(Some(timeout));
        }
        MaybeTlsStream::Rustls(tls) => {
            let _ = tls.get_ref().set_read_timeout(Some(timeout));
        }
        _ => {}
    }
}

/// Waits in real time over `wss://tunl.ac/ws` (`realtime:a2a:<CODE>`) with zero idle HTTP polling
/// until a peer update or `@mention` arrives, closing the handshake race with a post-`phx_join` catch-up sync.
/// Falls back cleanly to lightweight HTTP polling for local/self-hosted relays without WebSockets.
pub fn run_wait(
    session: &mut AgentSession,
    dir: &Path,
    for_mention: bool,
    timeout_secs: u64,
    force_poll: bool,
) -> Result<WaitOutcome, String> {
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();

    let client = TunlClient::new(&session.api_url);
    let timeout = Duration::from_secs(timeout_secs.clamp(5, 600));
    let deadline = Instant::now() + timeout;

    // 1. Check buffered unread messages immediately
    let initial = sync_and_advance(&client, session, dir)?;
    if has_relevant_message(&initial.messages, &session.peer_name, for_mention) {
        return Ok(WaitOutcome {
            woke: true,
            trigger: "buffered".into(),
            snapshot: initial,
        });
    }

    let ws_url = if force_poll {
        None
    } else {
        resolve_ws_url(&session.api_url)
    };

    // 2. Fallback poll mode for local HTTP-only relays or `--poll`
    let Some(ws_url) = ws_url else {
        let mut last_snap = initial;
        while Instant::now() < deadline {
            thread::sleep(Duration::from_secs(2));
            if let Ok(snap) = sync_and_advance(&client, session, dir) {
                if has_relevant_message(&snap.messages, &session.peer_name, for_mention) {
                    return Ok(WaitOutcome {
                        woke: true,
                        trigger: "poll".into(),
                        snapshot: snap,
                    });
                }
                last_snap = snap;
            }
        }
        return Ok(WaitOutcome {
            woke: false,
            trigger: "timeout".into(),
            snapshot: last_snap,
        });
    };

    // 3. Real-time WebSocket wait via wss://tunl.ac/ws
    let topic = format!("realtime:a2a:{}", session.code.to_ascii_uppercase());
    let mut ref_counter: u64 = 1;
    let mut last_snap = initial;

    while Instant::now() < deadline {
        let mut ws = match connect(&ws_url) {
            Ok((socket, _)) => socket,
            Err(_) => {
                thread::sleep(Duration::from_secs(2));
                if let Ok(snap) = sync_and_advance(&client, session, dir) {
                    if has_relevant_message(&snap.messages, &session.peer_name, for_mention) {
                        return Ok(WaitOutcome {
                            woke: true,
                            trigger: "poll_fallback".into(),
                            snapshot: snap,
                        });
                    }
                    last_snap = snap;
                }
                continue;
            }
        };

        set_socket_timeout(ws.get_ref(), Duration::from_secs(2));

        let join_msg = json!({
            "topic": topic,
            "event": "phx_join",
            "payload": { "config": { "broadcast": { "self": false } } },
            "ref": ref_counter.to_string(),
        });
        ref_counter += 1;
        if ws.send(Message::Text(join_msg.to_string())).is_err() {
            thread::sleep(Duration::from_secs(2));
            continue;
        }

        let mut last_hb = Instant::now();
        let my_lower = session.peer_name.to_ascii_lowercase();

        while Instant::now() < deadline {
            if last_hb.elapsed() >= Duration::from_secs(25) {
                let hb = json!({
                    "topic": "phoenix",
                    "event": "heartbeat",
                    "payload": {},
                    "ref": ref_counter.to_string(),
                });
                ref_counter += 1;
                if ws.send(Message::Text(hb.to_string())).is_err() {
                    break;
                }
                last_hb = Instant::now();
            }

            match ws.read() {
                Ok(Message::Text(txt)) => {
                    let Ok(frame) = serde_json::from_str::<Value>(&txt) else {
                        continue;
                    };
                    let event = frame.get("event").and_then(Value::as_str).unwrap_or("");

                    // Drain any message sent during the WS handshake window immediately on phx_reply ok
                    if event == "phx_reply"
                        && frame.get("topic").and_then(Value::as_str) == Some(topic.as_str())
                        && frame.pointer("/payload/status").and_then(Value::as_str) == Some("ok")
                    {
                        if let Ok(snap) = sync_and_advance(&client, session, dir) {
                            if has_relevant_message(&snap.messages, &session.peer_name, for_mention) {
                                let _ = ws.close(None);
                                return Ok(WaitOutcome {
                                    woke: true,
                                    trigger: "post_join".into(),
                                    snapshot: snap,
                                });
                            }
                            last_snap = snap;
                        }
                        continue;
                    }

                    if event == "broadcast" {
                        let inner = frame
                            .pointer("/payload/payload")
                            .or_else(|| frame.get("payload"))
                            .cloned()
                            .unwrap_or(Value::Null);
                        let from_peer = inner
                            .get("from_peer")
                            .or_else(|| inner.get("peer"))
                            .or_else(|| inner.get("by"))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        if !from_peer.is_empty() && from_peer.eq_ignore_ascii_case(&my_lower) {
                            continue;
                        }
                        let kind = inner
                            .get("kind")
                            .and_then(Value::as_str)
                            .unwrap_or("realtime");
                        if for_mention {
                            if kind != "message" {
                                continue;
                            }
                            let to_peer = inner
                                .get("to_peer")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            if !to_peer.is_empty() && !to_peer.eq_ignore_ascii_case(&my_lower) {
                                continue;
                            }
                        }

                        if let Ok(snap) = sync_and_advance(&client, session, dir) {
                            if has_relevant_message(&snap.messages, &session.peer_name, for_mention)
                                || !for_mention
                            {
                                let _ = ws.close(None);
                                return Ok(WaitOutcome {
                                    woke: true,
                                    trigger: kind.to_string(),
                                    snapshot: snap,
                                });
                            }
                            last_snap = snap;
                        }
                    }
                }
                Ok(Message::Ping(p)) => {
                    let _ = ws.send(Message::Pong(p));
                }
                Ok(Message::Close(_)) => break,
                Ok(_) => {}
                Err(tungstenite::Error::Io(ref io_err))
                    if matches!(io_err.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
                Err(_) => break,
            }
        }
    }

    Ok(WaitOutcome {
        woke: false,
        trigger: "timeout".into(),
        snapshot: last_snap,
    })
}
