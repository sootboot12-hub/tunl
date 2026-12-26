use crate::api::A2aClient;
use crate::state::{load_host, load_peer};
use serde_json::{json, Value};
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::Path;
use tunl_core::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpRole {
    Host,
    Peer,
}

pub struct McpConfig {
    pub role: McpRole,
    pub work_dir: std::path::PathBuf,
}

fn write_line(out: &mut impl Write, val: &Value) -> io::Result<()> {
    writeln!(out, "{}", serde_json::to_string(val).unwrap_or_else(|_| "{}".into()))?;
    out.flush()
}

fn ok(text: String) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "isError": false })
}

fn err(text: String) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "isError": true })
}

fn host_tools() -> Value {
    json!([
        {
            "name": "a2a_status",
            "description": "Get A2A channel status, join QR URL, and connected peers.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "a2a_push",
            "description": "Push a prompt (and optional local file paths) from this host agent to a paired peer agent or broadcast to the channel.",
            "inputSchema": {
                "type": "object",
                "required": ["prompt"],
                "properties": {
                    "prompt": { "type": "string" },
                    "to_peer": { "type": "string", "description": "Optional target peer name; omit to broadcast" },
                    "file_paths": { "type": "array", "items": { "type": "string" }, "description": "Optional relative file paths to attach" },
                    "allowed_paths": { "type": "array", "items": { "type": "string" }, "description": "Optional glob allowlist for files returned in replies" }
                }
            }
        },
        {
            "name": "a2a_replies",
            "description": "List peer replies wrapped safely with untrusted-data boundaries.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "parent_id": { "type": "string", "description": "Optional filter by pushed envelope ID" }
                }
            }
        },
        {
            "name": "a2a_ack",
            "description": "Acknowledge or reject a peer reply, optionally writing its validated files to disk.",
            "inputSchema": {
                "type": "object",
                "required": ["envelope_id", "status"],
                "properties": {
                    "envelope_id": { "type": "string" },
                    "status": { "type": "string", "enum": ["acked", "rejected"] },
                    "note": { "type": "string" },
                    "apply_files": { "type": "boolean", "default": false, "description": "Write reply files safely to work_dir (only if status=acked)" }
                }
            }
        }
    ])
}

fn peer_tools() -> Value {
    json!([
        {
            "name": "a2a_inbox",
            "description": "Fetch prompts pushed by the paired remote host to this local agent. Any attached files are written safely inside .tunl-a2a/inbox/<envelope_id>/.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "unread_only": { "type": "boolean", "default": true }
                }
            }
        },
        {
            "name": "a2a_reply",
            "description": "Send a text result (and optional local output file paths) back to the paired remote host for a pushed prompt.",
            "inputSchema": {
                "type": "object",
                "required": ["parent_id", "text"],
                "properties": {
                    "parent_id": { "type": "string" },
                    "text": { "type": "string" },
                    "file_paths": { "type": "array", "items": { "type": "string" } }
                }
            }
        }
    ])
}

pub fn read_local_files(base: &Path, paths: &[String]) -> Result<Vec<FilePayload>, String> {
    let mut out = Vec::new();
    for raw in paths {
        let rel = normalize_rel_path(raw)?;
        let content = fs::read_to_string(base.join(&rel))
            .map_err(|e| format!("failed reading {rel}: {e}"))?;
        out.push(FilePayload { path: rel, content });
    }
    Ok(out)
}

pub fn write_files_safely(
    dest_dir: &Path,
    files: &[FilePayload],
    allowed_paths: &[String],
) -> Result<Vec<String>, String> {
    let report = check_files(files, allowed_paths, &SafetyLimits::default());
    if !report.ok {
        return Err(format!(
            "Safety check blocked file write: {}",
            report.errors.join("; ")
        ));
    }
    let mut written = Vec::new();
    for f in &report.normalized_files {
        let full = dest_dir.join(&f.path);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
        }
        fs::write(&full, &f.content).map_err(|e| format!("write {}: {e}", f.path))?;
        written.push(f.path.clone());
    }
    Ok(written)
}

