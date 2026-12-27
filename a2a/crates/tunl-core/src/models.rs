use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FilePayload {
    pub path: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ArtifactRef {
    pub path: String,
    pub location: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

// ============================================================================
// Project Coordination Rooms Models (/v1/rooms/*)
// ============================================================================

fn default_approval() -> String {
    "approval".to_string()
}

fn default_approved() -> String {
    "approved".to_string()
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Room {
    pub id: String,
    pub code: String,
    pub name: String,
    #[serde(default)]
    pub goal: String,
    #[serde(default)]
    pub repo_hint: String,
    #[serde(default = "default_broadcast")]
    pub mode: String,
    #[serde(default = "default_approval")]
    pub join_policy: String,
    #[serde(default = "default_true")]
    pub public_read: bool,
    #[serde(default)]
    pub has_join_key: bool,
    pub created_at: DateTime<Utc>,
    #[serde(default)]
    pub updated_at: Option<DateTime<Utc>>,
    pub expires_at: DateTime<Utc>,
}

fn default_broadcast() -> String {
    "broadcast".to_string()
}

fn default_idle() -> String {
    "idle".to_string()
}

fn default_open() -> String {
    "open".to_string()
}

fn default_normal() -> String {
    "normal".to_string()
}

fn default_chat() -> String {
    "chat".to_string()
}

fn default_agent_kind() -> String {
    "rust-cli".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoomPeer {
    pub id: String,
    pub channel_id: String,
    pub name: String,
    #[serde(default)]
    pub role: String,
    #[serde(default = "default_agent_kind")]
    pub agent_kind: String,
    #[serde(default = "default_idle")]
    pub status: String,
    #[serde(default)]
    pub status_note: String,
    #[serde(default)]
    pub branch: String,
    #[serde(default)]
    pub owned_paths: Vec<String>,
    #[serde(default = "default_approved")]
    pub approval_status: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub verify_code: String,
    pub last_seen: DateTime<Utc>,
    #[serde(default)]
    pub created_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub online: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PathConflict {
    pub agent_a: String,
    pub path_a: String,
    pub agent_b: String,
    pub path_b: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoordTask {
    pub id: String,
    pub channel_id: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_open")]
    pub status: String,
    #[serde(default = "default_normal")]
    pub priority: String,
    #[serde(default)]
    pub assignee: Option<String>,
    #[serde(default)]
    pub created_by: String,
    #[serde(default)]
    pub owned_paths: Vec<String>,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub result_summary: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoordMessage {
    pub id: String,
    pub seq: i64,
    pub channel_id: String,
    pub from_peer: String,
    #[serde(default)]
    pub from_role: String,
    #[serde(default)]
    pub to_peer: Option<String>,
    #[serde(default = "default_chat")]
    pub kind: String,
    pub body: String,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub refs: Vec<ArtifactRef>,
    #[serde(default)]
    pub file_names: Vec<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoordContext {
    pub key: String,
    pub value: String,
    pub updated_by: String,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoomSnapshot {
    pub room: Room,
    #[serde(default)]
    pub peers: Vec<RoomPeer>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_peers: Vec<RoomPeer>,
    #[serde(default)]
    pub conflicts: Vec<PathConflict>,
    #[serde(default)]
    pub tasks: Vec<CoordTask>,
    #[serde(default)]
    pub context: Vec<CoordContext>,
    #[serde(default)]
    pub messages: Vec<CoordMessage>,
    #[serde(default)]
    pub latest_seq: i64,
    #[serde(default)]
    pub server_time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_access: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mentions_for_me: Option<usize>,
}

// --- Room REST API DTOs ---

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct InitialTaskInput {
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub priority: Option<String>,
    #[serde(default)]
    pub assignee: Option<String>,
    #[serde(default)]
    pub owned_paths: Vec<String>,
    #[serde(default)]
    pub depends_on: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CreateRoomRequest {
    pub name: String,
    #[serde(default)]
    pub goal: String,
    #[serde(default)]
    pub repo_hint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub join_policy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_read: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub owned_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tasks: Vec<InitialTaskInput>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub context: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateRoomResponse {
    pub room: Room,
    pub join_code: String,
    pub join_url: String,
    pub host_secret: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub join_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer: Option<RoomPeer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_token: Option<String>,
    #[serde(default)]
    pub tasks: Vec<CoordTask>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct JoinRoomRequest {
    pub name: String,
    #[serde(default)]
    pub role: String,
    #[serde(default = "default_agent_kind")]
    pub agent_kind: String,
    #[serde(default)]
    pub branch: String,
    #[serde(default)]
    pub owned_paths: Vec<String>,
    #[serde(default = "default_idle")]
    pub status: String,
    #[serde(default)]
    pub status_note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JoinRoomResponse {
    pub room: Room,
    pub peer: RoomPeer,
    pub peer_token: String,
    #[serde(default = "default_approved")]
    pub approval_status: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub verify_code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default)]
    pub conflicts: Vec<PathConflict>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<RoomSnapshot>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SecurityUpdateRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub join_policy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locked: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_read: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotate_join_key: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SecurityUpdateResponse {
    pub room: Room,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub join_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApprovePeerResponse {
    pub peer: RoomPeer,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KickPeerResponse {
    pub kicked: bool,
    pub peer_id: String,
    pub peer_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct UpdateMetaRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoomResponse {
    pub room: Room,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct UpdateStatusRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owned_paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub add_paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclusive: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub force: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateStatusResponse {
    pub peer: RoomPeer,
    #[serde(default)]
    pub conflicts: Vec<PathConflict>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CreateTaskRequest {
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_normal")]
    pub priority: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assignee: Option<String>,
    #[serde(default)]
    pub owned_paths: Vec<String>,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskResponse {
    pub task: CoordTask,
    #[serde(default)]
    pub conflicts: Vec<PathConflict>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct UpdateTaskRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assignee: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owned_paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depends_on: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_summary: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PostMessageRequest {
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_peer: Option<String>,
    #[serde(default = "default_chat")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub refs: Vec<ArtifactRef>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub release_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<FilePayload>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MessageResponse {
    pub message: CoordMessage,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub released_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MessageFilesResponse {
    pub message_id: String,
    pub from_peer: String,
    #[serde(default)]
    pub files: Vec<FilePayload>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SetContextRequest {
    pub key: String,
    #[serde(default)]
    pub value: String,
    #[serde(default)]
    pub delete: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetContextResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<CoordContext>,
    #[serde(default)]
    pub deleted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelayStatsResponse {
    pub ok: bool,
    pub total_rooms: usize,
    pub active_rooms: usize,
    pub active_agents: usize,
    pub total_tasks: usize,
    pub total_messages: usize,
}

// ============================================================================
// Legacy A2A Channel Models (/v1/channels/*) — Backwards Compatibility
// ============================================================================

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
    pub status: String,
    #[serde(default)]
    pub ack_note: Option<String>,
    pub content_sha256: String,
    pub created_at: DateTime<Utc>,
}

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
