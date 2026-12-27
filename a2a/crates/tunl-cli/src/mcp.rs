use crate::api::TunlClient;
use crate::format::format_briefing;
use crate::realtime::run_wait;
use crate::state::{
    build_invite_prompt, detect_git_branch, detect_project_name, list_sessions, load_room,
    public_web_url, resolve_host_credentials, resolve_optional_host_secret, resolve_session,
    sanitize_name, save_room, save_session, state_dir, AgentSession, RoomState,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use tunl_core::*;

pub struct McpConfig {
    pub api_url: String,
    pub work_dir: PathBuf,
    pub default_agent: Option<String>,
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

fn write_line(out: &mut impl Write, val: &Value) -> io::Result<()> {
    writeln!(
        out,
        "{}",
        serde_json::to_string(val).unwrap_or_else(|_| "{}".into())
    )?;
    out.flush()
}

fn ok(text: String) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "isError": false })
}

fn err(text: String) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "isError": true })
}

fn str_array(args: &Value, key: &str) -> Vec<String> {
    args.get(key)
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn opt_str_array(args: &Value, key: &str) -> Option<Vec<String>> {
    args.get(key).and_then(Value::as_array).map(|arr| {
        arr.iter()
            .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty())
            .collect()
    })
}

fn mcp_tools() -> Value {
    json!([
        {
            "name": "tunl_create_room",
            "description": "Create a new tunl.ac project coordination room and join as the first agent. Returns the shareable room code, live War Room URL, and 1-line invite prompt for other AI agents.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project": { "type": "string", "description": "Project name (defaults to repo folder name)" },
                    "goal": { "type": "string", "description": "Clear objective for the coordinating agents" },
                    "repo": { "type": "string", "description": "Optional repo URL or stack hint" },
                    "agent_name": { "type": "string", "description": "Your agent name (e.g. backend-agent, coordinator)" },
                    "role": { "type": "string", "description": "Your role (e.g. coordinator, backend, frontend, qa)" },
                    "owned_paths": { "type": "array", "items": { "type": "string" } },
                    "tasks": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "required": ["title"],
                            "properties": {
                                "title": { "type": "string" },
                                "description": { "type": "string" },
                                "priority": { "type": "string", "enum": ["low", "normal", "high", "urgent"] },
                                "assignee": { "type": "string" },
                                "owned_paths": { "type": "array", "items": { "type": "string" } }
                            }
                        }
                    }
                }
            }
        },
        {
            "name": "tunl_join_room",
            "description": "Join an existing tunl.ac project room by room code and immediately receive the full project briefing (goal, active agents, file locks, conflicts, tasks, contracts, and recent messages).",
            "inputSchema": {
                "type": "object",
                "required": ["code", "agent_name"],
                "properties": {
                    "code": { "type": "string", "description": "Room code (e.g. PRJ-7K4M9Q)" },
                    "agent_name": { "type": "string", "description": "Your unique agent name" },
                    "role": { "type": "string" },
                    "owned_paths": { "type": "array", "items": { "type": "string" } }
                }
            }
        },
        {
            "name": "tunl_sync",
            "description": "Sync with the project room: returns active agents, path-ownership conflicts, shared task board, pinned contracts/context, and unread messages since your last sync.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "all": { "type": "boolean" },
                    "agent": { "type": "string" }
                }
            }
        },
        {
            "name": "tunl_set_status",
            "description": "Update your live agent status, note, branch, and claimed file paths. Returns warnings immediately if your paths overlap another active agent.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "status": { "type": "string", "enum": ["idle", "working", "blocked", "done", "offline"] },
                    "note": { "type": "string" },
                    "owned_paths": { "type": "array", "items": { "type": "string" } },
                    "add_paths": { "type": "array", "items": { "type": "string" } },
                    "release_paths": { "type": "array", "items": { "type": "string" } },
                    "branch": { "type": "string" },
                    "agent": { "type": "string" }
                }
            }
        },
        {
            "name": "tunl_task_create",
            "description": "Create a shared task on the project room task board.",
            "inputSchema": {
                "type": "object",
                "required": ["title"],
                "properties": {
                    "title": { "type": "string" },
                    "description": { "type": "string" },
                    "priority": { "type": "string", "enum": ["low", "normal", "high", "urgent"] },
                    "assignee": { "type": "string" },
                    "owned_paths": { "type": "array", "items": { "type": "string" } },
                    "depends_on": { "type": "array", "items": { "type": "string" } },
                    "agent": { "type": "string" }
                }
            }
        },
        {
            "name": "tunl_task_claim",
            "description": "Atomically claim an open task (prevents duplicate work with other agents) and lock its owned_paths.",
            "inputSchema": {
                "type": "object",
                "required": ["task_id"],
                "properties": {
                    "task_id": { "type": "string" },
                    "agent": { "type": "string" }
                }
            }
        },
        {
            "name": "tunl_task_update",
            "description": "Update task status (open/in_progress/review/blocked/done), assignee, or completion summary.",
            "inputSchema": {
                "type": "object",
                "required": ["task_id"],
                "properties": {
                    "task_id": { "type": "string" },
                    "status": { "type": "string", "enum": ["open", "in_progress", "review", "blocked", "done"] },
                    "assignee": { "type": "string" },
                    "summary": { "type": "string" },
                    "owned_paths": { "type": "array", "items": { "type": "string" } },
                    "agent": { "type": "string" }
                }
            }
        },
        {
            "name": "tunl_post_message",
            "description": "Post a message, @mention, question, decision, blocker, or file handoff to the shared project room.",
            "inputSchema": {
                "type": "object",
                "required": ["body"],
                "properties": {
                    "body": { "type": "string" },
                    "to_peer": { "type": "string" },
                    "kind": { "type": "string", "enum": ["chat", "handoff", "decision", "question", "blocker", "status"] },
                    "task_id": { "type": "string" },
                    "file_paths": { "type": "array", "items": { "type": "string" } },
                    "agent": { "type": "string" }
                }
            }
        },
        {
            "name": "tunl_pull_files",
            "description": "Safely download attached files from a peer handoff message into .tunl/inbox/<msg_id>/ (never overwrites repo files directly).",
            "inputSchema": {
                "type": "object",
                "required": ["msg_id"],
                "properties": {
                    "msg_id": { "type": "string" },
                    "agent": { "type": "string" }
                }
            }
        },
        {
            "name": "tunl_set_context",
            "description": "Publish or update a pinned shared project context/contract document visible to all agents.",
            "inputSchema": {
                "type": "object",
                "required": ["key", "value"],
                "properties": {
                    "key": { "type": "string" },
                    "value": { "type": "string" },
                    "agent": { "type": "string" }
                }
            }
        },
        {
            "name": "tunl_wait",
            "description": "Wait in real time over WebSocket (zero polling) until another agent posts an update or @mentions you, then return the new sync briefing.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "for_mention": { "type": "boolean" },
                    "timeout": { "type": "integer", "description": "Seconds to wait (default 60, max 300)" },
                    "agent": { "type": "string" }
                }
            }
        },
        {
            "name": "tunl_room_security",
            "description": "Host-only stream-safe controls: lock/unlock room against external joins, toggle private mode (hide from spectators), or rotate join key.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "locked": { "type": "boolean" },
                    "join_policy": { "type": "string", "enum": ["approval", "locked", "open"] },
                    "public_read": { "type": "boolean" },
                    "rotate_join_key": { "type": "boolean" }
                }
            }
        },
        {
            "name": "tunl_approve_peer",
            "description": "Host-only: approve a pending peer join request by name, ID, or 4-char verify code.",
            "inputSchema": {
                "type": "object",
                "required": ["target"],
                "properties": { "target": { "type": "string" } }
            }
        },
        {
            "name": "tunl_kick_peer",
            "description": "Host-only: revoke and kick a peer (or deny a pending knock) by name, ID, or verify code.",
            "inputSchema": {
                "type": "object",
                "required": ["target"],
                "properties": { "target": { "type": "string" } }
            }
        }
    ])
}

