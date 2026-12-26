mod api;
mod mcp;
mod qr;
mod relay;
mod state;

use api::A2aClient;
use clap::{Parser, Subcommand, ValueEnum};
use mcp::{read_local_files, run_mcp_stdio, write_files_safely, McpConfig, McpRole};
use qr::render_terminal_qr;
use state::{
    load_host, load_peer, save_host, save_peer, HostState, PeerState, DEFAULT_API_URL, PROD_API_URL,
};
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::thread;
use std::time::Duration;
use tunl_core::*;

#[derive(Parser, Debug)]
#[command(
    name = "tunl-a2a",
    version,
    about = "Minimal agent-to-agent prompt & file push relay (CLI + MCP, zero VPN)."
)]
struct Cli {
    /// Relay API URL (defaults to local relay; pass --prod for tunl.ac Supabase)
    #[arg(long, env = "TUNL_A2A_URL", default_value = DEFAULT_API_URL, global = true)]
    api: String,

    /// Use production tunl.ac Supabase Edge Function relay
    #[arg(long, default_value_t = false, global = true)]
    prod: bool,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// [Host] Open an A2A channel and print a scannable pairing QR code
    Open {
        #[arg(long, default_value = "Remote Agent")]
        name: String,
        /// Channel mode: `direct` (1-to-1) or `broadcast` (1-to-many swarm)
        #[arg(long, default_value = "direct")]
        mode: String,
        #[arg(long, default_value = ".")]
        dir: PathBuf,
    },

    /// [Peer] Pair this machine/agent to a remote channel by code
    Join {
        code: String,
        #[arg(long, default_value = "local-agent")]
        name: String,
        #[arg(long, default_value = "cli-agent")]
        agent: String,
        #[arg(long, default_value = ".")]
        dir: PathBuf,
    },

    /// [Host] Push a prompt (+ optional files) to a paired peer or broadcast
    Push {
        prompt: String,
        #[arg(long)]
        to: Option<String>,
        #[arg(long = "file")]
        files: Vec<String>,
        #[arg(long = "allow")]
        allowed_paths: Vec<String>,
        #[arg(long, default_value = ".")]
        dir: PathBuf,
    },

    /// [Peer] Fetch prompts pushed from remote into .tunl-a2a/inbox/
    Inbox {
        #[arg(long, default_value_t = false)]
        all: bool,
        #[arg(long, default_value = ".")]
        dir: PathBuf,
    },

    /// [Peer] Continuously listen for remote pushed prompts and optionally hand them to a local agent command
    Watch {
        /// Poll interval in seconds
        #[arg(long, default_value_t = 3)]
        interval: u64,
        /// Optional command template to execute when a prompt arrives (supports {prompt_file} and {envelope_id})
        #[arg(long)]
        exec: Option<String>,
        #[arg(long, default_value = ".")]
        dir: PathBuf,
    },

    /// [Peer] Reply to a pushed prompt with text (+ optional files)
    Reply {
        parent_id: String,
        text: String,
        #[arg(long = "file")]
        files: Vec<String>,
        #[arg(long, default_value = ".")]
        dir: PathBuf,
    },

    /// [Host] List incoming replies from peers (wrapped safely)
    Replies {
        #[arg(long)]
        parent: Option<String>,
        #[arg(long, default_value = ".")]
        dir: PathBuf,
    },

    /// [Host] Acknowledge or reject a peer reply (optionally applying attached files)
    Ack {
        envelope_id: String,
        #[arg(long, default_value = "acked")]
        status: String,
        #[arg(long)]
        note: Option<String>,
        #[arg(long, default_value_t = false)]
        apply: bool,
        #[arg(long, default_value = ".")]
        dir: PathBuf,
    },

    /// Run built-in stdio MCP server for any AI agent (`--role host` or `--role peer`)
    Mcp {
        #[arg(long, value_enum)]
        role: CliRole,
        #[arg(long, default_value = ".")]
        dir: PathBuf,
    },

