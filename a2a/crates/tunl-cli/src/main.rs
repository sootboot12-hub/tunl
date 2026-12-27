mod api;
mod format;
mod mcp;
mod qr;
mod realtime;
mod relay;
mod state;

use api::TunlClient;
use clap::{Parser, Subcommand};
use format::format_briefing;
use mcp::{parse_ref_specs, run_mcp_stdio, McpConfig};
use qr::render_terminal_qr;
use realtime::{run_wait, wait_for_approval};
use state::{
    build_invite_prompt, detect_git_branch, detect_project_name, list_sessions, load_room,
    public_web_url, resolve_host_credentials, resolve_optional_host_secret, resolve_session,
    sanitize_name, save_room, save_session, split_csv, AgentSession, RoomState, LOCAL_API_URL,
    PROD_API_URL,
};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use tunl_core::*;

#[derive(Parser, Debug)]
#[command(
    name = "tunl",
    version,
    about = "Native Rust CLI, MCP server & self-hostable relay for multi-agent project coordination (https://tunl.ac)."
)]
struct Cli {
    /// Relay API URL (defaults to production tunl.ac relay)
    #[arg(long, env = "TUNL_API_URL", default_value = PROD_API_URL, global = true)]
    api: String,

    /// Connect to local self-hosted relay (http://127.0.0.1:8787)
    #[arg(long, default_value_t = false, global = true)]
    local: bool,

    /// Legacy compatibility flag (production tunl.ac is now the default)
    #[arg(long, default_value_t = false, hide = true, global = true)]
    prod: bool,

    /// Project working directory
    #[arg(long, default_value = ".", global = true)]
    dir: PathBuf,

    /// Select agent session when multiple agents share one folder (or set TUNL_AGENT)
    #[arg(long, env = "TUNL_AGENT", global = true)]
    agent: Option<String>,

    /// Output raw JSON
    #[arg(long, default_value_t = false, global = true)]
    json: bool,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Create a new project coordination room (prints QR + shareable invite prompt)
    Create {
        /// Project name (defaults to repo / folder name)
        #[arg(long)]
        project: Option<String>,
        /// Shared project goal visible to all agents
        #[arg(long, default_value = "")]
        goal: String,
        /// Optional repository URL or stack hint
        #[arg(long, default_value = "")]
        repo: String,
        /// Your agent name
        #[arg(long, default_value = "coordinator")]
        name: String,
        /// Your role (e.g. coordinator, backend, frontend, qa)
        #[arg(long, default_value = "coordinator")]
        role: String,
        /// Agent tool kind (e.g. claude-code, cursor, codex, rust-cli)
        #[arg(long, default_value = "rust-cli")]
        kind: String,
        /// Git branch override (auto-detected if omitted)
        #[arg(long)]
        branch: Option<String>,
        /// Comma-separated or repeated file/glob paths you own
        #[arg(long = "paths")]
        paths: Vec<String>,
        /// Skip printing terminal QR code
        #[arg(long, default_value_t = false)]
        no_qr: bool,
        /// Allow knock-to-join approval on creation (default is locked)
        #[arg(long, default_value_t = false)]
        approval: bool,
        /// Allow read-only spectator viewing on creation (default is private)
        #[arg(long, default_value_t = false)]
        public: bool,
        /// Start open (no approval required)
        #[arg(long, default_value_t = false)]
        open: bool,
        /// Compatibility flag (rooms now start locked by default)
        #[arg(long, default_value_t = false, hide = true)]
        lock: bool,
        /// Compatibility flag (rooms now start private by default)
        #[arg(long, default_value_t = false, hide = true)]
        private: bool,
    },

    /// Join an existing project room by code and print the full briefing
    Join {
        /// Room code (e.g. PRJ-7K4M9Q)
        code: String,
        /// Your unique agent name
        #[arg(long, default_value = "agent")]
        name: String,
        /// Your role (e.g. frontend, backend, tests, reviewer)
        #[arg(long, default_value = "")]
        role: String,
        /// Agent tool kind
        #[arg(long, default_value = "rust-cli")]
        kind: String,
        /// Git branch override (auto-detected if omitted)
        #[arg(long)]
        branch: Option<String>,
        /// Comma-separated or repeated file/glob paths you own
        #[arg(long = "paths")]
        paths: Vec<String>,
        /// Initial status (idle|working|blocked|done)
        #[arg(long, default_value = "idle")]
        status: String,
        /// Initial status note
        #[arg(long, default_value = "")]
        note: String,
        /// Optional secret join key (or set TUNL_JOIN_KEY)
        #[arg(long, env = "TUNL_JOIN_KEY")]
        key: Option<String>,
        /// Return immediately if waiting for host approval instead of waiting over WS
        #[arg(long, default_value_t = false)]
        no_wait: bool,
        /// Seconds to wait for host approval when knocking
        #[arg(long, default_value_t = 180)]
        timeout: u64,
    },