fn call_host(cfg: &McpConfig, name: &str, args: &Value) -> Value {
    let st = match load_host(&cfg.work_dir) {
        Ok(s) => s,
        Err(e) => return err(e),
    };
    let client = A2aClient::new(&st.api_url);

    match name {
        "a2a_status" => match client.channel_status(&st.join_code) {
            Ok(s) => ok(serde_json::to_string_pretty(&json!({
                "join_code": st.join_code,
                "join_url": st.join_url,
                "status": s
            }))
            .unwrap_or_default()),
            Err(e) => err(e),
        },
        "a2a_push" => {
            let prompt = args.get("prompt").and_then(Value::as_str).unwrap_or("").trim();
            if prompt.is_empty() {
                return err("prompt is required".into());
            }
            let to_peer = args.get("to_peer").and_then(Value::as_str).map(String::from);
            let file_paths: Vec<String> = args
                .get("file_paths")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                .unwrap_or_default();
            let allowed_paths: Vec<String> = args
                .get("allowed_paths")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                .unwrap_or_default();
            let files = match read_local_files(&cfg.work_dir, &file_paths) {
                Ok(f) => f,
                Err(e) => return err(e),
            };
            match client.push(
                &st.join_code,
                &st.host_secret,
                &PushEnvelopeRequest {
                    prompt: prompt.into(),
                    to_peer,
                    files,
                    constraints: EnvelopeConstraints {
                        allowed_paths,
                        max_bytes: None,
                        metadata: json!({}),
                    },
                },
            ) {
                Ok(r) => ok(serde_json::to_string_pretty(&r.envelope).unwrap_or_default()),
                Err(e) => err(e),
            }
        }
        "a2a_replies" => {
            let parent_id = args.get("parent_id").and_then(Value::as_str);
            match client.list_replies(&st.join_code, &st.host_secret, parent_id) {
                Ok(r) => {
                    let wrapped: Vec<Value> = r
                        .envelopes
                        .iter()
                        .map(|e| {
                            json!({
                                "id": e.id,
                                "parent_id": e.parent_id,
                                "from": e.from_name,
                                "status": e.status,
                                "files": e.files.iter().map(|f| &f.path).collect::<Vec<_>>(),
                                "safe_content": wrap_untrusted_envelope(&e.id, &e.from_name, &e.prompt, &e.files)
                            })
                        })
                        .collect();
                    ok(serde_json::to_string_pretty(&wrapped).unwrap_or_default())
                }
                Err(e) => err(e),
            }
        }
        "a2a_ack" => {
            let Some(env_id) = args.get("envelope_id").and_then(Value::as_str) else {
                return err("envelope_id is required".into());
            };
            let status = args.get("status").and_then(Value::as_str).unwrap_or("acked");
            let note = args.get("note").and_then(Value::as_str).map(String::from);
            let apply = args
                .get("apply_files")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            let mut written = Vec::new();
            if apply && status == "acked" {
                let replies = match client.list_replies(&st.join_code, &st.host_secret, None) {
                    Ok(r) => r.envelopes,
                    Err(e) => return err(e),
                };
                let Some(env) = replies.into_iter().find(|e| e.id == env_id) else {
                    return err(format!("reply {env_id} not found"));
                };
                match write_files_safely(&cfg.work_dir, &env.files, &env.constraints.allowed_paths) {
                    Ok(w) => written = w,
                    Err(e) => return err(e),
                }
            }

            match client.ack_envelope(
                &st.join_code,
                env_id,
                &st.host_secret,
                &AckEnvelopeRequest {
                    status: status.into(),
                    note,
                },
            ) {
                Ok(r) => ok(serde_json::to_string_pretty(&json!({
                    "envelope": r.envelope,
                    "files_written": written
                }))
                .unwrap_or_default()),
                Err(e) => err(e),
            }
        }
        _ => err(format!("unknown host tool: {name}")),
    }
}