    /// Run local dev A2A relay (exact same /v1 contract as Supabase Edge Function)
    Relay {
        #[arg(long, default_value = "127.0.0.1:8787")]
        bind: String,
        #[arg(long)]
        public_url: Option<String>,
        #[arg(long)]
        web_dir: Option<PathBuf>,
        #[arg(long, default_value = ".tunl-a2a-relay.json")]
        state_file: PathBuf,
    },
}

#[derive(ValueEnum, Clone, Debug)]
enum CliRole {
    Host,
    Peer,
}

fn main() {
    let cli = Cli::parse();
    if let Err(e) = run(cli) {
        eprintln!("Error: {e}");
        std::process::exit(1);
    }
}

fn run(cli: Cli) -> Result<(), String> {
    let api_url = if cli.prod {
        PROD_API_URL.to_string()
    } else {
        cli.api
    };

    match cli.command {
        Commands::Open { name, mode, dir } => {
            let client = A2aClient::new(&api_url);
            let resp = client.open_channel(&OpenChannelRequest {
                name: name.clone(),
                mode: mode.clone(),
            })?;
            save_host(
                &dir,
                &HostState {
                    api_url,
                    channel_id: resp.channel.id.clone(),
                    join_code: resp.join_code.clone(),
                    host_secret: resp.host_secret.clone(),
                    name,
                    mode: resp.channel.mode.clone(),
                    join_url: resp.join_url.clone(),
                },
            )?;
            println!("==========================================");
            println!("  A2A CHANNEL LIVE: {}", resp.join_code);
            println!("==========================================");
            if let Ok(qr_art) = render_terminal_qr(&resp.join_url) {
                println!("{qr_art}");
            }
            println!("  Join URL  : {}", resp.join_url);
            println!("  Join CLI  : tunl-a2a join {}", resp.join_code);
            println!("  Host MCP  : tunl-a2a mcp --role host --dir {}", dir.display());
            println!("==========================================");
            Ok(())
        }

        Commands::Join {
            code,
            name,
            agent,
            dir,
        } => {
            let code_up = code.trim().to_ascii_uppercase();
            let client = A2aClient::new(&api_url);
            let resp = client.join_channel(
                &code_up,
                &JoinChannelRequest {
                    name: name.clone(),
                    agent_kind: agent.clone(),
                },
            )?;
            save_peer(
                &dir,
                &PeerState {
                    api_url,
                    channel_id: resp.channel.id,
                    join_code: code_up.clone(),
                    peer_id: resp.peer.id,
                    peer_name: resp.peer.name.clone(),
                    agent_kind: resp.peer.agent_kind,
                    peer_token: resp.peer_token,
                },
            )?;
            println!(
                "Paired as '{}' to channel {} ({}).",
                resp.peer.name, code_up, resp.channel.name
            );
            println!("  Listen live : tunl-a2a watch --dir {}", dir.display());
            println!("  Peer MCP    : tunl-a2a mcp --role peer --dir {}", dir.display());
            Ok(())
        }

        Commands::Push {
            prompt,
            to,
            files,
            allowed_paths,
            dir,
        } => {
            let st = load_host(&dir)?;
            let payloads = read_local_files(&dir, &files)?;
            let client = A2aClient::new(&st.api_url);
            let resp = client.push(
                &st.join_code,
                &st.host_secret,
                &PushEnvelopeRequest {
                    prompt,
                    to_peer: to,
                    files: payloads,
                    constraints: EnvelopeConstraints {
                        allowed_paths,
                        max_bytes: None,
                        metadata: serde_json::json!({}),
                    },
                },
            )?;
            println!(
                "Pushed {} (files={}) to channel {}.",
                resp.envelope.id,
                resp.envelope.files.len(),
                st.join_code
            );
            Ok(())
        }

        Commands::Inbox { all, dir } => {
            let st = load_peer(&dir)?;
            let client = A2aClient::new(&st.api_url);
            let resp = client.peer_inbox(&st.join_code, &st.peer_token, !all)?;
            if resp.envelopes.is_empty() {
                println!("No prompts in inbox.");
                return Ok(());
            }
            for env in resp.envelopes {
                let inbox_dir = dir.join(".tunl-a2a").join("inbox").join(&env.id);
                let saved = if env.files.is_empty() {
                    Vec::new()
                } else {
                    write_files_safely(&inbox_dir, &env.files, &[])?
                };
                println!("--- {} [{}] from {} ---", env.id, env.status, env.from_name);
                println!("{}", env.prompt);
                if !saved.is_empty() {
                    println!(
                        "Files unpacked to {}: {}",
                        inbox_dir.display(),
                        saved.join(", ")
                    );
                }
            }
            Ok(())
        }

        Commands::Watch {
            interval,
            exec,
            dir,
        } => {
            let st = load_peer(&dir)?;
            let client = A2aClient::new(&st.api_url);
            eprintln!(
                "Watching channel {} as '{}' (poll {}s)...",
                st.join_code, st.peer_name, interval
            );
            loop {
                if let Ok(resp) = client.peer_inbox(&st.join_code, &st.peer_token, true) {
                    for env in resp.envelopes {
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
                        if let Some(ref tpl) = exec {
                            let cmd = tpl
                                .replace("{prompt_file}", &prompt_file.display().to_string())
                                .replace("{envelope_id}", &env.id);
                            let _ = Command::new("sh")
                                .arg("-c")
                                .arg(&cmd)
                                .current_dir(&dir)
                                .status();
                        }
                    }
                }
                thread::sleep(Duration::from_secs(interval.max(1)));
            }
        }

        Commands::Reply {
            parent_id,
            text,
            files,
            dir,
        } => {
            let st = load_peer(&dir)?;
            let payloads = read_local_files(&dir, &files)?;
            let client = A2aClient::new(&st.api_url);
            let resp = client.reply(
                &st.join_code,
                &st.peer_token,
                &ReplyEnvelopeRequest {
                    parent_id,
                    text,
                    files: payloads,
                },
            )?;
            println!(
                "Replied {} (files={}) to channel {}.",
                resp.envelope.id,
                resp.envelope.files.len(),
                st.join_code
            );
            Ok(())
        }

        Commands::Replies { parent, dir } => {
            let st = load_host(&dir)?;
            let client = A2aClient::new(&st.api_url);
            let resp = client.list_replies(&st.join_code, &st.host_secret, parent.as_deref())?;
            if resp.envelopes.is_empty() {
                println!("No replies yet.");
                return Ok(());
            }
            for env in resp.envelopes {
                println!(
                    "{}\n",
                    wrap_untrusted_envelope(&env.id, &env.from_name, &env.prompt, &env.files)
                );
            }
            Ok(())
        }

        Commands::Ack {
            envelope_id,
            status,
            note,
            apply,
            dir,
        } => {
            let st = load_host(&dir)?;
            let client = A2aClient::new(&st.api_url);
            if apply && status == "acked" {
                let replies = client.list_replies(&st.join_code, &st.host_secret, None)?;
                let env = replies
                    .envelopes
                    .into_iter()
                    .find(|e| e.id == envelope_id)
                    .ok_or_else(|| format!("reply {envelope_id} not found"))?;
                let written =
                    write_files_safely(&dir, &env.files, &env.constraints.allowed_paths)?;
                println!("Applied {} file(s): {}", written.len(), written.join(", "));
            }
            let resp = client.ack_envelope(
                &st.join_code,
                &envelope_id,
                &st.host_secret,
                &AckEnvelopeRequest { status, note },
            )?;
            println!("Envelope {} -> {}", resp.envelope.id, resp.envelope.status);
            Ok(())
        }

        Commands::Mcp { role, dir } => run_mcp_stdio(McpConfig {
            role: match role {
                CliRole::Host => McpRole::Host,
                CliRole::Peer => McpRole::Peer,
            },
            work_dir: dir,
        }),

        Commands::Relay {
            bind,
            public_url,
            web_dir,
            state_file,
        } => relay::run_relay(&bind, public_url.as_deref(), web_dir, state_file),
    }
}
