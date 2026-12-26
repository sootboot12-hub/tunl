use crate::api::A2aClient;
use crate::mcp::write_files_safely;
use crate::state::{resolve_anon_key, PeerState};
use serde_json::{json, Value};
use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::process::Command;
use std::thread;
use std::time::{Duration, Instant};
use tunl_core::Envelope;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{connect, Message};

fn derive_supabase_ws_url(api_url: &str) -> Option<String> {
    let anon = resolve_anon_key(api_url)?;
    let rest = api_url
        .strip_prefix("https://")
        .or_else(|| api_url.strip_prefix("http://"))?;
    let host = rest.split('/').next()?;
    if !host.ends_with(".supabase.co") {
        return None;
    }
    Some(format!(
        "wss://{host}/realtime/v1/websocket?apikey={anon}&vsn=1.0.0"
    ))
}

fn handle_envelopes(
    envelopes: &[Envelope],
    dir: &Path,
    exec: Option<&str>,
) -> Result<usize, String> {
    for env in envelopes {
        let inbox_dir = dir.join(".tunl-a2a").join("inbox").join(&env.id);
        fs::create_dir_all(&inbox_dir).map_err(|e| e.to_string())?;
        let prompt_file = inbox_dir.join("PROMPT.md");
        fs::write(&prompt_file, &env.prompt).map_err(|e| e.to_string())?;
        if !env.files.is_empty() {
            let _ = write_files_safely(&inbox_dir, &env.files, &[]);
        }
        println!(
            "[PUSH RECEIVED] {} from {} -> {}",
            env.id,
            env.from_name,
            prompt_file.display()
        );
        println!("--- {} ---\n{}", env.id, env.prompt);
        if let Some(tpl) = exec {
            let cmd = tpl
                .replace("{prompt_file}", &prompt_file.display().to_string())
                .replace("{envelope_id}", &env.id);
            let _ = Command::new("sh")
                .arg("-c")
                .arg(&cmd)
                .current_dir(dir)
                .status();
        }
    }
    Ok(envelopes.len())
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

fn drain_inbox(
    client: &A2aClient,
    st: &PeerState,
    dir: &Path,
    exec: Option<&str>,
) -> Result<usize, String> {
    let resp = client.peer_inbox(&st.join_code, &st.peer_token, true)?;
    if resp.envelopes.is_empty() {
        return Ok(0);
    }
    handle_envelopes(&resp.envelopes, dir, exec)
}

/// Watches for pushed prompts using Supabase Realtime WebSocket when available
/// (zero idle HTTP polling, <100ms wake-up) with automatic reconnect or poll fallback.
pub fn run_watch(
    st: &PeerState,
    dir: &Path,
    interval_secs: u64,
    exec: Option<&str>,
    once: bool,
    force_poll: bool,
) -> Result<(), String> {
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = A2aClient::new(&st.api_url);

    // Always drain queued prompts first before waiting
    if drain_inbox(&client, st, dir, exec)? > 0 && once {
        return Ok(());
    }

    let ws_url = if force_poll {
        None
    } else {
        derive_supabase_ws_url(&st.api_url)
    };

    let Some(ws_url) = ws_url else {
        eprintln!(
            "Watching {} as '{}' (HTTP poll every {}s)...",
            st.join_code, st.peer_name, interval_secs
        );
        loop {
            if let Ok(n) = drain_inbox(&client, st, dir, exec) {
                if n > 0 && once {
                    return Ok(());
                }
            }
            thread::sleep(Duration::from_secs(interval_secs.max(1)));
        }
    };

    let topic = format!("realtime:a2a:{}", st.join_code.to_ascii_uppercase());
    eprintln!(
        "Watching {} as '{}' via Supabase Realtime WebSocket (topic {})...",
        st.join_code, st.peer_name, topic
    );

    let mut ref_counter: u64 = 1;
    loop {
        let mut ws = match connect(&ws_url) {
            Ok((socket, _)) => socket,
            Err(e) => {
                eprintln!("Realtime connect failed ({e}); polling fallback in 3s...");
                if let Ok(n) = drain_inbox(&client, st, dir, exec) {
                    if n > 0 && once {
                        return Ok(());
                    }
                }
                thread::sleep(Duration::from_secs(3));
                continue;
            }
        };

        set_socket_timeout(ws.get_ref(), Duration::from_secs(5));

        let join_msg = json!({
            "topic": topic,
            "event": "phx_join",
            "payload": {
                "config": {
                    "broadcast": { "self": false }
                }
            },
            "ref": ref_counter.to_string()
        });
        ref_counter += 1;
        if let Err(e) = ws.send(Message::Text(join_msg.to_string())) {
            eprintln!("Realtime join send error: {e}; reconnecting...");
            thread::sleep(Duration::from_secs(2));
            continue;
        }

        // Wait for `phx_reply` status=ok before announcing ready so zero pushes are missed
        let mut joined = false;
        for _ in 0..10 {
            match ws.read() {
                Ok(Message::Text(txt)) => {
                    if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                        if v.get("event").and_then(Value::as_str) == Some("phx_reply")
                            && v.pointer("/payload/status").and_then(Value::as_str) == Some("ok")
                        {
                            joined = true;
                            break;
                        }
                    }
                }
                Ok(Message::Ping(p)) => {
                    let _ = ws.send(Message::Pong(p));
                }
                _ => break,
            }
        }
        if !joined {
            eprintln!("Realtime phx_join did not confirm ok; reconnecting...");
            thread::sleep(Duration::from_secs(2));
            continue;
        }
        eprintln!("Realtime connected! Waiting for remote prompts (0 idle HTTP polls)...");

        // Drain any prompt pushed while connecting/joining
        if drain_inbox(&client, st, dir, exec).unwrap_or(0) > 0 && once {
            return Ok(());
        }

        let mut last_hb = Instant::now();
        let mut last_presence = Instant::now();

        loop {
            // Keep Phoenix WebSocket alive every 25s
            if last_hb.elapsed() >= Duration::from_secs(25) {
                let hb = json!({
                    "topic": "phoenix",
                    "event": "heartbeat",
                    "payload": {},
                    "ref": ref_counter.to_string()
                });
                ref_counter += 1;
                if ws.send(Message::Text(hb.to_string())).is_err() {
                    break;
                }
                last_hb = Instant::now();
            }

            // Refresh peer presence every 60s (also acts as missed-message safety net)
            if last_presence.elapsed() >= Duration::from_secs(60) {
                if let Ok(n) = drain_inbox(&client, st, dir, exec) {
                    if n > 0 && once {
                        return Ok(());
                    }
                }
                last_presence = Instant::now();
            }

            match ws.read() {
                Ok(Message::Text(txt)) => {
                    if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                        let event = v.get("event").and_then(Value::as_str).unwrap_or("");
                        if event == "broadcast" {
                            let inner_event = v
                                .pointer("/payload/event")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            let target = v
                                .pointer("/payload/payload/to_peer")
                                .and_then(Value::as_str);
                            let relevant = target
                                .map(|t| t.eq_ignore_ascii_case(&st.peer_name))
                                .unwrap_or(true);
                            if inner_event == "push" && relevant {
                                match drain_inbox(&client, st, dir, exec) {
                                    Ok(n) if n > 0 && once => return Ok(()),
                                    Ok(_) => {}
                                    Err(e) => eprintln!("Inbox pull error after wakeup: {e}"),
                                }
                            }
                        }
                    }
                }
                Ok(Message::Ping(p)) => {
                    let _ = ws.send(Message::Pong(p));
                }
                Ok(Message::Close(_)) => break,
                Ok(_) => {}
                Err(tungstenite::Error::Io(ref io_err))
                    if matches!(
                        io_err.kind(),
                        ErrorKind::WouldBlock | ErrorKind::TimedOut
                    ) =>
                {
                    // Normal 5s read timeout — loop to check heartbeat timer
                }
                Err(e) => {
                    eprintln!("Realtime stream disconnected ({e}); reconnecting in 2s...");
                    break;
                }
            }
        }

        thread::sleep(Duration::from_secs(2));
    }
}