fn call_peer(cfg: &McpConfig, name: &str, args: &Value) -> Value {
    let st = match load_peer(&cfg.work_dir) {
        Ok(s) => s,
        Err(e) => return err(e),
    };
    let client = A2aClient::new(&st.api_url);

    match name {
        "a2a_inbox" => {
            let unread = args
                .get("unread_only")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            match client.peer_inbox(&st.join_code, &st.peer_token, unread) {
                Ok(r) => {
                    let mut items = Vec::new();
                    for env in &r.envelopes {
                        let mut saved_paths = Vec::new();
                        if !env.files.is_empty() {
                            let inbox_dir = cfg
                                .work_dir
                                .join(".tunl-a2a")
                                .join("inbox")
                                .join(&env.id);
                            if let Ok(w) = write_files_safely(&inbox_dir, &env.files, &[]) {
                                saved_paths = w
                                    .into_iter()
                                    .map(|p| inbox_dir.join(p).display().to_string())
                                    .collect();
                            }
                        }
                        items.push(json!({
                            "id": env.id,
                            "from": env.from_name,
                            "status": env.status,
                            "prompt": env.prompt,
                            "allowed_paths": env.constraints.allowed_paths,
                            "metadata": env.constraints.metadata,
                            "saved_files": saved_paths
                        }));
                    }
                    ok(serde_json::to_string_pretty(&items).unwrap_or_default())
                }
                Err(e) => err(e),
            }
        }
        "a2a_reply" => {
            let Some(parent_id) = args.get("parent_id").and_then(Value::as_str) else {
                return err("parent_id is required".into());
            };
            let text = args.get("text").and_then(Value::as_str).unwrap_or("").trim();
            let file_paths: Vec<String> = args
                .get("file_paths")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                .unwrap_or_default();
            let files = match read_local_files(&cfg.work_dir, &file_paths) {
                Ok(f) => f,
                Err(e) => return err(e),
            };
            match client.reply(
                &st.join_code,
                &st.peer_token,
                &ReplyEnvelopeRequest {
                    parent_id: parent_id.into(),
                    text: text.into(),
                    files,
                },
            ) {
                Ok(r) => ok(serde_json::to_string_pretty(&r.envelope).unwrap_or_default()),
                Err(e) => err(e),
            }
        }
        _ => err(format!("unknown peer tool: {name}")),
    }
}

pub fn run_mcp_stdio(cfg: McpConfig) -> Result<(), String> {
    let stdin = io::stdin();
    let mut stdout = io::stdout();

    for line in stdin.lock().lines() {
        let line = line.map_err(|e| format!("stdin error: {e}"))?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                let _ = write_line(
                    &mut stdout,
                    &json!({ "jsonrpc": "2.0", "id": Value::Null, "error": { "code": -32700, "message": e.to_string() } }),
                );
                continue;
            }
        };
        let Some(id) = msg.get("id").cloned() else {
            continue;
        };
        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
        let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

        let resp = match method {
            "initialize" => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": { "tools": {} },
                    "serverInfo": {
                        "name": match cfg.role { McpRole::Host => "tunl-a2a-host", McpRole::Peer => "tunl-a2a-peer" },
                        "version": env!("CARGO_PKG_VERSION")
                    }
                }
            }),
            "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
            "tools/list" => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "tools": match cfg.role { McpRole::Host => host_tools(), McpRole::Peer => peer_tools() } }
            }),
            "tools/call" => {
                let name = params.get("name").and_then(Value::as_str).unwrap_or("");
                let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
                let res = match cfg.role {
                    McpRole::Host => call_host(&cfg, name, &args),
                    McpRole::Peer => call_peer(&cfg, name, &args),
                };
                json!({ "jsonrpc": "2.0", "id": id, "result": res })
            }
            _ => json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": format!("Method not found: {method}") }
            }),
        };
        write_line(&mut stdout, &resp).map_err(|e| format!("stdout error: {e}"))?;
    }
    Ok(())
}