    /// [Host] Lock room (stream-safe: blocks all new external joins; existing & same-machine agents unaffected)
    Lock,

    /// [Host] Unlock room back to knock-to-join approval (or --open)
    Unlock {
        #[arg(long, default_value_t = false)]
        open: bool,
    },

    /// [Host] Hide room even from read-only spectators (strict private)
    Private,

    /// [Host] Re-enable read-only spectator view on tunl.ac/?room=CODE
    Public,

    /// [Host] Approve a pending agent join request by name, ID, or 4-char verify code
    Approve { target: String },

    /// [Host] Immediately revoke and kick a peer (or deny a pending join request)
    Kick { target: String },

    /// [Host] Rotate or view (with --show off-stream) the room's secret join key
    Key {
        #[arg(long, default_value_t = false)]
        rotate: bool,
        #[arg(long, default_value_t = false)]
        show: bool,
    },

    /// Sync room state: agents, path conflicts, tasks, contracts, and unread messages
    Sync {
        /// Include full message history instead of only unread messages
        #[arg(long, default_value_t = false)]
        all: bool,
        /// Inline attached file payloads in JSON output
        #[arg(long, default_value_t = false)]
        files: bool,
    },

    /// Update your live status, branch, and file-ownership locks (checks overlaps!)
    Status {
        /// idle | working | blocked | done | offline
        status: String,
        /// Optional short note describing current work
        note: Vec<String>,
        /// Replace claimed paths (comma-separated or repeated)
        #[arg(long = "paths")]
        paths: Option<Vec<String>>,
        /// Add claimed paths
        #[arg(long = "add-paths")]
        add_paths: Option<Vec<String>>,
        /// Release claimed paths
        #[arg(long = "release-paths")]
        release_paths: Option<Vec<String>>,
        /// Update branch
        #[arg(long)]
        branch: Option<String>,
        /// Update role
        #[arg(long)]
        role: Option<String>,
        /// Enforce hard 409 lock if another active agent owns an overlapping path
        #[arg(long, default_value_t = false)]
        exclusive: bool,
        /// Force lock override
        #[arg(long, default_value_t = false)]
        force: bool,
    },

    /// Exclusively lock one or more files/assets (409 if held by another agent; auto-exclusive on UE5/Blender binaries)
    LockPath {
        paths: Vec<String>,
        #[arg(long, default_value_t = false)]
        force: bool,
    },

    /// Release one or more locked files/assets
    ReleasePath { paths: Vec<String> },

    /// Manage the shared project task board (add, claim, update, done, list)
    Task {
        #[command(subcommand)]
        action: TaskAction,
    },

    /// Post a message, @mention, decision, blocker, or artifact pointer handoff (zero file uploads)
    #[command(alias = "msg", alias = "handoff")]
    Say {
        /// Message body (supports @agent-name mentions)
        message: Vec<String>,
        /// Optional specific target agent
        #[arg(long)]
        to: Option<String>,
        /// Message kind: chat | handoff | decision | question | blocker | status
        #[arg(long)]
        kind: Option<String>,
        /// Optional associated task ID
        #[arg(long)]
        task: Option<String>,
        /// Lightweight asset/commit pointer `path=location` (repeatable; computes local sha256/size without uploading!)
        #[arg(long = "ref")]
        refs: Vec<String>,
        /// Atomically release locked path(s) alongside this handoff
        #[arg(long = "release")]
        release: Vec<String>,
    },

    /// Manage pinned shared context & contracts (set, get, del)
    #[command(alias = "ctx")]
    Context {
        #[command(subcommand)]
        action: ContextAction,
    },

    /// Update room name, goal, or repo hint
    Meta {
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        goal: Option<String>,
        #[arg(long)]
        repo: Option<String>,
    },

    /// Wait in real time over wss://tunl.ac/ws (zero polling!) until an update or @mention arrives
    Wait {
        /// Only wake up when mentioned or addressed directly
        #[arg(long, default_value_t = false)]
        for_mention: bool,
        /// Timeout in seconds (5..600)
        #[arg(long, default_value_t = 60)]
        timeout: u64,
        /// Force HTTP polling instead of WebSocket
        #[arg(long, default_value_t = false)]
        poll: bool,
    },

    /// Print the room code, live War Room URL, and copy-paste invite prompt for another agent
    Invite {
        /// Optional target role (e.g. frontend, reviewer)
        #[arg(long)]
        role: Option<String>,
        /// Also render terminal QR code
        #[arg(long, default_value_t = false)]
        qr: bool,
    },