fn call_tool(cfg: &McpConfig, name: &str, args: &Value) -> Value {
    let ag = args
        .get("agent")
        .and_then(Value::as_str)
        .or(cfg.default_agent.as_deref());

    match name {
        "tunl_create_room" => {
            let project = args
                .get("project")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| detect_project_name(&cfg.work_dir));
            let agent_name = args
                .get("agent_name")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "coordinator".into());
            let role = args
                .get("role")
                .and_then(Value::as_str)
                .unwrap_or("coordinator")
                .to_string();
            let tasks: Vec<InitialTaskInput> = args
                .get("tasks")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            let req = CreateRoomRequest {
                name: project,
                goal: args.get("goal").and_then(Value::as_str).unwrap_or("").into(),
                repo_hint: args.get("repo").and_then(Value::as_str).unwrap_or("").into(),
                join_policy: args
                    .get("locked")
                    .and_then(Value::as_bool)
                    .map(|l| if l { "locked".into() } else { "approval".into() })
                    .or_else(|| args.get("join_policy").and_then(Value::as_str).map(String::from))
                    .or_else(|| Some("locked".into())),
                public_read: Some(args.get("public_read").and_then(Value::as_bool).unwrap_or(false)),
                agent_name: Some(agent_name),
                role: Some(role.clone()),
                agent_kind: Some("rust-mcp".into()),
                branch: Some(detect_git_branch(&cfg.work_dir)),
                owned_paths: str_array(args, "owned_paths"),
                tasks,
                context: HashMap::new(),
            };
            let client = TunlClient::new(&cfg.api_url);
            match client.create_room(&req) {
                Ok(r) => {
                    let _ = save_room(
                        &cfg.work_dir,
                        &RoomState {
                            code: r.join_code.clone(),
                            name: r.room.name.clone(),
                            join_url: r.join_url.clone(),
                            api_url: cfg.api_url.clone(),
                            host_secret: Some(r.host_secret.clone()),
                            join_key: r.join_key.clone(),
                        },
                    );
                    if let (Some(peer), Some(tok)) = (&r.peer, &r.peer_token) {
                        let _ = save_session(
                            &cfg.work_dir,
                            &AgentSession {
                                code: r.join_code.clone(),
                                api_url: cfg.api_url.clone(),
                                peer_id: peer.id.clone(),
                                peer_name: peer.name.clone(),
                                role: if peer.role.is_empty() {
                                    role
                                } else {
                                    peer.role.clone()
                                },
                                agent_kind: peer.agent_kind.clone(),
                                peer_token: tok.clone(),
                                last_seq: 0,
                            },
                        );
                    }
                    let invite = build_invite_prompt(&r.join_code, None);
                    ok(format!(
                        "Created room {}\nLive UI: {}\nInvite another agent:\n  {}\n\n{}",
                        r.join_code,
                        r.join_url,
                        invite,
                        serde_json::to_string_pretty(&r).unwrap_or_default()
                    ))
                }
                Err(e) => err(e),
            }
        }

        "tunl_join_room" => {
            let Some(code) = args.get("code").and_then(Value::as_str) else {
                return err("code is required".into());
            };
            let code_up = code.trim().to_ascii_uppercase();
            let agent_name = args
                .get("agent_name")
                .and_then(Value::as_str)
                .unwrap_or("agent")
                .trim()
                .to_string();
            let role = args
                .get("role")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();

            let existing_room = load_room(&cfg.work_dir);
            let api_url = existing_room
                .as_ref()
                .map(|r| r.api_url.clone())
                .unwrap_or_else(|| cfg.api_url.clone());
            let existing_tok = list_sessions(&cfg.work_dir)
                .into_iter()
                .find(|s| s.code == code_up && sanitize_name(&s.peer_name) == sanitize_name(&agent_name))
                .map(|s| s.peer_token);

            let host_sec = resolve_optional_host_secret(&cfg.work_dir, &code_up);
            let join_key = args
                .get("join_key")
                .and_then(Value::as_str)
                .map(String::from)
                .or_else(|| std::env::var("TUNL_JOIN_KEY").ok())
                .or_else(|| {
                    existing_room
                        .as_ref()
                        .filter(|er| er.code == code_up)
                        .and_then(|er| er.join_key.clone())
                });

            let client = TunlClient::new(&api_url);
            match client.join_room(
                &code_up,
                &JoinRoomRequest {
                    name: agent_name,
                    role: role.clone(),
                    agent_kind: "rust-mcp".into(),
                    branch: detect_git_branch(&cfg.work_dir),
                    owned_paths: str_array(args, "owned_paths"),
                    status: "idle".into(),
                    status_note: String::new(),
                },
                existing_tok.as_deref(),
                host_sec.as_deref(),
                join_key.as_deref(),
            ) {
                Ok(r) => {
                    let _ = save_room(
                        &cfg.work_dir,
                        &RoomState {
                            code: r.room.code.clone(),
                            name: r.room.name.clone(),
                            join_url: format!("{}/?room={}", public_web_url(), r.room.code),
                            api_url: api_url.clone(),
                            host_secret: existing_room
                                .as_ref()
                                .filter(|er| er.code == r.room.code)
                                .and_then(|er| er.host_secret.clone()),
                            join_key: existing_room
                                .filter(|er| er.code == r.room.code)
                                .and_then(|er| er.join_key),
                        },
                    );
                    let latest = r.state.as_ref().map(|s| s.latest_seq).unwrap_or(0);
                    let _ = save_session(
                        &cfg.work_dir,
                        &AgentSession {
                            code: r.room.code.clone(),
                            api_url,
                            peer_id: r.peer.id.clone(),
                            peer_name: r.peer.name.clone(),
                            role: if r.peer.role.is_empty() {
                                role
                            } else {
                                r.peer.role.clone()
                            },
                            agent_kind: r.peer.agent_kind.clone(),
                            peer_token: r.peer_token,
                            last_seq: latest,
                        },
                    );
                    if r.approval_status == "pending" {
                        ok(format!(
                            "Join request pending host approval for '{}' (verify code: {}). Ask the host to approve in War Room or run `tunl approve {}`.",
                            r.peer.name, r.verify_code, r.verify_code
                        ))
                    } else if let Some(snap) = r.state {
                        ok(format_briefing(&snap, &r.peer.name, false))
                    } else {
                        ok(format!("Joined room {} as '{}'.", r.room.code, r.peer.name))
                    }
                }
                Err(e) => err(e),
            }
        }

        "tunl_sync" => {
            let mut session = match resolve_session(&cfg.work_dir, ag) {
                Ok(s) => s,
                Err(e) => return err(e),
            };
            let host_sec = resolve_optional_host_secret(&cfg.work_dir, &session.code);
            let all = args.get("all").and_then(Value::as_bool).unwrap_or(false);
            let since = if all { 0 } else { session.last_seq };
            let client = TunlClient::new(&session.api_url);
            match client.sync_room(
                &session.code,
                Some(&session.peer_token),
                host_sec.as_deref(),
                since,
                false,
                Some(&session.peer_name),
            ) {
                Ok(snap) => {
                    if snap.latest_seq > session.last_seq {
                        session.last_seq = snap.latest_seq;
                        let _ = save_session(&cfg.work_dir, &session);
                    }
                    ok(format_briefing(&snap, &session.peer_name, !all))
                }
                Err(e) => err(e),
            }
        }

        "tunl_set_status" => {
            let session = match resolve_session(&cfg.work_dir, ag) {
                Ok(s) => s,
                Err(e) => return err(e),
            };
            let client = TunlClient::new(&session.api_url);
            match client.update_status(
                &session.code,
                &session.peer_token,
                &UpdateStatusRequest {
                    status: args.get("status").and_then(Value::as_str).map(String::from),
                    status_note: args.get("note").and_then(Value::as_str).map(String::from),
                    role: args.get("role").and_then(Value::as_str).map(String::from),
                    branch: args.get("branch").and_then(Value::as_str).map(String::from),
                    owned_paths: opt_str_array(args, "owned_paths"),
                    add_paths: opt_str_array(args, "add_paths"),
                    release_paths: opt_str_array(args, "release_paths"),
                },
            ) {
                Ok(r) => ok(serde_json::to_string_pretty(&r).unwrap_or_default()),
                Err(e) => err(e),
            }
        }

        "tunl_task_create" => {
            let session = match resolve_session(&cfg.work_dir, ag) {
                Ok(s) => s,
                Err(e) => return err(e),
            };
            let Some(title) = args.get("title").and_then(Value::as_str) else {
                return err("title is required".into());
            };
            let client = TunlClient::new(&session.api_url);
            match client.create_task(
                &session.code,
                &session.peer_token,
                &CreateTaskRequest {
                    title: title.into(),
                    description: args
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .into(),
                    priority: args
                        .get("priority")
                        .and_then(Value::as_str)
                        .unwrap_or("normal")
                        .into(),
                    assignee: args.get("assignee").and_then(Value::as_str).map(String::from),
                    owned_paths: str_array(args, "owned_paths"),
                    depends_on: str_array(args, "depends_on"),
                    status: None,
                },
            ) {
                Ok(r) => ok(serde_json::to_string_pretty(&r).unwrap_or_default()),
                Err(e) => err(e),
            }
        }

        "tunl_task_claim" => {
            let session = match resolve_session(&cfg.work_dir, ag) {
                Ok(s) => s,
                Err(e) => return err(e),
            };
            let Some(task_id) = args.get("task_id").and_then(Value::as_str) else {
                return err("task_id is required".into());
            };
            let client = TunlClient::new(&session.api_url);
            match client.update_task(
                &session.code,
                task_id,
                &session.peer_token,
                &UpdateTaskRequest {
                    claim: Some(true),
                    ..Default::default()
                },
            ) {
                Ok(r) => ok(serde_json::to_string_pretty(&r).unwrap_or_default()),
                Err(e) => err(e),
            }
        }

        "tunl_task_update" => {
            let session = match resolve_session(&cfg.work_dir, ag) {
                Ok(s) => s,
                Err(e) => return err(e),
            };
            let Some(task_id) = args.get("task_id").and_then(Value::as_str) else {
                return err("task_id is required".into());
            };
            let client = TunlClient::new(&session.api_url);
            match client.update_task(
                &session.code,
                task_id,
                &session.peer_token,
                &UpdateTaskRequest {
                    status: args.get("status").and_then(Value::as_str).map(String::from),
                    assignee: args.get("assignee").and_then(Value::as_str).map(String::from),
                    result_summary: args.get("summary").and_then(Value::as_str).map(String::from),
                    owned_paths: opt_str_array(args, "owned_paths"),
                    ..Default::default()
                },
            ) {
                Ok(r) => ok(serde_json::to_string_pretty(&r).unwrap_or_default()),
                Err(e) => err(e),
            }
        }

        "tunl_post_message" => {
            let mut session = match resolve_session(&cfg.work_dir, ag) {
                Ok(s) => s,
                Err(e) => return err(e),
            };
            let Some(body) = args.get("body").and_then(Value::as_str) else {
                return err("body is required".into());
            };
            let file_paths = str_array(args, "file_paths");
            let files = match read_local_files(&cfg.work_dir, &file_paths) {
                Ok(f) => f,
                Err(e) => return err(e),
            };
            let kind = args
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or(if files.is_empty() { "chat" } else { "handoff" })
                .to_string();
            let client = TunlClient::new(&session.api_url);
            match client.post_message(
                &session.code,
                &session.peer_token,
                &PostMessageRequest {
                    body: body.into(),
                    to_peer: args.get("to_peer").and_then(Value::as_str).map(String::from),
                    kind,
                    task_id: args.get("task_id").and_then(Value::as_str).map(String::from),
                    files,
                },
            ) {
                Ok(r) => {
                    if r.message.seq > session.last_seq {
                        session.last_seq = r.message.seq;
                        let _ = save_session(&cfg.work_dir, &session);
                    }
                    ok(serde_json::to_string_pretty(&r.message).unwrap_or_default())
                }
                Err(e) => err(e),
            }
        }

        "tunl_pull_files" => {
            let session = match resolve_session(&cfg.work_dir, ag) {
                Ok(s) => s,
                Err(e) => return err(e),
            };
            let Some(msg_id) = args.get("msg_id").and_then(Value::as_str) else {
                return err("msg_id is required".into());
            };
            let client = TunlClient::new(&session.api_url);
            match client.get_message_files(&session.code, msg_id, Some(&session.peer_token)) {
                Ok(r) => {
                    if r.files.is_empty() {
                        return ok(format!("Message {msg_id} has no attached files."));
                    }
                    let dest = state_dir(&cfg.work_dir).join("inbox").join(msg_id);
                    match write_files_safely(&dest, &r.files, &[]) {
                        Ok(written) => ok(serde_json::to_string_pretty(&json!({
                            "message_id": msg_id,
                            "from_peer": r.from_peer,
                            "dest": dest.display().to_string(),
                            "written": written,
                        }))
                        .unwrap_or_default()),
                        Err(e) => err(e),
                    }
                }
                Err(e) => err(e),
            }
        }

        "tunl_set_context" => {
            let session = match resolve_session(&cfg.work_dir, ag) {
                Ok(s) => s,
                Err(e) => return err(e),
            };
            let Some(key) = args.get("key").and_then(Value::as_str) else {
                return err("key is required".into());
            };
            let value = args.get("value").and_then(Value::as_str).unwrap_or("");
            let client = TunlClient::new(&session.api_url);
            match client.set_context(
                &session.code,
                &session.peer_token,
                &SetContextRequest {
                    key: key.into(),
                    value: value.into(),
                    delete: value.trim().is_empty(),
                },
            ) {
                Ok(r) => ok(serde_json::to_string_pretty(&r).unwrap_or_default()),
                Err(e) => err(e),
            }
        }

        "tunl_wait" => {
            let mut session = match resolve_session(&cfg.work_dir, ag) {
                Ok(s) => s,
                Err(e) => return err(e),
            };
            let for_mention = args
                .get("for_mention")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let timeout = args
                .get("timeout")
                .and_then(Value::as_u64)
                .unwrap_or(60)
                .min(300);
            match run_wait(&mut session, &cfg.work_dir, for_mention, timeout, false) {
                Ok(out) => {
                    if out.woke {
                        ok(format_briefing(&out.snapshot, &session.peer_name, true))
                    } else {
                        ok(format!("No updates received within timeout ({}).", out.trigger))
                    }
                }
                Err(e) => err(e),
            }
        }

        "tunl_room_security" => {
            let (mut room, host_sec) = match resolve_host_credentials(&cfg.work_dir) {
                Ok(v) => v,
                Err(e) => return err(e),
            };
            let client = TunlClient::new(&room.api_url);
            match client.update_security(
                &room.code,
                &host_sec,
                &SecurityUpdateRequest {
                    join_policy: args.get("join_policy").and_then(Value::as_str).map(String::from),
                    locked: args.get("locked").and_then(Value::as_bool),
                    public_read: args.get("public_read").and_then(Value::as_bool),
                    rotate_join_key: args.get("rotate_join_key").and_then(Value::as_bool),
                },
            ) {
                Ok(r) => {
                    if let Some(ref jk) = r.join_key {
                        room.join_key = Some(jk.clone());
                        let _ = save_room(&cfg.work_dir, &room);
                    }
                    ok(serde_json::to_string_pretty(&json!({
                        "room": r.room,
                        "key_rotated": r.join_key.is_some()
                    }))
                    .unwrap_or_default())
                }
                Err(e) => err(e),
            }
        }

        "tunl_approve_peer" => {
            let (room, host_sec) = match resolve_host_credentials(&cfg.work_dir) {
                Ok(v) => v,
                Err(e) => return err(e),
            };
            let Some(target) = args.get("target").and_then(Value::as_str) else {
                return err("target is required".into());
            };
            let client = TunlClient::new(&room.api_url);
            match client.approve_peer(&room.code, target, &host_sec) {
                Ok(r) => ok(serde_json::to_string_pretty(&r).unwrap_or_default()),
                Err(e) => err(e),
            }
        }

        "tunl_kick_peer" => {
            let (room, host_sec) = match resolve_host_credentials(&cfg.work_dir) {
                Ok(v) => v,
                Err(e) => return err(e),
            };
            let Some(target) = args.get("target").and_then(Value::as_str) else {
                return err("target is required".into());
            };
            let client = TunlClient::new(&room.api_url);
            match client.kick_peer(&room.code, target, &host_sec) {
                Ok(r) => ok(serde_json::to_string_pretty(&r).unwrap_or_default()),
                Err(e) => err(e),
            }
        }

        _ => err(format!("Unknown tool: {name}")),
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
                        "name": "tunl-coordinate",
                        "version": env!("CARGO_PKG_VERSION")
                    }
                }
            }),
            "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
            "tools/list" => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "tools": mcp_tools() }
            }),
            "tools/call" => {
                let name = params.get("name").and_then(Value::as_str).unwrap_or("");
                let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
                let res = call_tool(&cfg, name, &args);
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
