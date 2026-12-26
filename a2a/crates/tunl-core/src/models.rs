use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FilePayload {
    pub path: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Channel {
    pub id: String,
    pub code: String,
    pub name: String,
    pub mode: String, // "direct" | "broadcast"
    pub created_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Peer {
    pub id: String,
    pub channel_id: String,
    pub name: String,
    pub agent_kind: String,
    pub last_seen: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct EnvelopeConstraints {
    #[serde(default)]
    pub allowed_paths: Vec<String>,
    #[serde(default)]
    pub max_bytes: Option<usize>,
    #[serde(default)]
    pub metadata: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Envelope {
    pub id: String,
    pub channel_id: String,
    pub direction: String, // "push" | "reply"
    #[serde(default)]
    pub parent_id: Option<String>,
    pub from_name: String,
    #[serde(default)]
    pub to_peer: Option<String>,
    pub prompt: String,
    #[serde(default)]
    pub files: Vec<FilePayload>,
    #[serde(default)]
    pub constraints: EnvelopeConstraints,
    pub status: String, // "queued" | "delivered" | "replied" | "acked" | "rejected"
    #[serde(default)]
    pub ack_note: Option<String>,
    pub content_sha256: String,
    pub created_at: DateTime<Utc>,
}

// --- Pure A2A REST API DTOs ---

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpenChannelRequest {
    pub name: String,
    #[serde(default = "default_mode")]
    pub mode: String,
}

fn default_mode() -> String {
    "direct".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpenChannelResponse {
    pub channel: Channel,
    pub host_secret: String,
    pub join_code: String,
    pub join_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChannelStatusResponse {
    pub channel: Channel,
    pub peers: Vec<Peer>,
    pub active_peers: usize,
    pub pushed_count: usize,
    pub replies_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JoinChannelRequest {
    pub name: String,
    #[serde(default = "default_agent")]
    pub agent_kind: String,
}

fn default_agent() -> String {
    "cli-agent".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JoinChannelResponse {
    pub channel: Channel,
    pub peer: Peer,
    pub peer_token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushEnvelopeRequest {
    pub prompt: String,
    #[serde(default)]
    pub to_peer: Option<String>,
    #[serde(default)]
    pub files: Vec<FilePayload>,
    #[serde(default)]
    pub constraints: EnvelopeConstraints,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnvelopeResponse {
    pub envelope: Envelope,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListEnvelopesResponse {
    pub envelopes: Vec<Envelope>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplyEnvelopeRequest {
    pub parent_id: String,
    pub text: String,
    #[serde(default)]
    pub files: Vec<FilePayload>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AckEnvelopeRequest {
    pub status: String, // "acked" | "rejected"
    #[serde(default)]
    pub note: Option<String>,
}