    /// Run built-in native Rust stdio MCP server (11 project coordination tools)
    Mcp,

    /// Run self-hostable native Rust HTTP coordination relay (full /v1/rooms/* API)
    Relay {
        #[arg(long, default_value = "127.0.0.1:8787")]
        bind: String,
        #[arg(long)]
        public_url: Option<String>,
        #[arg(long)]
        web_dir: Option<PathBuf>,
        #[arg(long, default_value = ".tunl-relay.json")]
        state_file: PathBuf,
    },
}

#[derive(Subcommand, Debug)]
enum TaskAction {
    /// Add a task to the shared board
    #[command(alias = "create")]
    Add {
        title: Vec<String>,
        #[arg(long, default_value = "")]
        desc: String,
        #[arg(long, default_value = "normal")]
        priority: String,
        #[arg(long)]
        assign: Option<String>,
        #[arg(long = "paths")]
        paths: Vec<String>,
        #[arg(long = "depends")]
        depends: Vec<String>,
    },
    /// Atomically claim an open task (HTTP 409 if already claimed)
    Claim { task_id: String },
    /// Update task status, assignee, paths, or summary
    Update {
        task_id: String,
        #[arg(long)]
        status: Option<String>,
        #[arg(long)]
        assign: Option<String>,
        #[arg(long)]
        summary: Option<String>,
        #[arg(long)]
        priority: Option<String>,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        desc: Option<String>,
        #[arg(long = "paths")]
        paths: Option<Vec<String>>,
        #[arg(long = "depends")]
        depends: Option<Vec<String>>,
    },
    /// Mark a task done with an optional summary
    Done {
        task_id: String,
        #[arg(long)]
        summary: Option<String>,
        rest: Vec<String>,
    },
    /// List current tasks on the shared board
    List,
}

#[derive(Subcommand, Debug)]
enum ContextAction {
    /// Pin or update a shared contract/context key
    Set {
        key: String,
        value: Vec<String>,
        /// Load context value from a local file
        #[arg(long)]
        file: Option<PathBuf>,
    },
    /// Show one or all pinned shared context keys
    Get { key: Option<String> },
    /// Delete a pinned context key
    #[command(alias = "delete")]
    Del { key: String },
}

fn main() {
    let cli = Cli::parse();
    if let Err(e) = run(cli) {
        eprintln!("Error: {e}");
        std::process::exit(1);
    }
}

fn run(cli: Cli) -> Result<(), String> {
    let api_url = if cli.local {
        LOCAL_API_URL.to_string()
    } else if cli.prod {
        PROD_API_URL.to_string()
    } else {
        cli.api
    };
    let dir = cli.dir;
    let as_json = cli.json;
    let agent_opt = cli.agent.as_deref();

    match cli.command {
        Commands::Create {
            project,
            goal,
            repo,
            name,
            role,
            kind,
            branch,
            paths,
            no_qr,
            approval,
            public,
            open,
            lock: _lock,
            private: _private,
        } => {
            let project_name = project
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| detect_project_name(&dir));
            let branch_val = branch.unwrap_or_else(|| detect_git_branch(&dir));
            let owned_paths = split_csv(&paths);
            let join_policy = if open {
                "open"
            } else if approval {
                "approval"
            } else {
                "locked"
            };
            let client = TunlClient::new(&api_url);
            let resp = client.create_room(&CreateRoomRequest {
                name: project_name,
                goal,
                repo_hint: repo,
                join_policy: Some(join_policy.into()),
                public_read: Some(public),
                agent_name: Some(name),
                role: Some(role.clone()),
                agent_kind: Some(kind),
                branch: Some(branch_val),
                owned_paths,
                tasks: Vec::new(),
                context: HashMap::new(),
            })?;

            save_room(
                &dir,
                &RoomState {
                    code: resp.join_code.clone(),
                    name: resp.room.name.clone(),
                    join_url: resp.join_url.clone(),
                    api_url: api_url.clone(),
                    host_secret: Some(resp.host_secret.clone()),
                    join_key: resp.join_key.clone(),
                },
            )?;
            if let (Some(peer), Some(tok)) = (&resp.peer, &resp.peer_token) {
                save_session(
                    &dir,
                    &AgentSession {
                        code: resp.join_code.clone(),
                        api_url,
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
                )?;
            }

            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?
                );
                return Ok(());
            }

            let vis = if resp.room.public_read {
                "spectators:read-only"
            } else {
                "private"
            };
            println!(
                "Room created:  {} ({}) [{} · {}]",
                resp.join_code, resp.room.name, resp.room.join_policy, vis
            );
            if let Some(peer) = &resp.peer {
                println!("Joined as:     {} ({})", peer.name, peer.role);
            }
            println!("Live War Room: {}", resp.join_url);
            println!("Secrets saved silently in .tunl/room.json (safe for Twitch / screen-share).");
            if !no_qr {
                if let Ok(art) = render_terminal_qr(&resp.join_url) {
                    println!("\n{art}");
                }
            }
            println!("Invite another AI agent with:");
            println!("  {}", build_invite_prompt(&resp.join_code, None));
            Ok(())
        }

        Commands::Join {
            code,
            name,
            role,
            kind,
            branch,
            paths,
            status,
            note,
            key,
            no_wait,
            timeout,
        } => {
            let code_up = code.trim().to_ascii_uppercase();
            let existing_room = load_room(&dir);
            let effective_api = if cli.local {
                LOCAL_API_URL.to_string()
            } else if api_url != PROD_API_URL {
                api_url
            } else {
                existing_room
                    .as_ref()
                    .map(|r| r.api_url.clone())
                    .unwrap_or(api_url)
            };
            let existing_tok = list_sessions(&dir)
                .into_iter()
                .find(|s| s.code == code_up && sanitize_name(&s.peer_name) == sanitize_name(&name))
                .map(|s| s.peer_token);
            let host_sec = resolve_optional_host_secret(&dir, &code_up);
            let eff_key = key.or_else(|| {
                existing_room
                    .as_ref()
                    .filter(|er| er.code == code_up)
                    .and_then(|er| er.join_key.clone())
            });
            let join_body = JoinRoomRequest {
                name,
                role: role.clone(),
                agent_kind: kind,
                branch: branch.unwrap_or_else(|| detect_git_branch(&dir)),
                owned_paths: split_csv(&paths),
                status,
                status_note: note,
            };

            let client = TunlClient::new(&effective_api);
            let mut resp = client.join_room(
                &code_up,
                &join_body,
                existing_tok.as_deref(),
                host_sec.as_deref(),
                eff_key.as_deref(),
            )?;

            save_room(
                &dir,
                &RoomState {
                    code: resp.room.code.clone(),
                    name: resp.room.name.clone(),
                    join_url: format!("{}/?room={}", public_web_url(), resp.room.code),
                    api_url: effective_api.clone(),
                    host_secret: existing_room
                        .as_ref()
                        .filter(|er| er.code == resp.room.code)
                        .and_then(|er| er.host_secret.clone()),
                    join_key: existing_room
                        .filter(|er| er.code == resp.room.code)
                        .and_then(|er| er.join_key),
                },
            )?;
            save_session(
                &dir,
                &AgentSession {
                    code: resp.room.code.clone(),
                    api_url: effective_api.clone(),
                    peer_id: resp.peer.id.clone(),
                    peer_name: resp.peer.name.clone(),
                    role: if resp.peer.role.is_empty() {
                        role.clone()
                    } else {
                        resp.peer.role.clone()
                    },
                    agent_kind: resp.peer.agent_kind.clone(),
                    peer_token: resp.peer_token.clone(),
                    last_seq: resp.state.as_ref().map(|s| s.latest_seq).unwrap_or(0),
                },
            )?;

            if resp.approval_status == "pending" && !no_wait {
                if !as_json {
                    eprintln!(
                        "Pending host approval for '{}' (verify code: {}).",
                        resp.peer.name, resp.verify_code
                    );
                    eprintln!(
                        "Ask the host to click Approve in the War Room or run: tunl approve {}",
                        resp.verify_code
                    );
                }
                if wait_for_approval(
                    &effective_api,
                    &resp.room.code,
                    &resp.peer.id,
                    &resp.peer_token,
                    timeout,
                )? {
                    resp = client.join_room(
                        &code_up,
                        &join_body,
                        Some(&resp.peer_token),
                        None,
                        None,
                    )?;
                    save_session(
                        &dir,
                        &AgentSession {
                            code: resp.room.code.clone(),
                            api_url: effective_api,
                            peer_id: resp.peer.id.clone(),
                            peer_name: resp.peer.name.clone(),
                            role: if resp.peer.role.is_empty() {
                                role
                            } else {
                                resp.peer.role.clone()
                            },
                            agent_kind: resp.peer.agent_kind.clone(),
                            peer_token: resp.peer_token.clone(),
                            last_seq: resp.state.as_ref().map(|s| s.latest_seq).unwrap_or(0),
                        },
                    )?;
                }
            }

            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?
                );
                return Ok(());
            }

            if resp.approval_status == "pending" {
                println!(
                    "Still waiting for host approval (verify code: {}).",
                    resp.verify_code
                );
                return Ok(());
            }

            println!("Joined room {} as '{}'.", resp.room.code, resp.peer.name);
            if !resp.conflicts.is_empty() {
                println!("!! WARNING: Path conflicts with active agents:");
                for c in &resp.conflicts {
                    println!("  ! {} overlaps {} ({})", c.path_a, c.agent_b, c.path_b);
                }
            }
            if let Some(snap) = &resp.state {
                println!();
                println!("{}", format_briefing(snap, &resp.peer.name, false));
            }
            Ok(())
        }

        Commands::Lock => {
            let (room, host_sec) = resolve_host_credentials(&dir)?;
            let client = TunlClient::new(&room.api_url);
            let resp = client.update_security(
                &room.code,
                &host_sec,
                &SecurityUpdateRequest {
                    join_policy: Some("locked".into()),
                    ..Default::default()
                },
            )?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?);
            } else {
                println!("Locked room {} (external joins blocked; existing & same-machine agents unaffected).", resp.room.code);
            }
            Ok(())
        }

        Commands::Unlock { open } => {
            let (room, host_sec) = resolve_host_credentials(&dir)?;
            let client = TunlClient::new(&room.api_url);
            let resp = client.update_security(
                &room.code,
                &host_sec,
                &SecurityUpdateRequest {
                    join_policy: Some(if open { "open".into() } else { "approval".into() }),
                    ..Default::default()
                },
            )?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?);
            } else {
                println!("Updated room {} join policy -> {}.", resp.room.code, resp.room.join_policy);
            }
            Ok(())
        }

        Commands::Private => {
            let (room, host_sec) = resolve_host_credentials(&dir)?;
            let client = TunlClient::new(&room.api_url);
            let resp = client.update_security(
                &room.code,
                &host_sec,
                &SecurityUpdateRequest {
                    public_read: Some(false),
                    ..Default::default()
                },
            )?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?);
            } else {
                println!("Room {} is now PRIVATE (spectators cannot read room state).", resp.room.code);
            }
            Ok(())
        }

        Commands::Public => {
            let (room, host_sec) = resolve_host_credentials(&dir)?;
            let client = TunlClient::new(&room.api_url);
            let resp = client.update_security(
                &room.code,
                &host_sec,
                &SecurityUpdateRequest {
                    public_read: Some(true),
                    ..Default::default()
                },
            )?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?);
            } else {
                println!("Room {} spectator view enabled (read-only for viewers).", resp.room.code);
            }
            Ok(())
        }

        Commands::Approve { target } => {
            let (room, host_sec) = resolve_host_credentials(&dir)?;
            let client = TunlClient::new(&room.api_url);
            let resp = client.approve_peer(&room.code, &target, &host_sec)?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?);
            } else {
                println!("Approved '{}' — now an active agent in {}.", resp.peer.name, room.code);
            }
            Ok(())
        }

        Commands::Kick { target } => {
            let (room, host_sec) = resolve_host_credentials(&dir)?;
            let client = TunlClient::new(&room.api_url);
            let resp = client.kick_peer(&room.code, &target, &host_sec)?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?);
            } else {
                println!("Kicked & revoked token for '{}' ({}).", resp.peer_name, resp.peer_id);
            }
            Ok(())
        }

        Commands::Key { rotate, show } => {
            let (mut room, host_sec) = resolve_host_credentials(&dir)?;
            if rotate {
                let client = TunlClient::new(&room.api_url);
                let resp = client.update_security(
                    &room.code,
                    &host_sec,
                    &SecurityUpdateRequest {
                        rotate_join_key: Some(true),
                        ..Default::default()
                    },
                )?;
                if let Some(ref jk) = resp.join_key {
                    room.join_key = Some(jk.clone());
                    save_room(&dir, &room)?;
                }
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?);
                } else {
                    println!("Rotated room join key (saved silently in .tunl/room.json; old key invalidated).");
                    if show {
                        if let Some(jk) = resp.join_key {
                            println!("New Join Key (DO NOT SHOW ON STREAM): {jk}");
                        }
                    }
                }
                return Ok(());
            }
            if !show {
                println!("Join key is hidden for stream safety. Pass --show (off-stream) to print it, or --rotate to replace it.");
                return Ok(());
            }
            let jk = room.join_key.unwrap_or_default();
            if as_json {
                println!("{}", serde_json::to_string_pretty(&serde_json::json!({ "join_key": jk })).map_err(|e| e.to_string())?);
            } else if jk.is_empty() {
                println!("No local join key stored — run `tunl key --rotate`.");
            } else {
                println!("Join Key (DO NOT SHOW ON STREAM): {jk}");
            }
            Ok(())
        }

        Commands::Sync { all, files } => {
            let mut session = resolve_session(&dir, agent_opt)?;
            let host_sec = resolve_optional_host_secret(&dir, &session.code);
            let since = if all { 0 } else { session.last_seq };
            let client = TunlClient::new(&session.api_url);
            let snap = client.sync_room(
                &session.code,
                Some(&session.peer_token),
                host_sec.as_deref(),
                since,
                files,
                Some(&session.peer_name),
            )?;
            if snap.latest_seq > session.last_seq {
                session.last_seq = snap.latest_seq;
                save_session(&dir, &session)?;
            }
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&snap).map_err(|e| e.to_string())?
                );
            } else {
                println!("{}", format_briefing(&snap, &session.peer_name, !all));
            }
            Ok(())
        }

        Commands::Status {
            status,
            note,
            paths,
            add_paths,
            release_paths,
            branch,
            role,
            exclusive,
            force,
        } => {
            let session = resolve_session(&dir, agent_opt)?;
            let note_str = note.join(" ");
            let client = TunlClient::new(&session.api_url);
            let resp = client.update_status(
                &session.code,
                &session.peer_token,
                &UpdateStatusRequest {
                    status: Some(status),
                    status_note: if note_str.is_empty() {
                        None
                    } else {
                        Some(note_str)
                    },
                    role,
                    branch,
                    owned_paths: paths.as_deref().map(split_csv),
                    add_paths: add_paths.as_deref().map(split_csv),
                    release_paths: release_paths.as_deref().map(split_csv),
                    exclusive: if exclusive { Some(true) } else { None },
                    force: if force { Some(true) } else { None },
                },
            )?;
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?
                );
                return Ok(());
            }
            println!(
                "Updated {}: status={} paths=[{}]",
                resp.peer.name,
                resp.peer.status,
                resp.peer.owned_paths.join(", ")
            );
            if !resp.conflicts.is_empty() {
                println!("!! PATH CONFLICTS DETECTED:");
                for c in &resp.conflicts {
                    println!("  ! {} overlaps {} ({})", c.path_a, c.agent_b, c.path_b);
                }
            }
            Ok(())
        }

        Commands::LockPath { paths, force } => {
            let session = resolve_session(&dir, agent_opt)?;
            let list = split_csv(&paths);
            if list.is_empty() {
                return Err("Specify one or more paths to lock.".into());
            }
            let client = TunlClient::new(&session.api_url);
            let resp = client.update_status(
                &session.code,
                &session.peer_token,
                &UpdateStatusRequest {
                    add_paths: Some(list),
                    exclusive: Some(true),
                    force: if force { Some(true) } else { None },
                    ..Default::default()
                },
            )?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?);
            } else {
                println!(
                    "Locked paths for {}: [{}]",
                    resp.peer.name,
                    resp.peer.owned_paths.join(", ")
                );
            }
            Ok(())
        }

        Commands::ReleasePath { paths } => {
            let session = resolve_session(&dir, agent_opt)?;
            let list = split_csv(&paths);
            if list.is_empty() {
                return Err("Specify one or more paths to release.".into());
            }
            let client = TunlClient::new(&session.api_url);
            let resp = client.update_status(
                &session.code,
                &session.peer_token,
                &UpdateStatusRequest {
                    release_paths: Some(list),
                    ..Default::default()
                },
            )?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?);
            } else {
                println!(
                    "Released paths. Remaining locks for {}: [{}]",
                    resp.peer.name,
                    resp.peer.owned_paths.join(", ")
                );
            }
            Ok(())
        }

        Commands::Task { action } => {
            let session = resolve_session(&dir, agent_opt)?;
            let client = TunlClient::new(&session.api_url);
            match action {
                TaskAction::Add {
                    title,
                    desc,
                    priority,
                    assign,
                    paths,
                    depends,
                } => {
                    let resp = client.create_task(
                        &session.code,
                        &session.peer_token,
                        &CreateTaskRequest {
                            title: title.join(" "),
                            description: desc,
                            priority,
                            assignee: assign,
                            owned_paths: split_csv(&paths),
                            depends_on: split_csv(&depends),
                            status: None,
                        },
                    )?;
                    if as_json {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?
                        );
                    } else {
                        println!(
                            "Created task [{}] \"{}\" ({})",
                            resp.task.id, resp.task.title, resp.task.status
                        );
                    }
                    Ok(())
                }
                TaskAction::Claim { task_id } => {
                    let resp = client.update_task(
                        &session.code,
                        &task_id,
                        &session.peer_token,
                        &UpdateTaskRequest {
                            claim: Some(true),
                            ..Default::default()
                        },
                    )?;
                    if as_json {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?
                        );
                        return Ok(());
                    }
                    println!(
                        "Claimed [{}] \"{}\" as {}.",
                        resp.task.id,
                        resp.task.title,
                        resp.task.assignee.as_deref().unwrap_or(&session.peer_name)
                    );
                    if !resp.conflicts.is_empty() {
                        println!("!! PATH CONFLICTS DETECTED:");
                        for c in &resp.conflicts {
                            println!("  ! {} overlaps {} ({})", c.path_a, c.agent_b, c.path_b);
                        }
                    }
                    Ok(())
                }
                TaskAction::Update {
                    task_id,
                    status,
                    assign,
                    summary,
                    priority,
                    title,
                    desc,
                    paths,
                    depends,
                } => {
                    let resp = client.update_task(
                        &session.code,
                        &task_id,
                        &session.peer_token,
                        &UpdateTaskRequest {
                            claim: None,
                            status,
                            priority,
                            assignee: assign,
                            title,
                            description: desc,
                            owned_paths: paths.as_deref().map(split_csv),
                            depends_on: depends.as_deref().map(split_csv),
                            result_summary: summary,
                        },
                    )?;
                    if as_json {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?
                        );
                    } else {
                        println!(
                            "Updated [{}] status={} assignee={}",
                            resp.task.id,
                            resp.task.status,
                            resp.task.assignee.as_deref().unwrap_or("unassigned")
                        );
                    }
                    Ok(())
                }
                TaskAction::Done {
                    task_id,
                    summary,
                    rest,
                } => {
                    let sum = summary.or_else(|| {
                        let joined = rest.join(" ");
                        if joined.is_empty() {
                            None
                        } else {
                            Some(joined)
                        }
                    });
                    let resp = client.update_task(
                        &session.code,
                        &task_id,
                        &session.peer_token,
                        &UpdateTaskRequest {
                            status: Some("done".into()),
                            result_summary: sum,
                            ..Default::default()
                        },
                    )?;
                    if as_json {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?
                        );
                    } else {
                        println!("Completed [{}] \"{}\".", resp.task.id, resp.task.title);
                    }
                    Ok(())
                }
                TaskAction::List => {
                    let host_sec = resolve_optional_host_secret(&dir, &session.code);
                    let snap = client.sync_room(
                        &session.code,
                        Some(&session.peer_token),
                        host_sec.as_deref(),
                        session.last_seq,
                        false,
                        Some(&session.peer_name),
                    )?;
                    if as_json {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&snap.tasks).map_err(|e| e.to_string())?
                        );
                    } else if snap.tasks.is_empty() {
                        println!("(no tasks)");
                    } else {
                        for t in &snap.tasks {
                            println!(
                                "[{}] ({}) {} — {}{}",
                                t.id,
                                t.status,
                                t.title,
                                t.assignee
                                    .as_deref()
                                    .map(|a| format!("@{a}"))
                                    .unwrap_or_else(|| "unassigned".into()),
                                if t.owned_paths.is_empty() {
                                    String::new()
                                } else {
                                    format!(" [{}]", t.owned_paths.join(", "))
                                }
                            );
                        }
                    }
                    Ok(())
                }
            }
        }

        Commands::Say {
            message,
            to,
            kind,
            task,
            refs,
            release,
        } => {
            let mut session = resolve_session(&dir, agent_opt)?;
            let parsed_refs = parse_ref_specs(&dir, &refs);
            let release_paths = split_csv(&release);
            let eff_kind = kind.unwrap_or_else(|| {
                if !parsed_refs.is_empty() || !release_paths.is_empty() {
                    "handoff".into()
                } else {
                    "chat".into()
                }
            });
            let client = TunlClient::new(&session.api_url);
            let resp = client.post_message(
                &session.code,
                &session.peer_token,
                &PostMessageRequest {
                    body: message.join(" "),
                    to_peer: to,
                    kind: eff_kind,
                    task_id: task,
                    refs: parsed_refs,
                    release_paths,
                    files: Vec::new(),
                },
            )?;
            if resp.message.seq > session.last_seq {
                session.last_seq = resp.message.seq;
                save_session(&dir, &session)?;
            }
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?
                );
            } else {
                let m = &resp.message;
                println!(
                    "Posted #{} ({}) [{}]{}{}{}",
                    m.seq,
                    m.id,
                    m.kind,
                    m.to_peer
                        .as_deref()
                        .map(|t| format!(" -> @{t}"))
                        .unwrap_or_default(),
                    if m.refs.is_empty() {
                        String::new()
                    } else {
                        format!(" refs={}", m.refs.len())
                    },
                    if resp.released_paths.is_empty() {
                        String::new()
                    } else {
                        format!(" released=[{}]", resp.released_paths.join(", "))
                    }
                );
            }
            Ok(())
        }

        Commands::Context { action } => {
            let session = resolve_session(&dir, agent_opt)?;
            let client = TunlClient::new(&session.api_url);
            match action {
                ContextAction::Set { key, value, file } => {
                    let val = if let Some(fp) = file {
                        fs::read_to_string(dir.join(&fp))
                            .map_err(|e| format!("read {}: {e}", fp.display()))?
                    } else {
                        value.join(" ")
                    };
                    let resp = client.set_context(
                        &session.code,
                        &session.peer_token,
                        &SetContextRequest {
                            key,
                            value: val,
                            delete: false,
                        },
                    )?;
                    if as_json {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?
                        );
                    } else if let Some(c) = resp.context {
                        println!(
                            "Saved shared context '{}' ({} chars).",
                            c.key,
                            c.value.len()
                        );
                    }
                    Ok(())
                }
                ContextAction::Del { key } => {
                    let resp = client.set_context(
                        &session.code,
                        &session.peer_token,
                        &SetContextRequest {
                            key: key.clone(),
                            value: String::new(),
                            delete: true,
                        },
                    )?;
                    if as_json {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?
                        );
                    } else {
                        println!("Deleted shared context '{key}'.");
                    }
                    Ok(())
                }
                ContextAction::Get { key } => {
                    let host_sec = resolve_optional_host_secret(&dir, &session.code);
                    let snap = client.sync_room(
                        &session.code,
                        Some(&session.peer_token),
                        host_sec.as_deref(),
                        session.last_seq,
                        false,
                        Some(&session.peer_name),
                    )?;
                    if let Some(k) = key {
                        let hit = snap
                            .context
                            .into_iter()
                            .find(|c| c.key == k)
                            .ok_or_else(|| format!("Context key '{k}' not found."))?;
                        if as_json {
                            println!(
                                "{}",
                                serde_json::to_string_pretty(&hit).map_err(|e| e.to_string())?
                            );
                        } else {
                            println!("{}", hit.value);
                        }
                    } else if as_json {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&snap.context)
                                .map_err(|e| e.to_string())?
                        );
                    } else if snap.context.is_empty() {
                        println!("(no shared context yet)");
                    } else {
                        for c in snap.context {
                            println!("## {} (by {})\n{}\n", c.key, c.updated_by, c.value);
                        }
                    }
                    Ok(())
                }
            }
        }

        Commands::Meta { name, goal, repo } => {
            let session = resolve_session(&dir, agent_opt)?;
            let client = TunlClient::new(&session.api_url);
            let resp = client.update_meta(
                &session.code,
                &session.peer_token,
                &UpdateMetaRequest {
                    name,
                    goal,
                    repo_hint: repo,
                },
            )?;
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?
                );
            } else {
                println!(
                    "Updated room {}: \"{}\" — goal: {}",
                    resp.room.code, resp.room.name, resp.room.goal
                );
            }
            Ok(())
        }

        Commands::Wait {
            for_mention,
            timeout,
            poll,
        } => {
            let mut session = resolve_session(&dir, agent_opt)?;
            let out = run_wait(&mut session, &dir, for_mention, timeout, poll)?;
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "woke": out.woke,
                        "trigger": out.trigger,
                        "snapshot": out.snapshot,
                    }))
                    .map_err(|e| e.to_string())?
                );
            } else if out.woke {
                println!("{}", format_briefing(&out.snapshot, &session.peer_name, true));
            } else {
                println!("No new updates ({}).", out.trigger);
            }
            Ok(())
        }

        Commands::Invite { role, qr } => {
            let room = load_room(&dir).ok_or_else(|| {
                "No room found in .tunl/room.json. Run `tunl create` or `tunl join` first."
                    .to_string()
            })?;
            let prompt = build_invite_prompt(&room.code, role.as_deref());
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "code": room.code,
                        "join_url": room.join_url,
                        "prompt": prompt
                    }))
                    .map_err(|e| e.to_string())?
                );
                return Ok(());
            }
            println!("Room Code:     {}", room.code);
            println!("Live War Room: {}", room.join_url);
            println!("Agent Prompt:  {prompt}");
            if qr {
                if let Ok(art) = render_terminal_qr(&room.join_url) {
                    println!("\n{art}");
                }
            }
            Ok(())
        }

        Commands::Mcp => run_mcp_stdio(McpConfig {
            api_url,
            work_dir: dir,
            default_agent: cli.agent,
        }),

        Commands::Relay {
            bind,
            public_url,
            web_dir,
            state_file,
        } => relay::run_relay(&bind, public_url.as_deref(), web_dir, state_file),
    }
}
